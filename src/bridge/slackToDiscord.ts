import app from '../initBolt'
import {
  DISCORD_MAX_FILE_BYTES,
  findPairBySlackChannel,
  SLACK_SOURCE_LABEL,
} from './config'
import { forgetBridgeWebhook, getBridgeWebhook } from './discordClient'
import {
  slackToDiscordText,
  splitForDiscord,
  toDiscordUsername,
} from './format'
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
  text?: string
  files?: SlackFile[]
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

  for (const file of files) {
    const name = file.name || 'file'
    if (
      !file.url_private ||
      !isSlackHostedFile(file.url_private) ||
      (file.size ?? 0) > DISCORD_MAX_FILE_BYTES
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
      if (!response.ok || isLoginPage) {
        skipped.push(name)
        continue
      }
      downloaded.push({ attachment, name })
    } catch (err) {
      console.log(err)
      skipped.push(name)
    }
  }

  return { downloaded, skipped }
}

const forwardToDiscord = async (message: SlackMessage) => {
  const pair = findPairBySlackChannel(message.channel)
  if (!pair) return
  if (!FORWARDED_SUBTYPES.includes(message.subtype)) return
  if (message.bot_id || !message.user) return

  const profile = await getSlackProfile(message.user)
  const text = await slackToDiscordText(message.text ?? '', resolveUserName)
  const { downloaded, skipped } = await downloadSlackFiles(message.files ?? [])

  const content = [
    text,
    ...skipped.map((name) => `（添付を転送できませんでした: ${name}）`),
  ]
    .filter((line) => line)
    .join('\n')
  const chunks = splitForDiscord(content)
  if (chunks.length === 0 && downloaded.length === 0) return

  const webhook = await getBridgeWebhook(pair.discordChannelId)
  const base = {
    username: toDiscordUsername(profile.name, SLACK_SOURCE_LABEL),
    avatarURL: profile.avatarUrl,
    allowedMentions: { parse: [] },
  }

  try {
    // 添付は最後の投稿に付ける
    for (let i = 0; i < Math.max(chunks.length, 1); i++) {
      const isLast = i >= chunks.length - 1
      await webhook.send({
        ...base,
        content: chunks[i],
        files: isLast ? downloaded : [],
      })
    }
  } catch (err) {
    // Webhook が消されていた場合に備えて、次回は取り直す
    forgetBridgeWebhook(pair.discordChannelId)
    throw err
  }
}

export const initSlackToDiscord = () => {
  app.message(async ({ message }) => {
    try {
      await forwardToDiscord(message as SlackMessage)
    } catch (err) {
      console.log(err)
    }
  })
}
