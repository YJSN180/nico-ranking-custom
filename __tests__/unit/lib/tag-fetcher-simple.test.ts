import { describe, it, expect, vi, afterEach } from 'vitest'
import type { RankingItem } from '@/types/ranking'

const originalFetch = global.fetch

async function loadModule() {
  vi.resetModules()
  vi.stubEnv('TAG_FETCH_NICOLOG_CONCURRENCY', '1')
  vi.stubEnv('TAG_FETCH_NICOLOG_MIN_INTERVAL_MS', '0')
  vi.stubEnv('TAG_FETCH_GETTHUMB_CONCURRENCY', '1')
  vi.stubEnv('TAG_FETCH_GETTHUMB_MIN_INTERVAL_MS', '0')
  vi.stubEnv('TAG_FETCH_NICOLOG_TIMEOUT_MS', '1000')
  vi.stubEnv('TAG_FETCH_GETTHUMB_TIMEOUT_MS', '1000')
  const mod = await import('@/lib/tag-fetcher-simple')
  const { kv } = await import('@/lib/simple-kv')
  const store = await import('@/lib/tag-cache-store')
  store.resetTagCacheDelta()
  return { mod, kv, store }
}

afterEach(() => {
  global.fetch = originalFetch
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

type TagCacheStoreModule = typeof import('@/lib/tag-cache-store')

function itemsInDistinctShards(store: TagCacheStoreModule, count: number): { items: RankingItem[]; shardKeys: string[] } {
  const items: RankingItem[] = []
  const shardKeys: string[] = []
  for (let n = 0; items.length < count; n += 1) {
    const id = `sm${700000 + n}`
    const shardKey = store.getShardKeyForVideoId(id)
    if (shardKeys.includes(shardKey)) continue
    shardKeys.push(shardKey)
    items.push({ rank: items.length + 1, id, title: 't', thumbURL: '', views: 1 })
  }
  return { items, shardKeys }
}

function cachedShard(videoId: string, tag: string) {
  return {
    [videoId]: { tags: [{ name: tag, isLocked: false }], fetchedAt: new Date().toISOString(), source: 'nicolog' as const },
  }
}

function track<T>(promise: Promise<T>): { promise: Promise<T>; state: () => 'settled' | 'pending' } {
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  return { promise, state: () => (settled ? 'settled' : 'pending') }
}

function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((args) => args.map(String).join(' '))
}

describe('tag cache loading bounds', () => {
  it('continues with the shards read before the load budget and fetches the rest normally', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    const { mod, store } = await loadModule()
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { items, shardKeys } = itemsInDistinctShards(store, 3)
    vi.spyOn(store, 'readTagCacheShard').mockImplementation(async (shardKey: string) => {
      const index = shardKeys.indexOf(shardKey)
      if (index === 2) return new Promise(() => {})
      return cachedShard(items[index].id, `cached-${index}`)
    })
    const fetchMock = vi.fn(async () => new Response('<td class="tdtag"><li class="tag">Network</li></td>'))
    global.fetch = fetchMock as typeof fetch

    const run = track(mod.enrichRankingItemsWithTagDetails(items, items.length, 0, true))
    await vi.advanceTimersByTimeAsync(179_000)
    expect(run.state()).toBe('pending')
    expect(fetchMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    expect(run.state()).toBe('settled')
    const result = await run.promise
    expect(result.map(item => item.tags)).toEqual([['cached-0'], ['cached-1'], ['Network']])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(logLines(warn).join('\n')).toMatch(/load budget of 180s reached.*2\/3 shards/i)
  })

  it('lets TAG_CACHE_LOAD_BUDGET_MS shorten the load budget', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    vi.stubEnv('TAG_CACHE_LOAD_BUDGET_MS', '5000')
    const { mod, store } = await loadModule()
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { items } = itemsInDistinctShards(store, 1)
    vi.spyOn(store, 'readTagCacheShard').mockImplementation(() => new Promise(() => {}))
    global.fetch = vi.fn(async () => new Response('<td class="tdtag"><li class="tag">Network</li></td>')) as typeof fetch

    const run = track(mod.enrichRankingItemsWithTagDetails(items, items.length, 0, true))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(run.state()).toBe('pending')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(run.state()).toBe('settled')
  })

  it('reads each shard once with bounded concurrency', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    vi.stubEnv('TAG_CACHE_LOAD_CONCURRENCY', '3')
    const { mod, store } = await loadModule()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { items, shardKeys } = itemsInDistinctShards(store, 10)
    let active = 0
    let peak = 0
    const read = vi.spyOn(store, 'readTagCacheShard').mockImplementation(async (shardKey: string) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active -= 1
      const index = shardKeys.indexOf(shardKey)
      return cachedShard(items[index].id, `cached-${index}`)
    })
    global.fetch = vi.fn(async () => {
      throw new Error('network should not be called')
    }) as typeof fetch

    const result = await mod.enrichRankingItemsWithTagDetails(items, items.length, 0, true)

    expect(result.map(item => item.tags?.[0])).toEqual(shardKeys.map((_key, index) => `cached-${index}`))
    expect(read).toHaveBeenCalledTimes(10)
    expect(new Set(read.mock.calls.map(([shardKey]) => shardKey)).size).toBe(10)
    expect(peak).toBe(3)
  })

  it('logs load progress and the slowest outstanding shard while reads are pending', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    const { mod, store } = await loadModule()
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { items, shardKeys } = itemsInDistinctShards(store, 2)
    vi.spyOn(store, 'readTagCacheShard').mockImplementation(async (shardKey: string) => {
      const index = shardKeys.indexOf(shardKey)
      if (index === 1) await new Promise(resolve => setTimeout(resolve, 25_000))
      return cachedShard(items[index].id, `cached-${index}`)
    })
    global.fetch = vi.fn(async () => {
      throw new Error('network should not be called')
    }) as typeof fetch
    const slowShardId = store.getShardIdFromKey(shardKeys[1])

    const pending = mod.enrichRankingItemsWithTagDetails(items, items.length, 0, true)
    await vi.advanceTimersByTimeAsync(10_000)
    const progress = logLines(warn).join('\n')
    expect(progress).toMatch(/\[Tag Cache\] Loading: 1\/2 shards settled/)
    expect(progress).toContain(`shard ${slowShardId} 10s`)
    expect(progress).toContain('10.0s elapsed')

    await vi.advanceTimersByTimeAsync(20_000)
    await pending
    expect(logLines(warn).join('\n')).toMatch(/\[Tag Cache\] Loaded: 2\/2 shards settled \(found 2, missing 0, failed 0\), 2 entries/)
  })

  it('reports progress for each settled shard read to the stall watchdog', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    const { mod, store } = await loadModule()
    const watchdog = await import('@/lib/pipeline/stall-watchdog')
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const progress = vi.spyOn(watchdog, 'reportPipelineProgress')
    const { items, shardKeys } = itemsInDistinctShards(store, 2)
    vi.spyOn(store, 'readTagCacheShard').mockImplementation(async (shardKey: string) => {
      const index = shardKeys.indexOf(shardKey)
      if (index === 1) throw new Error('R2 unavailable')
      return cachedShard(items[index].id, 'cached')
    })
    global.fetch = vi.fn(async () => new Response('<td class="tdtag"><li class="tag">Network</li></td>')) as typeof fetch

    const result = await mod.enrichRankingItemsWithTagDetails(items, items.length, 0, true)

    expect(result.map(item => item.tags)).toEqual([['cached'], ['Network']])
    const labels = progress.mock.calls.map(([label]) => label)
    for (const shardKey of shardKeys) {
      expect(labels).toContain(`tag cache shard ${store.getShardIdFromKey(shardKey)}`)
    }
  })

  it('drops expired entries immediately while loading r2-aggregate shards', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    const { mod, store } = await loadModule()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-10T12:00:00.000Z'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { items } = itemsInDistinctShards(store, 1)
    vi.spyOn(store, 'readTagCacheShard').mockResolvedValue({
      [items[0].id]: {
        tags: [{ name: 'FreshTag', isLocked: false }],
        fetchedAt: '2026-05-09T12:00:00.000Z',
        source: 'nicolog',
      },
      smExpiredOld1: {
        tags: [{ name: 'StaleTag', isLocked: false }],
        fetchedAt: '2026-05-01T00:00:00.000Z',
        source: 'nicolog',
      },
      smExpiredOld2: {
        tags: [],
        fetchedAt: '2026-05-10T01:00:00.000Z',
        source: 'getthumbinfo',
        fail: { source: 'getthumbinfo', at: '2026-05-10T01:00:00.000Z', reason: 'http_500' },
      },
    })
    global.fetch = vi.fn(async () => {
      throw new Error('network should not be called')
    }) as typeof fetch

    const [result] = await mod.enrichRankingItemsWithTagDetails(items, 1, 0, true)

    expect(result.tags).toEqual(['FreshTag'])
    expect(logLines(warn).join('\n')).toMatch(/1 entries \(pruned 2 expired\)/)
  })
})

describe('tag-fetcher-simple (Nicolog -> getthumbinfo)', () => {
  it.each(['r2-aggregate', 'kv'])('keeps a job snapshot only for %s backend', async backend => {
    vi.stubEnv('TAG_CACHE_BACKEND', backend)
    const { mod, store, kv } = await loadModule()
    const read = vi.spyOn(store, 'readTagCacheShard').mockImplementation(async () => ({}))
    vi.spyOn(kv, 'set').mockResolvedValue()
    global.fetch = vi.fn().mockImplementation(async () => new Response('<td class="tdtag"><li class="lock">Fresh</li></td>'))
    const items: RankingItem[] = [{ rank: 1, id: 'sm-snapshot', title: 't', thumbURL: '', views: 1 }]
    await mod.enrichRankingItemsWithTagDetails(items, 1, 0, true)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 6 * 60_000)
    const [again] = await mod.enrichRankingItemsWithTagDetails(items, 1, 0, true)
    expect(again.tags).toEqual(['Fresh'])
    expect(read).toHaveBeenCalledTimes(backend === 'r2-aggregate' ? 1 : 2)
    expect(global.fetch).toHaveBeenCalledTimes(backend === 'r2-aggregate' ? 1 : 2)
    if (backend === 'r2-aggregate') {
      mod.resetTagFetchRunStats()
      await mod.enrichRankingItemsWithTagDetails(items, 1, 0, true)
      expect(read).toHaveBeenCalledTimes(2)
    }
  })
  it('parses Nicolog tags, prefers lock, and ignores genre', async () => {
    const html = `
      <html><body>
        <td class="tdtag">
          <li class="lock">TagA</li>
          <li class="tag">TagB</li>
          <li class="lock">TagB</li>
          <li class="genre">Game</li>
          <li class="tag">Rock &amp; Roll</li>
        </td>
      </body></html>
    `
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.nicolog.jp/watch/')) {
        return new Response(html, { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    global.fetch = fetchMock as any

    const { mod, kv } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    vi.spyOn(kv, 'get').mockResolvedValue({})
    vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm1', title: 't', thumbURL: '', views: 1 }
    ]

    const [result] = await enrichRankingItemsWithTagDetails(items, 1, 0, false)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.tagDetails).toEqual([
      { name: 'TagA', isLocked: true },
      { name: 'TagB', isLocked: true },
      { name: 'Rock & Roll', isLocked: false }
    ])
    expect(result.tags).toEqual(['TagA', 'TagB', 'Rock & Roll'])
  })

  it('falls back to getthumbinfo when Nicolog has no tags', async () => {
    const html = '<html><body><div>No tags</div></body></html>'
    const xml = `<?xml version="1.0"?><nicovideo_thumb_response status="ok">
      <thumb><tags>
        <tag lock="1">Locked</tag>
        <tag>User</tag>
      </tags></thumb>
    </nicovideo_thumb_response>`

    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.nicolog.jp/watch/')) {
        return new Response(html, { status: 200 })
      }
      if (url.startsWith('https://ext.nicovideo.jp/api/getthumbinfo/')) {
        return new Response(xml, { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    global.fetch = fetchMock as any

    const { mod, kv } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    vi.spyOn(kv, 'get').mockResolvedValue({})
    vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm2', title: 't', thumbURL: '', views: 1 }
    ]

    const [result] = await enrichRankingItemsWithTagDetails(items, 1, 0, false)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.tagDetails).toEqual([
      { name: 'Locked', isLocked: true },
      { name: 'User', isLocked: false }
    ])
    expect(result.tags).toEqual(['Locked', 'User'])
  })

  it('keeps existing tags when both sources fail', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.nicolog.jp/watch/')) {
        return new Response('err', { status: 500 })
      }
      if (url.startsWith('https://ext.nicovideo.jp/api/getthumbinfo/')) {
        return new Response('err', { status: 500 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    global.fetch = fetchMock as any

    const { mod, kv } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    vi.spyOn(kv, 'get').mockResolvedValue({})
    vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm3', title: 't', thumbURL: '', views: 1, tags: ['existing'] }
    ]

    const [result] = await enrichRankingItemsWithTagDetails(items, 1, 0, false)

    expect(result.tagDetails).toBeUndefined()
    expect(result.tags).toEqual(['existing'])
  })

  it('uses fresh cache and skips network', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network should not be called')
    })
    global.fetch = fetchMock as any

    const { mod, kv } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    const cached = {
      sm4: {
        tags: [
          { name: 'Cached', isLocked: true }
        ],
        fetchedAt: new Date().toISOString(),
        source: 'nicolog'
      }
    }

    vi.spyOn(kv, 'get').mockResolvedValue(cached)
    const setSpy = vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm4', title: 't', thumbURL: '', views: 1 }
    ]

    const [result] = await enrichRankingItemsWithTagDetails(items, 1, 0, true)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(setSpy).not.toHaveBeenCalled()
    expect(result.tags).toEqual(['Cached'])
  })

  it('records R2 aggregate delta without writing tag cache shards to KV', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    const html = `
      <html><body>
        <td class="tdtag">
          <li class="lock">R2Tag</li>
        </td>
      </body></html>
    `
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.nicolog.jp/watch/')) {
        return new Response(html, { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    global.fetch = fetchMock as any

    const { mod, kv, store } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    vi.spyOn(kv, 'get').mockResolvedValue({})
    const setSpy = vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm-r2-success', title: 't', thumbURL: '', views: 1 }
    ]

    const [result] = await enrichRankingItemsWithTagDetails(items, 1, 0, true)
    const delta = store.getTagCacheDelta()
    const deltaEntries = Object.values(delta).flatMap(shard => Object.values(shard))

    expect(result.tags).toEqual(['R2Tag'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(setSpy).not.toHaveBeenCalled()
    expect(deltaEntries).toEqual([
      expect.objectContaining({
        tags: [{ name: 'R2Tag', isLocked: true }],
        source: 'nicolog'
      })
    ])
  })

  it('falls back to KV reads when R2 aggregate shard is missing', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    const fetchMock = vi.fn(async () => {
      throw new Error('network should not be called')
    })
    global.fetch = fetchMock as any

    const { mod, kv, store } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    const cached = {
      'sm-r2-kv-fallback': {
        tags: [
          { name: 'Fallback', isLocked: false }
        ],
        fetchedAt: new Date().toISOString(),
        source: 'getthumbinfo'
      }
    }

    const getSpy = vi.spyOn(kv, 'get').mockResolvedValue(cached)
    const setSpy = vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm-r2-kv-fallback', title: 't', thumbURL: '', views: 1 }
    ]

    const [result] = await enrichRankingItemsWithTagDetails(items, 1, 0, true)

    expect(result.tags).toEqual(['Fallback'])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getSpy).toHaveBeenCalled()
    expect(setSpy).not.toHaveBeenCalled()
    expect(store.hasTagCacheDelta()).toBe(false)
  })

  it('records failure entries in R2 aggregate delta', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.nicolog.jp/watch/')) {
        return new Response('err', { status: 500 })
      }
      if (url.startsWith('https://ext.nicovideo.jp/api/getthumbinfo/')) {
        return new Response('err', { status: 500 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    global.fetch = fetchMock as any

    const { mod, kv, store } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    vi.spyOn(kv, 'get').mockResolvedValue({})
    const setSpy = vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm-r2-failure', title: 't', thumbURL: '', views: 1 }
    ]

    await enrichRankingItemsWithTagDetails(items, 1, 0, true)
    const delta = store.getTagCacheDelta()
    const deltaEntries = Object.values(delta).flatMap(shard => Object.values(shard))

    expect(setSpy).not.toHaveBeenCalled()
    expect(deltaEntries).toHaveLength(1)
    expect(deltaEntries[0]).toEqual(
      expect.objectContaining({
        tags: [],
        source: 'getthumbinfo',
        fail: expect.objectContaining({ source: 'getthumbinfo' })
      })
    )
  })

  it('falls back to stale cache (LKG) when both sources fail', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.nicolog.jp/watch/')) {
        return new Response('err', { status: 429 })
      }
      if (url.startsWith('https://ext.nicovideo.jp/api/getthumbinfo/')) {
        return new Response('err', { status: 500 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    global.fetch = fetchMock as any

    const { mod, kv } = await loadModule()
    const { enrichRankingItemsWithTagDetails } = mod

    const staleDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
    const cached = {
      sm5: {
        tags: [
          { name: 'LKG', isLocked: false }
        ],
        fetchedAt: staleDate,
        source: 'getthumbinfo'
      }
    }

    vi.spyOn(kv, 'get').mockResolvedValue(cached)
    vi.spyOn(kv, 'set').mockResolvedValue()

    const items: RankingItem[] = [
      { rank: 1, id: 'sm5', title: 't', thumbURL: '', views: 1 }
    ]

    const [result] = await enrichRankingItemsWithTagDetails(items, 1, 0, true)

    expect(result.tags).toEqual(['LKG'])
  })
})

describe('tag names with XML / HTML entities', () => {
  const thumbXml = `<?xml version="1.0" encoding="UTF-8"?>
<nicovideo_thumb_response status="ok">
  <thumb><tags domain="jp">
    <tag lock="1">ゲーム&amp;ウオッチ</tag>
    <tag>&gt;&gt;突然の死&lt;&lt;</tag>
    <tag>chage&amp;amp;aska</tag>
    <tag>L&apos;Arc&#x301C;en&#12316;Ciel</tag>
    <tag>&#0;</tag>
  </tags></thumb>
</nicovideo_thumb_response>`

  const decodedThumbTags = [
    { name: 'ゲーム&ウオッチ', isLocked: true },
    { name: '>>突然の死<<', isLocked: false },
    { name: 'chage&amp;aska', isLocked: false },
    { name: "L'Arc〜en〜Ciel", isLocked: false },
    { name: '&#0;', isLocked: false },
  ]

  function mockSources(nicologHtml: string | null): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.nicolog.jp/watch/')) {
        return nicologHtml === null
          ? new Response('err', { status: 500 })
          : new Response(nicologHtml)
      }
      if (url.startsWith('https://ext.nicovideo.jp/api/getthumbinfo/'))
        return new Response(thumbXml)
      throw new Error(`Unexpected URL: ${url}`)
    })
    global.fetch = fetchMock as typeof fetch
    return fetchMock
  }

  it('decodes getthumbinfo tag names exactly once and marks the cache entry as decoded', async () => {
    vi.stubEnv('TAG_CACHE_BACKEND', 'r2-aggregate')
    mockSources(null)
    const { mod, kv, store } = await loadModule()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(kv, 'get').mockResolvedValue({})
    vi.spyOn(store, 'readTagCacheShard').mockResolvedValue({})

    const items: RankingItem[] = [
      { rank: 1, id: 'sm-entities', title: 't', thumbURL: '', views: 1 },
    ]
    const [result] = await mod.enrichRankingItemsWithTagDetails(
      items,
      1,
      0,
      true,
    )

    expect(result.tagDetails).toEqual(decodedThumbTags)
    expect(result.tags).toEqual(decodedThumbTags.map((tag) => tag.name))
    const entries = Object.values(store.getTagCacheDelta()).flatMap((shard) =>
      Object.values(shard),
    )
    expect(entries).toEqual([
      expect.objectContaining({
        tags: decodedThumbTags,
        source: 'getthumbinfo',
        namesDecoded: true,
      }),
    ])
  })

  it('decodes names in the exported getthumbinfo helpers', async () => {
    mockSources(null)
    const { mod } = await loadModule()

    expect(await mod.fetchAllTagsFromGetThumbInfo('sm1')).toEqual(
      decodedThumbTags,
    )
    expect(await mod.fetchFixedTagsFromGetThumbInfo('sm1')).toEqual([
      'ゲーム&ウオッチ',
    ])
  })

  it('decodes Nicolog tag names exactly once', async () => {
    mockSources(`<td class="tdtag"><ul>
      <li class="lock">ゲーム&amp;ウオッチ</li>
      <li class="tag">chage&amp;amp;aska</li>
      <li class="tag">x&amp;lt;y</li>
      <li class="tag">It&#39;s</li>
    </ul></td>`)
    const { mod } = await loadModule()

    const [result] = await mod.enrichRankingItemsWithTagDetails(
      [{ rank: 1, id: 'sm-nicolog', title: 't', thumbURL: '', views: 1 }],
      1,
      0,
      false,
    )

    expect(result.tags).toEqual([
      'ゲーム&ウオッチ',
      'chage&amp;aska',
      'x&lt;y',
      "It's",
    ])
  })

  it('decodes cached getthumbinfo names saved before the fix, but not decoded or Nicolog entries', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('network should not be called')
    }) as typeof fetch
    const { mod, kv } = await loadModule()
    const fetchedAt = new Date().toISOString()
    vi.spyOn(kv, 'get').mockResolvedValue({
      'sm-legacy': {
        tags: [
          { name: 'ゲーム&amp;ウオッチ', isLocked: true },
          { name: 'chage&amp;amp;aska', isLocked: false },
        ],
        fetchedAt,
        source: 'getthumbinfo',
      },
      'sm-decoded': {
        tags: [{ name: 'chage&amp;aska', isLocked: false }],
        fetchedAt,
        source: 'getthumbinfo',
        namesDecoded: true,
      },
      'sm-nicolog': {
        tags: [{ name: 'chage&amp;aska', isLocked: false }],
        fetchedAt,
        source: 'nicolog',
      },
    })
    const setSpy = vi.spyOn(kv, 'set').mockResolvedValue()
    const items: RankingItem[] = ['sm-legacy', 'sm-decoded', 'sm-nicolog'].map(
      (id, i) => ({
        rank: i + 1,
        id,
        title: 't',
        thumbURL: '',
        views: 1,
      }),
    )

    const results = await mod.enrichRankingItemsWithTagDetails(
      items,
      items.length,
      0,
      true,
    )

    expect(results.map((item) => item.tags)).toEqual([
      ['ゲーム&ウオッチ', 'chage&amp;aska'],
      ['chage&amp;aska'],
      ['chage&amp;aska'],
    ])
    expect(results[0].tagDetails).toEqual([
      { name: 'ゲーム&ウオッチ', isLocked: true },
      { name: 'chage&amp;aska', isLocked: false },
    ])
    expect(setSpy).not.toHaveBeenCalled()
  })

  it('decodes stale cached getthumbinfo names used as last-known-good tags', async () => {
    global.fetch = vi.fn(
      async () => new Response('err', { status: 500 }),
    ) as typeof fetch
    const { mod, kv } = await loadModule()
    const staleDate = new Date(
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString()
    vi.spyOn(kv, 'get').mockResolvedValue({
      'sm-lkg': {
        tags: [{ name: 'DAM&amp;JOY配信中', isLocked: false }],
        fetchedAt: staleDate,
        source: 'getthumbinfo',
      },
    })
    vi.spyOn(kv, 'set').mockResolvedValue()

    const [result] = await mod.enrichRankingItemsWithTagDetails(
      [{ rank: 1, id: 'sm-lkg', title: 't', thumbURL: '', views: 1 }],
      1,
      0,
      true,
    )

    expect(result.tags).toEqual(['DAM&JOY配信中'])
    expect(result.tagDetails).toEqual([
      { name: 'DAM&JOY配信中', isLocked: false },
    ])
  })
})
