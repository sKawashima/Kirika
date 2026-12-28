const DISCORD_MAX_CONTENT_LENGTH = 2000
const CODE_FENCE = '```'
// 投稿の頭で開き直すフェンスと、末尾で閉じるフェンスの分（改行込み）
const CODE_FENCE_RESERVE = (CODE_FENCE.length + 1) * 2

// コードブロックとインラインコードの中身には装飾の変換をかけない
const transformOutsideCode = (
  text: string,
  transform: (segment: string) => string,
  transformCode: (segment: string) => string = (segment) => segment,
) =>
  text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((segment, index) =>
      index % 2 === 1 ? transformCode(segment) : transform(segment),
    )
    .join('')

const unescapeSlackEntities = (text: string) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

const escapeSlackEntities = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export const slackToDiscordText = async (
  text: string,
  resolveUserName: (userId: string) => Promise<string>,
) => {
  const userIds = Array.from(
    new Set(Array.from(text.matchAll(/<@([UW][A-Z0-9]+)/g), (m) => m[1])),
  )
  const userNames = new Map<string, string>()
  await Promise.all(
    userIds.map(async (id) => userNames.set(id, await resolveUserName(id))),
  )

  const convertSlackTokens = (segment: string) =>
    segment.replace(/<([^<>\n]+)>/g, (_, inner: string) => {
      const [target, label] = inner.split('|')
      if (target.startsWith('@')) {
        return `@${userNames.get(target.slice(1)) ?? label ?? 'unknown'}`
      }
      if (target.startsWith('#')) return `#${label || 'channel'}`
      if (target.startsWith('!subteam')) return label || '@group'
      if (target.startsWith('!')) return `@${label || target.slice(1)}`
      if (target.startsWith('mailto:')) return label || target.slice(7)
      if (!label || label === target) return target
      return `[${label}](${target})`
    })

  const converted = transformOutsideCode(text, (segment) =>
    convertSlackTokens(segment)
      // 日本語は空白で区切られないので、前後が英数字でなければ装飾とみなす
      .replace(
        /(?<![*A-Za-z0-9])\*(?=\S)([^*\n]*[^*\s])\*(?![*A-Za-z0-9])/g,
        '**$1**',
      )
      .replace(
        /(?<![~A-Za-z0-9])~(?=\S)([^~\n]*[^~\s])~(?![~A-Za-z0-9])/g,
        '~~$1~~',
      ),
  )

  return unescapeSlackEntities(converted)
}

// cleanContent（メンションが表示名に解決済みの本文）を渡す前提
export const discordToSlackText = (cleanContent: string) =>
  transformOutsideCode(
    cleanContent,
    (segment) =>
      escapeSlackEntities(
        segment
          .replace(/<a?:(\w+):\d+>/g, ':$1:')
          .replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_, seconds: string) =>
            new Date(Number(seconds) * 1000).toLocaleString('ja-JP', {
              timeZone: 'Asia/Tokyo',
            }),
          ),
      )
        .replace(/^&gt; /gm, '> ')
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<$2|$1>')
        .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
        .replace(/~~([^~\n]+)~~/g, '~$1~')
        .replace(/^#{1,3} (.+)$/gm, '*$1*'),
    // Slack は表示時にエンティティを復号するので、コード内もエスケープは必要
    escapeSlackEntities,
  )

const DISCORD_MAX_USERNAME_LENGTH = 80

// 相手側で誰の発言かと出どころが分かるよう、名前の後ろにラベルを付ける
export const withSourceLabel = (name: string, label: string) =>
  `${name} [${label}]`

// Discord の Webhook の名前には使えない語と長さの上限がある。
// 長い名前はラベルが残るように名前の側を切る
export const toDiscordUsername = (name: string, label: string) => {
  const suffix = withSourceLabel('', label)
  const safeName =
    name
      .replace(/discord/gi, 'd1scord')
      .replace(/clyde/gi, 'c1yde')
      .slice(0, DISCORD_MAX_USERNAME_LENGTH - suffix.length)
      .trim() || 'Slack user'
  return `${safeName}${suffix}`
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff

export const splitForDiscord = (text: string) => {
  const chunks: string[] = []
  const maxPieceLength = DISCORD_MAX_CONTENT_LENGTH - CODE_FENCE_RESERVE
  let rest = text
  let inCodeBlock = false

  while (rest) {
    let piece = rest
    const fitsAsIs =
      rest.length + (inCodeBlock ? CODE_FENCE.length + 1 : 0) <=
      DISCORD_MAX_CONTENT_LENGTH
    if (fitsAsIs) {
      rest = ''
    } else {
      const newline = rest.lastIndexOf('\n', maxPieceLength)
      // 改行が手前すぎるときは、短い投稿を作らずに上限で切る
      let cut = newline > maxPieceLength / 2 ? newline : maxPieceLength
      // フェンスの記号そのものを 2 つの投稿に割らない
      let beforeBackticks = cut
      while (
        beforeBackticks > 0 &&
        rest[beforeBackticks - 1] === '`' &&
        rest[beforeBackticks] === '`'
      ) {
        beforeBackticks -= 1
      }
      if (beforeBackticks > 0) cut = beforeBackticks
      // 絵文字などのサロゲートペアを 2 つの投稿に割らない
      if (cut > 1 && isHighSurrogate(rest.charCodeAt(cut - 1))) cut -= 1
      piece = rest.slice(0, cut)
      rest = rest.slice(cut).replace(/^\n/, '')
    }

    // コードブロックの途中で切れたら、その投稿で閉じて次の投稿で開き直す
    const startsInCodeBlock = inCodeBlock
    const fenceCount = piece.split(CODE_FENCE).length - 1
    if (fenceCount % 2 === 1) inCodeBlock = !inCodeBlock
    const endsInCodeBlock = inCodeBlock && rest.length > 0
    chunks.push(
      `${startsInCodeBlock ? `${CODE_FENCE}\n` : ''}${piece}${
        endsInCodeBlock ? `\n${CODE_FENCE}` : ''
      }`,
    )
  }

  return chunks
}
