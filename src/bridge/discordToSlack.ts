import { Events, type Message, MessageType } from 'discord.js'
import app from '../initBolt'
import {
  DISCORD_SOURCE_LABEL,
  findPairByDiscordChannel,
  SLACK_MAX_FILE_BYTES,
} from './config'
import { discordClient } from './discordClient'
import { discordToSlackText, withSourceLabel } from './format'

const FORWARDED_TYPES = [MessageType.Default, MessageType.Reply]

// Discord の添付 URL は期限付きなので、取得して Slack に上げ直す
const downloadDiscordFiles = async (message: Message) => {
  const downloaded: { file: Buffer; filename: string }[] = []
  const skipped: string[] = []

  for (const attachment of message.attachments.values()) {
    if (attachment.size > SLACK_MAX_FILE_BYTES) {
      skipped.push(attachment.name)
      continue
    }
    try {
      const response = await fetch(attachment.url)
      if (!response.ok) {
        skipped.push(attachment.name)
        continue
      }
      downloaded.push({
        file: Buffer.from(await response.arrayBuffer()),
        filename: attachment.name,
      })
    } catch (err) {
      console.log(err)
      skipped.push(attachment.name)
    }
  }

  return { downloaded, skipped }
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

  const name = withSourceLabel(
    message.member?.displayName ?? message.author.displayName,
    DISCORD_SOURCE_LABEL,
  )
  const iconUrl = (message.member ?? message.author).displayAvatarURL({
    extension: 'png',
    size: 256,
  })
  const { downloaded, skipped } = await downloadDiscordFiles(message)

  const text = [
    discordToSlackText(message.cleanContent),
    ...skipped.map((file) => `（添付を転送できませんでした: ${file}）`),
  ]
    .filter((line) => line)
    .join('\n')

  if (text) {
    await app.client.chat.postMessage({
      channel: pair.slackChannelId,
      text,
      username: name,
      icon_url: iconUrl,
    })
  }

  if (downloaded.length > 0) {
    // ファイル投稿は名前とアイコンを差し替えられないので、コメントで発言者を示す
    await app.client.files.uploadV2({
      channel_id: pair.slackChannelId,
      initial_comment: `${name} の添付`,
      file_uploads: downloaded,
    })
  }
}

export const initDiscordToSlack = () => {
  discordClient.on(Events.MessageCreate, async (message) => {
    try {
      await forwardToSlack(message)
    } catch (err) {
      console.log(err)
    }
  })
}
