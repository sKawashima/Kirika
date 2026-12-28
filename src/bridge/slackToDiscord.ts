import app from '../initBolt'
import {
  DISCORD_MAX_FILE_BYTES,
  DISCORD_MAX_TOTAL_FILE_BYTES,
  findPairBySlackChannel,
  SLACK_SOURCE_LABEL,
} from './config'
import {
  ensureThreadOnMessage,
  forgetBridgeWebhook,
  getBridgeWebhook,
} from './discordClient'
import {
  slackToDiscordText,
  splitForDiscord,
  toDiscordUsername,
} from './format'
import {
  discordCopies,
  findDiscordThreadTarget,
  planDiscordEdit,
  slackMessageKey,
  slackOriginLinks,
} from './messageLinks'
import { looksLikeLoginPage } from './slackFile'

type SlackFile = {
  name?: string
  mimetype?: string
  size?: number
  url_private?: string
}

type SlackMessage = {
  subtype?: string
  bot_id?: string
  user?: string
  channel: string
  ts?: string
  thread_ts?: string
  text?: string
  files?: SlackFile[]
}

// 編集と削除は、同じ message イベントの subtype 違いで届く
type SlackMessageEvent = SlackMessage & {
  deleted_ts?: string
  message?: SlackMessage
  previous_message?: SlackMessage
}

type SlackProfile = { name: string; avatarUrl?: string }

const FORWARDED_SUBTYPES = [undefined, 'file_share', 'thread_broadcast']
const PROFILE_TTL_MS = 60 * 60 * 1000
const SLACK_FILE_HOST = 'files.slack.com'

// 外部サービスのファイルは url_private が Slack 以外を指すので、
// bot token を付けてよい相手かを確かめる
const isSlackHostedFile = (url: string) => {
  try {
    const { protocol, hostname } = new URL(url)
    return protocol === 'https:' && hostname === SLACK_FILE_HOST
  } catch {
    return false
  }
}

const profileCache = new Map<
  string,
  { profile: SlackProfile; expiresAt: number }
>()

const getSlackProfile = async (userId: string): Promise<SlackProfile> => {
  const cached = profileCache.get(userId)
  if (cached && cached.expiresAt > Date.now()) return cached.profile

  const { user } = await app.client.users.info({ user: userId })
  const profile = {
    name:
      user?.profile?.display_name ||
      user?.profile?.real_name ||
      user?.name ||
      'Slack user',
    avatarUrl: user?.profile?.image_192,
  }
  profileCache.set(userId, { profile, expiresAt: Date.now() + PROFILE_TTL_MS })
  return profile
}

const resolveUserName = async (userId: string) => {
  try {
    return (await getSlackProfile(userId)).name
  } catch (err) {
    console.log(err)
    return 'unknown'
  }
}

// Slack のファイルは非公開なので、bot token で取得して Discord に上げ直す
const downloadSlackFiles = async (files: SlackFile[]) => {
  const downloaded: { attachment: Buffer; name: string }[] = []
  const skipped: string[] = []
  // 1 回の投稿に載せられる残りの大きさ。入り切らない添付は送らない
  let remainingBytes = DISCORD_MAX_TOTAL_FILE_BYTES

  for (const file of files) {
    const name = file.name || 'file'
    const size = file.size ?? 0
    if (
      !file.url_private ||
      !isSlackHostedFile(file.url_private) ||
      size > DISCORD_MAX_FILE_BYTES ||
      size > remainingBytes
    ) {
      skipped.push(name)
      continue
    }
    try {
      const response = await fetch(file.url_private, {
        headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
        // 認証に失敗すると Slack は 302 を返す。追わないことで token を
        // 別のホストへ持ち回らず、リダイレクト先のログイン画面も受け取らない
        redirect: 'manual',
      })
      const attachment = Buffer.from(await response.arrayBuffer())
      const isLoginPage = looksLikeLoginPage({
        responseContentType: response.headers.get('content-type') ?? '',
        fileMimetype: file.mimetype,
        expectedBytes: file.size,
        actualBytes: attachment.length,
      })
      if (!response.ok || isLoginPage || attachment.length > remainingBytes) {
        skipped.push(name)
        continue
      }
      remainingBytes -= attachment.length
      downloaded.push({ attachment, name })
    } catch (err) {
      console.log(err)
      skipped.push(name)
    }
  }

  return { downloaded, skipped }
}

const NO_MENTIONS = { parse: [] }

const toDiscordContent = async (text: string, notes: string[]) =>
  [await slackToDiscordText(text, resolveUserName), ...notes]
    .filter((line) => line)
    .join('\n')

// Slack のスレッドへの返信なら、Discord 側で入れるスレッドを用意する。
// 親に対応する投稿が分からないときは、通常の発言として流す
const resolveDiscordThreadId = async (
  message: SlackMessage,
  discordChannelId: string,
) => {
  if (!message.thread_ts || message.thread_ts === message.ts) return undefined

  const target = await findDiscordThreadTarget(
    message.channel,
    message.thread_ts,
  )
  if (!target) return undefined
  if (target.threadId) return target.threadId

  try {
    return await ensureThreadOnMessage(discordChannelId, target.messageId)
  } catch (err) {
    // スレッドを作る権限がないときなどは、通常の発言として流す
    console.log(err)
    return undefined
  }
}

const forwardToDiscord = async (message: SlackMessage) => {
  const pair = findPairBySlackChannel(message.channel)
  if (!pair) return
  if (!FORWARDED_SUBTYPES.includes(message.subtype)) return
  if (message.bot_id || !message.user) return

  const profile = await getSlackProfile(message.user)
  const { downloaded, skipped } = await downloadSlackFiles(message.files ?? [])
  const notes = skipped.map((name) => `（添付を転送できませんでした: ${name}）`)
  const chunks = splitForDiscord(
    await toDiscordContent(message.text ?? '', notes),
  )
  if (chunks.length === 0 && downloaded.length === 0) return

  const webhook = await getBridgeWebhook(pair.discordChannelId)
  const threadId = await resolveDiscordThreadId(message, pair.discordChannelId)
  const username = toDiscordUsername(profile.name, SLACK_SOURCE_LABEL)
  const avatarURL = profile.avatarUrl
  const discordMessageIds: string[] = []

  try {
    // 添付は先頭の投稿に付ける。編集で後ろの投稿が増減しても添付が残る
    for (let i = 0; i < Math.max(chunks.length, 1); i++) {
      const sent = await webhook.send({
        username,
        avatarURL,
        allowedMentions: NO_MENTIONS,
        content: chunks[i],
        files: i === 0 ? downloaded : [],
        threadId,
      })
      discordMessageIds.push(sent.id)
    }
  } catch (err) {
    // Webhook が消されていた場合に備えて、次回は取り直す
    forgetBridgeWebhook(pair.discordChannelId)
    throw err
  } finally {
    if (message.ts && discordMessageIds.length > 0) {
      await slackOriginLinks.set(slackMessageKey(message.channel, message.ts), {
        discordChannelId: pair.discordChannelId,
        discordMessageIds,
        discordThreadId: threadId,
        hasFiles: downloaded.length > 0,
        notes,
        username,
        avatarURL,
      })
      for (const id of discordMessageIds) {
        await discordCopies.set(id, {
          slackTs: message.ts,
          // 返信の ts はスレッドの親に使えないので、親の ts を覚えておく
          slackThreadTs:
            message.thread_ts !== message.ts ? message.thread_ts : undefined,
        })
      }
    }
  }
}

const syncEditToDiscord = async (channel: string, ts: string, text: string) => {
  const key = slackMessageKey(channel, ts)
  const link = await slackOriginLinks.get(key)
  if (!link) return

  const chunks = splitForDiscord(await toDiscordContent(text, link.notes))
  const plan = planDiscordEdit(link.discordMessageIds, chunks, link.hasFiles)
  const webhook = await getBridgeWebhook(link.discordChannelId)

  const threadId = link.discordThreadId
  const copy = await discordCopies.get(link.discordMessageIds[0])

  for (const { id, content } of plan.edits) {
    await webhook.editMessage(id, {
      content,
      allowedMentions: NO_MENTIONS,
      threadId,
    })
  }
  for (const id of plan.deletes) {
    await webhook.deleteMessage(id, threadId).catch((err) => console.log(err))
    await discordCopies.delete(id)
  }
  const sentIds: string[] = []
  for (const content of plan.sends) {
    const sent = await webhook.send({
      username: link.username,
      avatarURL: link.avatarURL,
      allowedMentions: NO_MENTIONS,
      content,
      threadId,
    })
    sentIds.push(sent.id)
    if (copy) await discordCopies.set(sent.id, copy)
  }

  await slackOriginLinks.set(key, {
    ...link,
    discordMessageIds: [...plan.edits.map(({ id }) => id), ...sentIds],
  })
}

const syncDeleteToDiscord = async (channel: string, ts: string) => {
  const key = slackMessageKey(channel, ts)
  const link = await slackOriginLinks.get(key)
  if (!link) return

  const webhook = await getBridgeWebhook(link.discordChannelId)
  for (const id of link.discordMessageIds) {
    // すでに Discord 側で消されていても、残りは消し切る
    await webhook
      .deleteMessage(id, link.discordThreadId)
      .catch((err) => console.log(err))
    await discordCopies.delete(id)
  }
  await slackOriginLinks.delete(key)
}

export const handleSlackMessage = async (event: SlackMessageEvent) => {
  if (event.subtype === 'message_deleted') {
    if (event.deleted_ts) {
      await syncDeleteToDiscord(event.channel, event.deleted_ts)
    }
    return
  }

  if (event.subtype === 'message_changed') {
    const ts = event.message?.ts
    if (!ts) return
    // 返信の付いた発言を消すと、削除ではなく tombstone への変更として届く
    if (event.message.subtype === 'tombstone') {
      await syncDeleteToDiscord(event.channel, ts)
      return
    }
    // リンクの展開や返信数の更新でも届くので、本文が変わったときだけ反映する
    if (event.message.text === event.previous_message?.text) return
    await syncEditToDiscord(event.channel, ts, event.message.text ?? '')
    return
  }

  await forwardToDiscord(event)
}

export const initSlackToDiscord = () => {
  app.message(async ({ message }) => {
    try {
      await handleSlackMessage(message as SlackMessageEvent)
    } catch (err) {
      console.log(err)
    }
  })
}
