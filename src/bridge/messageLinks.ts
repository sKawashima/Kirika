// 転送元のメッセージと、相手側に作った投稿の対応表。
// 編集と削除を相手側に反映するためと、スレッドを相手側でも
// 同じ発言にぶら下げるために使う。
//
// メモリ上に持つので、プロセスの再起動で消える。再起動より前に転送した
// メッセージには、編集・削除・スレッドの対応付けが効かない。
// 永続化したくなったら、createLinkStore の中身を DB に差し替える。

// Slack の発言を Discord に転送したときの記録
export type SlackOriginLink = {
  discordChannelId: string
  discordMessageIds: string[]
  // スレッドの中に投稿したときの、そのスレッド
  discordThreadId?: string
  hasFiles: boolean
  // 本文の後ろに足した「添付を転送できませんでした」の行
  notes: string[]
  username: string
  avatarURL?: string
}

// Discord の発言を Slack に転送したときの記録
export type DiscordOriginLink = {
  slackChannelId: string
  textTs?: string
  // スレッドの返信として投稿したときの、そのスレッドの親
  threadTs?: string
  fileIds: string[]
  text: string
  notes: string[]
}

const MAX_LINKS = 5000

export const createLinkStore = <Link>(maxLinks = MAX_LINKS) => {
  const links = new Map<string, Link>()

  return {
    get: async (key: string) => links.get(key),
    set: async (key: string, link: Link) => {
      links.delete(key)
      links.set(key, link)
      // 古いものから捨てて、メモリを使い続けないようにする
      while (links.size > maxLinks) {
        links.delete(links.keys().next().value)
      }
    },
    delete: async (key: string) => {
      links.delete(key)
    },
  }
}

export const slackOriginLinks = createLinkStore<SlackOriginLink>()
export const discordOriginLinks = createLinkStore<DiscordOriginLink>()

// Kirika が Slack に作った投稿から、元の Discord の発言を引く
export const slackCopies = createLinkStore<{
  discordMessageId: string
  // 元の発言が Discord のスレッドの中にあるときの、そのスレッド
  discordThreadId?: string
}>()

// Webhook が Discord に作った投稿から、元の Slack の発言を引く
export const discordCopies = createLinkStore<{
  slackTs: string
  slackThreadTs?: string
}>()

// 対応する親が Slack にない Discord のスレッドと、Slack 側で親にした投稿
export const discordThreadRoots = createLinkStore<string>()

export const slackMessageKey = (channelId: string, ts: string) =>
  `${channelId}:${ts}`

// Slack のスレッドの親に対応する、Discord 側の投稿先を探す。
// messageId はその発言にスレッドを作る、threadId は既存のスレッドに入れる
export const findDiscordThreadTarget = async (
  slackChannelId: string,
  threadTs: string,
): Promise<{ messageId?: string; threadId?: string } | undefined> => {
  const key = slackMessageKey(slackChannelId, threadTs)

  const forwarded = await slackOriginLinks.get(key)
  if (forwarded) return { messageId: forwarded.discordMessageIds[0] }

  const copy = await slackCopies.get(key)
  if (!copy) return undefined
  return copy.discordThreadId
    ? { threadId: copy.discordThreadId }
    : { messageId: copy.discordMessageId }
}

// Discord の発言に対応する、Slack 側のスレッドの親を探す。
// 対応する投稿がスレッドの返信なら、そのスレッドの親を返す
export const findSlackThreadTs = async (discordMessageId: string) => {
  const forwarded = await discordOriginLinks.get(discordMessageId)
  if (forwarded) return forwarded.threadTs ?? forwarded.textTs

  const copy = await discordCopies.get(discordMessageId)
  return copy ? (copy.slackThreadTs ?? copy.slackTs) : undefined
}

type DiscordEditPlan = {
  edits: { id: string; content: string }[]
  deletes: string[]
  sends: string[]
}

// Slack の編集を、Discord に作ってある投稿へどう反映するかを決める。
// 長文は複数の投稿に分かれているので、編集で数が変わることがある
export const planDiscordEdit = (
  messageIds: string[],
  chunks: string[],
  hasFiles: boolean,
): DiscordEditPlan => {
  // 添付は先頭の投稿に付いているので、本文が空になっても先頭は残す
  const contents = chunks.length === 0 && hasFiles ? [''] : chunks
  const kept = Math.min(messageIds.length, contents.length)

  return {
    edits: messageIds
      .slice(0, kept)
      .map((id, index) => ({ id, content: contents[index] })),
    deletes: messageIds.slice(kept),
    sends: contents.slice(kept),
  }
}
