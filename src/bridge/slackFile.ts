type DownloadCheck = {
  responseContentType: string
  fileMimetype?: string
  expectedBytes?: number
  actualBytes: number
}

// 権限不足だと、ファイルの代わりにログイン画面の HTML が返ることがある。
// HTML ファイルそのものの添付は、Slack が持つサイズと一致するかで見分ける
export const looksLikeLoginPage = ({
  responseContentType,
  fileMimetype,
  expectedBytes,
  actualBytes,
}: DownloadCheck) => {
  if (!responseContentType.startsWith('text/html')) return false
  if (!fileMimetype?.startsWith('text/html')) return true
  return actualBytes !== expectedBytes
}
