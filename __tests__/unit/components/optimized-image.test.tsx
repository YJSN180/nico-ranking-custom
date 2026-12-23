import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { OptimizedImage, isNicoCdnImage } from '@/components/optimized-image'

// Next.js Image コンポーネントのモック
vi.mock('next/image', () => ({
  __esModule: true,
  default: ({ src, alt, width, height, fill, sizes, style, loading, priority, className, onClick, unoptimized, onError, ...props }: any) => {
    // テスト用のデータ属性を追加
    return (
      <img
        src={src}
        alt={alt}
        width={width}
        height={height}
        style={style}
        loading={loading}
        className={className}
        onClick={onClick}
        onError={onError}
        data-fill={fill}
        data-sizes={sizes}
        data-priority={priority}
        data-unoptimized={unoptimized}
        data-next-image="true"
        {...props}
      />
    )
  }
}))

describe('OptimizedImage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('ニコニコ動画CDN画像の特別な扱い', () => {
    it('ニコニコ動画CDNの画像は通常の<img>タグで表示されること', () => {
      const { container } = render(
        <OptimizedImage
          src="https://secure-dcdn.cdn.nimg.jp/nicoaccount/usericon/1234567.jpg"
          alt="Nico CDN image"
          width={100}
          height={100}
          sizes="100px"
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      // ニコニコ動画CDNの画像は通常の<img>タグで表示される
      // そのため、Next.js Image固有の属性（data-sizes, data-fill等）は設定されない
      expect(img?.getAttribute('data-sizes')).toBeNull()
      expect(img?.getAttribute('data-fill')).toBeNull()
      expect(img?.getAttribute('data-priority')).toBeNull()
      expect(img?.getAttribute('data-unoptimized')).toBeNull()
    })

    it('ニコニコ動画の各種CDNドメインが正しく識別されること', () => {
      const nicoUrls = [
        'https://tn.smilevideo.jp/thumbnail.jpg',
        'https://nicovideo.cdn.nimg.jp/video.jpg',
        'https://secure-dcdn.cdn.nimg.jp/usericon.jpg',
        // 2026-09 からのユーザーアイコン配信元
        'https://img.nicoprofile.nimg.jp/usericon/159/1594318.jpg?1546416069'
      ]

      nicoUrls.forEach(url => {
        const { container } = render(
          <OptimizedImage
            src={url}
            alt="Nico image"
            width={100}
            height={100}
          />
        )

        const img = container.querySelector('img')
        expect(img).toBeTruthy()
        // 通常の<img>タグが使用されていることを確認
        expect(img?.getAttribute('data-unoptimized')).toBeNull()
      })
    })
  })

  describe('ニコニコ系 CDN の判定', () => {
    it('*.nimg.jp / *.smilevideo.jp は最適化を通さず元 URL のまま <img> で表示する', () => {
      const { container } = render(
        <OptimizedImage src="https://img.nicoprofile.nimg.jp/usericon/159/1594318.jpg?1546416069" alt="icon" width={18} height={18} />
      )
      const img = container.querySelector('img')
      expect(img?.getAttribute('src')).toBe('https://img.nicoprofile.nimg.jp/usericon/159/1594318.jpg?1546416069')
      // next/image（モックは data-next-image を付ける）を通していない
      expect(img?.getAttribute('data-next-image')).toBeNull()
    })

    it('isNicoCdnImage はニコニコ系ホストだけを真にする', () => {
      expect(isNicoCdnImage('https://img.nicoprofile.nimg.jp/usericon/1/1.jpg')).toBe(true)
      expect(isNicoCdnImage('https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch1.jpg')).toBe(true)
      expect(isNicoCdnImage('https://tn.smilevideo.jp/smile?i=1')).toBe(true)
      expect(isNicoCdnImage('https://example.com/nimg.jp/x.jpg')).toBe(false)
      expect(isNicoCdnImage('https://evil-nimg.jp/x.jpg')).toBe(false)
      expect(isNicoCdnImage('/local.png')).toBe(false)
      expect(isNicoCdnImage(undefined)).toBe(false)
    })
  })

  describe('大きい画像の候補（srcSet）', () => {
    const src = 'https://nicovideo.cdn.nimg.jp/thumbnails/1/1.2'
    const srcSet = `${src}.M 320w`
    const renderThumbnail = (onError?: () => void) => {
      const { container } = render(
        <OptimizedImage src={src} srcSet={srcSet} sizes="160px" alt="動画" width={160} height={90} onError={onError} />
      )
      return container.querySelector('img')!
    }

    it('ニコニコ系 CDN の画像に srcset と sizes を付ける', () => {
      const img = renderThumbnail()
      expect(img.getAttribute('src')).toBe(src)
      expect(img.getAttribute('srcset')).toBe(srcSet)
      expect(img.getAttribute('sizes')).toBe('160px')
    })

    it('大きい画像が読めないときは、代替画像ではなく元の画像に戻す', () => {
      const onError = vi.fn()
      const img = renderThumbnail(onError)

      fireEvent.error(img)

      expect(img.getAttribute('srcset')).toBeNull()
      expect(img.getAttribute('sizes')).toBe('160px')
      expect(img.getAttribute('src')).toBe(src)
      expect(img.getAttribute('alt')).toBe('動画')
      // 元の画像はまだ試していないので、視聴できない動画として扱わない
      expect(onError).not.toHaveBeenCalled()
    })

    it('元の画像も読めないときに代替画像を出す', () => {
      const onError = vi.fn()
      const img = renderThumbnail(onError)

      fireEvent.error(img)
      fireEvent.error(img)

      expect(img.getAttribute('srcset')).toBeNull()
      expect(img.getAttribute('src')).toBe('/cantwatch.jpg')
      expect(img.getAttribute('alt')).toBe('視聴できません')
      expect(onError).toHaveBeenCalledTimes(1)
    })
  })

  describe('外部画像の最適化', () => {
    it('外部画像に対してもNext.jsの画像最適化が有効になること（unoptimized未設定）', () => {
      const { container } = render(
        <OptimizedImage
          src="https://example.com/image.jpg"
          alt="External image"
          width={100}
          height={100}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      // unoptimizedが設定されていないこと（最適化が有効）
      expect(img?.getAttribute('data-unoptimized')).toBeNull()
    })

    it('ローカル画像に対してNext.jsの画像最適化が有効になること（unoptimized未設定）', () => {
      const { container } = render(
        <OptimizedImage
          src="/local/image.jpg"
          alt="Local image"
          width={100}
          height={100}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      // unoptimizedが設定されていないこと
      expect(img?.getAttribute('data-unoptimized')).toBeNull()
    })

    it('投稿者アイコンサイズ（18x18）で正しくレンダリングされること', () => {
      const { container } = render(
        <OptimizedImage
          src="https://secure-dcdn.cdn.nimg.jp/nicoaccount/usericon/1234567.jpg"
          alt="Author icon"
          width={18}
          height={18}
          sizes="18px"
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('width')).toBe('18')
      expect(img?.getAttribute('height')).toBe('18')
      // ニコニコ動画CDNの画像は通常の<img>タグで表示されるため、sizesは適用されない
      expect(img?.getAttribute('data-sizes')).toBeNull()
      // ニコニコ動画CDNの画像は直接表示されるため、data-unoptimizedも設定されない
      expect(img?.getAttribute('data-unoptimized')).toBeNull()
    })
  })

  describe('サイズ設定', () => {
    it('width=18, height=18で正しくレンダリングされること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={18}
          height={18}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('width')).toBe('18')
      expect(img?.getAttribute('height')).toBe('18')
    })

    it('fillプロパティが正しく設定されること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          fill
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('data-fill')).toBe('true')
    })
  })

  describe('sizesプロパティ', () => {
    it('sizesプロパティが適切に設定されること', () => {
      const sizes = '(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw'
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
          sizes={sizes}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('data-sizes')).toBe(sizes)
    })

    it('sizesプロパティが未指定の場合も正常にレンダリングされること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('data-sizes')).toBeNull()
    })
  })

  describe('画像フォーマットのサポート', () => {
    it('ローカル画像でWebP/AVIFフォーマットがサポートされること（最適化有効）', () => {
      // Next.jsの画像最適化が有効な場合、自動的にWebP/AVIFがサポートされる
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      // unoptimizedが設定されていない = 最適化有効 = WebP/AVIFサポート
      expect(img?.getAttribute('data-unoptimized')).toBeNull()
    })

    it('外部画像でもWebP/AVIFフォーマットがサポートされること（最適化有効）', () => {
      const { container } = render(
        <OptimizedImage
          src="https://example.com/test.jpg"
          alt="Test image"
          width={100}
          height={100}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      // unoptimizedが設定されていない = 最適化有効 = WebP/AVIFサポートあり
      expect(img?.getAttribute('data-unoptimized')).toBeNull()
    })
  })

  describe('loading属性', () => {
    it('loading="lazy"が設定されること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
          loading="lazy"
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('loading')).toBe('lazy')
    })

    it('loading="eager"が設定されること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
          loading="eager"
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('loading')).toBe('eager')
    })

    it('loading属性が未指定の場合、デフォルト値が使用されること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      // Next.jsのデフォルトではloadingは設定されない
      expect(img?.getAttribute('loading')).toBeNull()
    })

    it('priorityがtrueの場合、loading属性が無視されること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
          loading="lazy"
          priority
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('data-priority')).toBe('true')
      // priorityがtrueの場合、Next.jsはloading="eager"相当の動作をする
    })
  })

  describe('エラーハンドリング', () => {
    it('画像読み込みエラー時にフォールバック画像が表示されること', async () => {
      const onError = vi.fn()
      const { container } = render(
        <OptimizedImage
          src="/broken-image.jpg"
          alt="Broken image"
          width={100}
          height={100}
          fallbackSrc="/cantwatch.jpg"
          onError={onError}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('src')).toBe('/broken-image.jpg')

      // エラーイベントを発火
      fireEvent.error(img!)

      await waitFor(() => {
        expect(img?.getAttribute('src')).toBe('/cantwatch.jpg')
        expect(img?.getAttribute('alt')).toBe('視聴できません')
        expect(onError).toHaveBeenCalled()
      })
    })

    it('カスタムフォールバック画像が使用されること', async () => {
      const { container } = render(
        <OptimizedImage
          src="/broken-image.jpg"
          alt="Broken image"
          width={100}
          height={100}
          fallbackSrc="/custom-fallback.jpg"
        />
      )

      const img = container.querySelector('img')
      fireEvent.error(img!)

      await waitFor(() => {
        expect(img?.getAttribute('src')).toBe('/custom-fallback.jpg')
      })
    })

    it('フォールバック画像でも最適化設定が維持されること', async () => {
      const { container } = render(
        <OptimizedImage
          src="https://example.com/broken-image.jpg"
          alt="Broken image"
          width={100}
          height={100}
          fallbackSrc="/cantwatch.jpg"
        />
      )

      const img = container.querySelector('img')
      fireEvent.error(img!)

      await waitFor(() => {
        expect(img?.getAttribute('src')).toBe('/cantwatch.jpg')
        // 全ての画像に対してunoptimizedは未設定（最適化有効）
        expect(img?.getAttribute('data-unoptimized')).toBeNull()
      })
    })
  })

  describe('その他のプロパティ', () => {
    it('classNameが正しく適用されること', () => {
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
          className="custom-class"
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.className).toBe('custom-class')
    })

    it('styleが正しく適用されること', () => {
      const style = { borderRadius: '8px', opacity: 0.8 }
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
          style={style}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.style.borderRadius).toBe('8px')
      expect(img?.style.opacity).toBe('0.8')
    })

    it('onClickハンドラーが正しく動作すること', () => {
      const onClick = vi.fn()
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={100}
          height={100}
          onClick={onClick}
        />
      )

      const img = container.querySelector('img')
      fireEvent.click(img!)

      expect(onClick).toHaveBeenCalled()
    })
  })

  describe('統合テスト', () => {
    it('複数のプロパティを組み合わせて正しく動作すること', () => {
      const onClick = vi.fn()
      const { container } = render(
        <OptimizedImage
          src="/test.jpg"
          alt="Test image"
          width={18}
          height={18}
          sizes="18px"
          loading="lazy"
          className="thumbnail"
          style={{ borderRadius: '4px' }}
          onClick={onClick}
        />
      )

      const img = container.querySelector('img')
      expect(img).toBeTruthy()
      expect(img?.getAttribute('src')).toBe('/test.jpg')
      expect(img?.getAttribute('alt')).toBe('Test image')
      expect(img?.getAttribute('width')).toBe('18')
      expect(img?.getAttribute('height')).toBe('18')
      expect(img?.getAttribute('data-sizes')).toBe('18px')
      expect(img?.getAttribute('loading')).toBe('lazy')
      expect(img?.className).toBe('thumbnail')
      expect(img?.style.borderRadius).toBe('4px')
      expect(img?.getAttribute('data-unoptimized')).toBeNull() // ローカル画像なので最適化有効

      fireEvent.click(img!)
      expect(onClick).toHaveBeenCalled()
    })
  })
})