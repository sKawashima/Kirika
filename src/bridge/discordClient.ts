import {
  ChannelType,
  Client,
  GatewayIntentBits,
  Partials,
  type Webhook,
} from 'discord.js'

const WEBHOOK_NAME = 'Kirika Bridge'

export const discordClient = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  // キャッシュにない古い発言の編集と削除も受け取る
  partials: [Partials.Message],
})

const webhookCache = new Map<string, Webhook>()

// チャンネルごとに Kirika 用の Webhook を 1 つ用意して使い回す
export const getBridgeWebhook = async (channelId: string) => {
  const cached = webhookCache.get(channelId)
  if (cached) return cached

  const channel = await discordClient.channels.fetch(channelId)
  if (channel?.type !== ChannelType.GuildText) {
    throw new Error(`Discord channel ${channelId} is not a text channel`)
  }

  const webhooks = await channel.fetchWebhooks()
  const webhook =
    webhooks.find(
      (hook) => hook.owner?.id === discordClient.user?.id && !!hook.token,
    ) ?? (await channel.createWebhook({ name: WEBHOOK_NAME }))

  webhookCache.set(channelId, webhook)
  return webhook
}

export const forgetBridgeWebhook = (channelId: string) =>
  webhookCache.delete(channelId)

const THREAD_NAME_MAX_LENGTH = 50

const toThreadName = (content: string) =>
  content.replace(/\s+/g, ' ').trim().slice(0, THREAD_NAME_MAX_LENGTH) ||
  'スレッド'

// 発言にぶら下がるスレッドを用意して、その ID を返す。
// 発言から作ったスレッドの ID は、元の発言の ID と同じになる
export const ensureThreadOnMessage = async (
  channelId: string,
  messageId: string,
) => {
  const channel = await discordClient.channels.fetch(channelId)
  if (channel?.type !== ChannelType.GuildText) {
    throw new Error(`Discord channel ${channelId} is not a text channel`)
  }

  const message = await channel.messages.fetch(messageId)
  if (message.hasThread) return message.id

  const thread = await message.startThread({
    name: toThreadName(message.cleanContent),
  })
  return thread.id
}
