// 「サムネイルを保存」で使う画像の URL を、動画ページの HTML から取り出す。
// サイトの app/api/hd-thumbnail と Green Worker の両方が使う（ブラウザからの要求は Green が処理する）
import { extractServerResponseData } from './pipeline/fetch-ranking'
import { isThumbnailCdnUrl } from './thumbnail-hosts'

// .M / .L を外し、.original を付けて最大サイズの URL にする
function toOriginalSizeUrl(thumbnailUrl: string): string {
  const [urlBase = '', urlQuery] = thumbnailUrl.split('?')
  let originalUrl = urlBase.replace(/\.(M|L)($|\/)/g, '$2')
  if (!originalUrl.includes('.original')) {
    originalUrl = originalUrl.replace(/(\.\d+)($|\/)/g, '$1.original$2')
  }
  return urlQuery ? `${originalUrl}?${urlQuery}` : originalUrl
}

// 公式ページの埋め込みデータにある、プレイヤーに出る画像（960x540）。ショートは縦長の専用画像
function extractPlayerThumbnailUrl(html: string): string | null {
  try {
    const { thumbnail } = extractServerResponseData(html).data.response.$watchV4.data.video
    const url = thumbnail.short ?? thumbnail.player
    return isThumbnailCdnUrl(url) ? url : null
  } catch {
    return null
  }
}

/**
 * 保存に使うサムネイルの URL。og:image、thumbnail の meta、プレイヤーの画像の順に探す。
 * 公式の og:image と thumbnail の meta は、動画によって再生ボタンを焼き込んだ画像（goptim.video.nimg.jp）や
 * 白い画像（resource.video.nimg.jp）になる。どちらも許可ホストにないので採用せず、プレイヤーの画像を使う。
 * ページの値は信用しない: ニコニコの画像 CDN の https URL でなければ採用しない
 * （利用者はこの URL をプロキシ経由で保存し、だめなら新しいタブで開く）
 */
export function extractHdThumbnailUrl(html: string): string | null {
  // 属性の順序が異なる場合も対応（content が先にくる場合）
  const ogImageMatch = html.match(/<meta[^>]+(?:property=["']og:image["'][^>]+content=["']([^"']+)["']|content=["']([^"']+)["'][^>]+property=["']og:image["'])/i)
  const ogImage = ogImageMatch ? ogImageMatch[1] || ogImageMatch[2] : undefined
  if (ogImage && isThumbnailCdnUrl(ogImage)) {
    // 1280x720 / .original はそのまま、それ以外は .original で最大サイズを試す
    return ogImage.includes('1280x720') || ogImage.includes('.original') ? ogImage : toOriginalSizeUrl(ogImage)
  }

  const thumbnailMatch = html.match(/<meta[^>]+name=["']thumbnail["'][^>]+content=["']([^"']+)["']/i)
  const thumbnail = thumbnailMatch?.[1]
  if (thumbnail && isThumbnailCdnUrl(thumbnail)) {
    return toOriginalSizeUrl(thumbnail)
  }

  return extractPlayerThumbnailUrl(html)
}
