import {
  type Attachment,
  Events,
  type Message,
  MessageType,
  type PartialMessage,
} from 'discord.js'
import app from '../initBolt'
import {
  DISCORD_SOURCE_LABEL,
  findPairByDiscordChannel,
  SLACK_MAX_FILE_BYTES,
} from './config'
import { discordClient } from './discordClient'
import { discordToSlackText, withSourceLabel } from './format'
import {
  discordOriginLinks,
  discordThreadRoots,
  findSlackThreadTs,
  slackCopies,
  slackMessageKey,
} from './messageLinks'

const FORWARDED_TYPES = [MessageType.Default, MessageType.Reply]

type UploadedFile = { id: string; title: string }

// 添付 1 件を Discord から取得して、Slack のアップロード先に送る。
// この時点ではまだチャンネルには出ない
const transferAttachment = async (
  attachment: Attachment,
): Promise<UploadedFile> => {
  const downloaded = await fetch(attachment.url)
  if (!downloaded.ok) {
    throw new Error(`Failed to download ${attachment.name}`)
  }
  const body = Buffer.from(await downloaded.arrayBuffer())

  const { upload_url, file_id } = await app.client.files.getUploadURLExternal({
    filename: attachment.name,
    length: body.length,
  })
  const uploaded = await fetch(upload_url, { method: 'POST', body })
  if (!uploaded.ok) {
    throw new Error(`Failed to upload ${attachment.name}`)
  }

  return { id: file_id, title: attachment.name }
}

// Discord の添付 URL は期限付きなので、取得して Slack に上げ直す。
// まとめて取得するとメモリを使い切るので、1 件ずつ取得して送り、
// 同時にメモリに載るのを 1 件分に抑える
const transferDiscordFiles = async (message: Message) => {
  const uploaded: UploadedFile[] = []
  const skipped: string[] = []

  for (const attachment of message.attachments.values()) {
    if (attachment.size > SLACK_MAX_FILE_BYTES) {
      skipped.push(attachment.name)
      continue
    }
    try {
      uploaded.push(await transferAttachment(attachment))
    } catch (err) {
      console.log(err)
      skipped.push(attachment.name)
    }
  }

  return { uploaded, skipped }
}

const getIdentity = (message: Message) => ({
  name: withSourceLabel(
    message.member?.displayName ?? message.author.displayName,
    DISCORD_SOURCE_LABEL,
  ),
  iconUrl: (message.member ?? message.author).displayAvatarURL({
    extension: 'png',
    size: 256,
  }),
})

const toSlackText = (message: Message, notes: string[]) =>
  [discordToSlackText(message.cleanContent), ...notes]
    .filter((line) => line)
    .join('\n')

// Discord のスレッド内の発言と返信は、Slack では対応する投稿のスレッドに入れる。
// 対応する投稿が分からないときは、通常の発言として流す
const resolveSlackThreadTs = async (message: Message) => {
  if (message.channel.isThread()) {
    return (
      (await discordThreadRoots.get(message.channelId)) ??
      // 発言から作ったスレッドの ID は、元の発言の ID と同じ
      (await findSlackThreadTs(message.channelId))
    )
  }
  const repliedTo =
    message.type === MessageType.Reply
      ? message.reference?.messageId
      : undefined
  return repliedTo ? findSlackThreadTs(repliedTo) : undefined
}

const forwardToSlack = async (message: Message) => {
  // スレッド内の発言は channelId がスレッド自身の ID になるので、親で探す
  const sourceChannelId = message.channel.isThread()
    ? message.channel.parentId
    : message.channelId
  const pair = findPairByDiscordChannel(sourceChannelId)
  if (!pair) return
  // Webhook 経由の投稿（Slack から転送したもの）と bot の投稿は流さない
  if (message.webhookId || message.author.bot || message.system) return
  if (!FORWARDED_TYPES.includes(message.type)) return

  const { name, iconUrl } = getIdentity(message)
  const { uploaded, skipped } = await transferDiscordFiles(message)
  const notes = skipped.map((file) => `（添付を転送できませんでした: ${file}）`)
  const text = toSlackText(message, notes)
  const threadTs = await resolveSlackThreadTs(message)
  const discordThreadId = message.channel.isThread()
    ? message.channelId
    : undefined

  let textTs: string | undefined
  let fileIds: string[] = []

  try {
    if (text) {
      const posted = await app.client.chat.postMessage({
        channel: pair.slackChannelId,
        text,
        username: name,
        icon_url: iconUrl,
        thread_ts: threadTs,
      })
      textTs = posted.ts
    }

    if (uploaded.length > 0) {
      // 送っておいたファイルを、1 つの投稿としてチャンネルに出す。
      // ファイル投稿は名前とアイコンを差し替えられないので、コメントで発言者を示す
      await app.client.files.completeUploadExternal({
        channel_id: pair.slackChannelId,
        initial_comment: `${name} の添付`,
        files: uploaded,
        thread_ts: threadTs,
      })
      fileIds = uploaded.map((file) => file.id)
    }
  } finally {
    if (textTs || fileIds.length > 0) {
      await discordOriginLinks.set(message.id, {
        slackChannelId: pair.slackChannelId,
        textTs,
        threadTs,
        fileIds,
        text,
        notes,
      })
    }
    // Slack で親になれる投稿は、Slack 側の返信から元の発言を引けるようにする
    if (textTs && !threadTs) {
      await slackCopies.set(slackMessageKey(pair.slackChannelId, textTs), {
        discordMessageId: message.id,
        discordThreadId,
      })
      // 親が見つからないスレッドは、最初の発言を Slack 側の親にする
      if (discordThreadId) await discordThreadRoots.set(discordThreadId, textTs)
    }
  }
}

const syncEditToSlack = async (updated: Message | PartialMessage) => {
  const link = await discordOriginLinks.get(updated.id)
  if (!link) return

  // 古い発言は本文を持たない状態で届くので、取り直す
  const message = (updated.partial ? await updated.fetch() : updated) as Message
  const text = toSlackText(message, link.notes)
  // 埋め込みの展開などでも届くので、本文が変わったときだけ反映する
  if (text === link.text) return

  let textTs = link.textTs
  if (text && textTs) {
    await app.client.chat.update({
      channel: link.slackChannelId,
      ts: textTs,
      text,
    })
  } else if (text) {
    // 添付だけだった発言に、編集で本文が付いた
    const { name, iconUrl } = getIdentity(message)
    const posted = await app.client.chat.postMessage({
      channel: link.slackChannelId,
      text,
      username: name,
      icon_url: iconUrl,
      thread_ts: link.threadTs,
    })
    textTs = posted.ts
  } else if (textTs) {
    // 編集で本文が消え、添付だけが残った
    await app.client.chat.delete({ channel: link.slackChannelId, ts: textTs })
    textTs = undefined
  }

  await discordOriginLinks.set(updated.id, { ...link, text, textTs })
}

const syncDeleteToSlack = async (messageId: string) => {
  const link = await discordOriginLinks.get(messageId)
  if (!link) return

  // すでに Slack 側で消されていても、残りは消し切る
  if (link.textTs) {
    await app.client.chat
      .delete({ channel: link.slackChannelId, ts: link.textTs })
      .catch((err) => console.log(err))
  }
  for (const file of link.fileIds) {
    await app.client.files.delete({ file }).catch((err) => console.log(err))
  }
  await discordOriginLinks.delete(messageId)
}

const logErrors =
  <Args extends unknown[]>(handler: (...args: Args) => Promise<void>) =>
  async (...args: Args) => {
    try {
      await handler(...args)
    } catch (err) {
      console.log(err)
    }
  }

export const initDiscordToSlack = () => {
  discordClient.on(Events.MessageCreate, logErrors(forwardToSlack))
  discordClient.on(
    Events.MessageUpdate,
    logErrors(async (_previous, updated) => syncEditToSlack(updated)),
  )
  discordClient.on(
    Events.MessageDelete,
    logErrors(async (deleted) => syncDeleteToSlack(deleted.id)),
  )
  discordClient.on(
    Events.MessageBulkDelete,
    logErrors(async (deleted) => {
      for (const id of deleted.keys()) await syncDeleteToSlack(id)
    }),
  )
}
