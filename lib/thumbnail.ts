import type { RankingItem } from '@/types/ranking'

// 連番付きの URL（…/thumbnails/47193345/47193345.73389890）には M型（320x180）がある。
// 連番のない古い動画にはないことがあるので、M型を足さない
const HAS_M_TYPE = /^https:\/\/nicovideo\.cdn\.nimg\.jp\/thumbnails\/\d+\/\d+\.\d+$/

/**
 * サムネイルの大きい画像の候補（<img> の srcSet）。どれを読むかは表示幅と画面密度からブラウザが選ぶ。
 * thumbURL は 130x100 で荒いので、大きい画像が読めないときの戻り先としてだけ使う
 */
export function thumbnailSrcSet({
  thumbURL,
  nHdThumbURL,
}: Pick<RankingItem, 'thumbURL' | 'nHdThumbURL'>): string | undefined {
  const candidates = [
    HAS_M_TYPE.test(thumbURL) && `${thumbURL}.M 320w`,
    nHdThumbURL && `${nHdThumbURL} 640w`,
  ].filter(Boolean)

  return candidates.length > 0 ? candidates.join(', ') : undefined
}
