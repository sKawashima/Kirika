// 転送元のメッセージと、相手側に作った投稿の対応表。
// 編集と削除を相手側に反映するために使う。
//
// メモリ上に持つので、プロセスの再起動で消える。再起動より前に転送した
// メッセージの編集と削除は反映されない。永続化したくなったら、
// createLinkStore の中身を DB に差し替える。

// Slack の発言を Discord に転送したときの記録
export type SlackOriginLink = {
  discordChannelId: string
  discordMessageIds: string[]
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

export const slackMessageKey = (channelId: string, ts: string) =>
  `${channelId}:${ts}`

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
