export type BridgePair = {
  slackChannelId: string
  discordChannelId: string
}

// Slack と Discord のチャンネルの組み合わせ。増やすときはここに 1 行足す。
// 例: { slackChannelId: 'C0123456789', discordChannelId: '123456789012345678' }
export const bridgePairs: BridgePair[] = [
  { slackChannelId: 'C0D1CJ95X24', discordChannelId: '1586955463285539029' },
]

// 転送した発言の名前の後ろに付ける、出どころの表示
export const SLACK_SOURCE_LABEL = 'ハマ帝国'
export const DISCORD_SOURCE_LABEL = '特別自治区'

// Discord の Webhook で送れる添付 1 件の上限（ブーストなしのサーバーの上限）
export const DISCORD_MAX_FILE_BYTES = 10 * 1024 * 1024

// Discord は 1 回の投稿全体でも大きさに上限（25MB）がある。
// 超えると投稿ごと失敗するので、添付の合計をこの範囲に収める
export const DISCORD_MAX_TOTAL_FILE_BYTES = 24 * 1024 * 1024

// Slack へ再アップロードする添付 1 件の上限。1 件ずつメモリに載せて送るので、
// dyno のメモリ（512MB）に対して十分小さくしておく
export const SLACK_MAX_FILE_BYTES = 25 * 1024 * 1024

export const findPairBySlackChannel = (channelId: string) =>
  bridgePairs.find((pair) => pair.slackChannelId === channelId)

export const findPairByDiscordChannel = (channelId: string) =>
  bridgePairs.find((pair) => pair.discordChannelId === channelId)
