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
