import type { RankingItem } from '../types/ranking'

// 連番付きの URL（…/thumbnails/47193345/47193345.73389890）には M型（320x180）がある。
// 連番のない古い動画にはないことがあるので、M型を足さない
const HAS_M_TYPE = /^https:\/\/nicovideo\.cdn\.nimg\.jp\/thumbnails\/\d+\/\d+\.\d+$/

/** M型（320x180）のサムネイルがある動画か */
export function hasMTypeThumbnail(thumbURL: string): boolean {
  return HAS_M_TYPE.test(thumbURL)
}

/**
 * サムネイルの大きい画像（<img> の srcSet）。M型があれば M型、なければ nHd 型（640x360）を使う。
 * カードの大きさでは見た目がほとんど変わらないのに、nHd 型は M型の約 6 倍重い（90KB と 14KB）。
 * M型のない古い動画は元の画像が小さく、nHd 型でも 12KB ほどで済む（2026-12-24 実測）。
 * thumbURL は 130x100 で荒いので、大きい画像が読めないときの戻り先としてだけ使う
 */
export function thumbnailSrcSet({
  thumbURL,
  nHdThumbURL,
}: Pick<RankingItem, 'thumbURL' | 'nHdThumbURL'>): string | undefined {
  return hasMTypeThumbnail(thumbURL) ? `${thumbURL}.M` : nHdThumbURL
}
