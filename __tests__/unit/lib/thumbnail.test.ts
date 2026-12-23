import { describe, expect, it } from 'vitest'
import { thumbnailSrcSet } from '@/lib/thumbnail'

const numbered = 'https://nicovideo.cdn.nimg.jp/thumbnails/47193345/47193345.73389890'
const unnumbered = 'https://nicovideo.cdn.nimg.jp/thumbnails/500873/500873'
const nHd =
  'https://img.cdn.nimg.jp/s/nicovideo/thumbnails/47193345/47193345.73389890.original/r640x360l.webp?key=abc123'

describe('thumbnailSrcSet', () => {
  it('M型（320x180）と nHd 型（640x360）を候補にする', () => {
    expect(thumbnailSrcSet({ thumbURL: numbered, nHdThumbURL: nHd })).toBe(`${numbered}.M 320w, ${nHd} 640w`)
  })

  it('nHd 型の URL がないデータ（古い世代・マイリスト）では M型だけを候補にする', () => {
    expect(thumbnailSrcSet({ thumbURL: numbered })).toBe(`${numbered}.M 320w`)
  })

  it('連番のない古い動画には M型がないことがあるので、候補に入れない', () => {
    expect(thumbnailSrcSet({ thumbURL: unnumbered, nHdThumbURL: nHd })).toBe(`${nHd} 640w`)
    expect(thumbnailSrcSet({ thumbURL: unnumbered })).toBeUndefined()
  })

  it.each([
    ['', '空'],
    ['/cantwatch.jpg', '代替画像'],
    [`${numbered}.L`, '型が付いた URL'],
    ['https://tn.smilevideo.jp/smile?i=500873', '旧配信元'],
    ['https://example.com/thumbnails/1/1.2', '別のホスト'],
  ])('%s（%s）には型を付け足さない', (thumbURL) => {
    expect(thumbnailSrcSet({ thumbURL })).toBeUndefined()
  })
})
