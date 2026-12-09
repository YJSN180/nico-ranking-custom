// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import { gunzipSync } from 'node:zlib'
import {
  aggregateArtifacts,
  assertCounts,
  createGroupArtifact,
  RANKING_GROUPS,
  type GroupArtifact,
} from '../../lib/pipeline/publication-contract'
import {
  publishRanking,
  type PublicationStore,
} from '../../lib/pipeline/publish-ranking'
import { retry, HttpFailure, mapLimit } from '../../lib/pipeline/retry'
import {
  CURRENT_KEY,
  currentGeneration,
  rankingKey,
  pipelineHealth,
} from '../../workers/utils/ranking-generation.js'
import { acquireLease } from '../../workers/utils/r2-lease.js'
import { decodeRankingData } from '../../workers/utils/html-decode'
import {
  dispatchRanking,
  scheduledSlot,
} from '../../workers/ranking-scheduler/scheduler.js'
import { runScheduledWatchdog } from '../../workers/ranking-scheduler/index.js'
import {
  rollbackGeneration,
  cleanupCandidates,
} from '../../lib/pipeline/generation-maintenance'
import { validateNGLists } from '../../lib/pipeline/ng-contract'

function artifacts(): GroupArtifact[] {
  return RANKING_GROUPS.map((genres, index) => ({
    version: 1,
    runId: '100',
    attempt: '1',
    slot: scheduledSlot(Date.now()),
    groupId: index + 1,
    collectedAt: new Date(Date.now() - 60_000).toISOString(),
    completedAt: new Date().toISOString(),
    results: genres.map((genre) => ({
      genre,
      data: Object.fromEntries(
        ['24h', 'hour'].map((period) => [
          period,
          {
            items: [{ id: 'sm1', tags: ['tag'] }],
            popularTags: ['tag'],
            tags: { tag: [{ id: 'sm1' }] },
          },
        ]),
      ),
    })),
  }))
}

function memoryStore() {
  const entries = new Map<string, { data: any; etag: string }>()
  let version = 0
  const store: PublicationStore = {
    read: vi.fn(async (key) => entries.get(key) || null),
    write: vi.fn(async (key, bytes, options) => {
      const old = entries.get(key)
      if (
        (options.ifNoneMatch && old) ||
        (options.ifMatch && old?.etag !== options.ifMatch)
      )
        throw new Error('CAS conflict')
      const raw = options.gzip ? gunzipSync(bytes) : bytes
      entries.set(key, {
        data: JSON.parse(Buffer.from(raw).toString()),
        etag: String(++version),
      })
    }),
  }
  return { store, entries }
}

function bucket() {
  const entries = new Map<string, { body: string; etag: string }>()
  let version = 0
  return {
    entries,
    get: vi.fn(async (key: string) => {
      const value = entries.get(key)
      return value
        ? { etag: value.etag, json: async () => JSON.parse(value.body) }
        : null
    }),
    put: vi.fn(async (key: string, body: string, options?: any) => {
      const existing = entries.get(key)
      if (
        (options?.onlyIf?.etagDoesNotMatch === '*' && existing) ||
        (options?.onlyIf?.etagMatches &&
          existing?.etag !== options.onlyIf.etagMatches)
      )
        return null
      const value = { body, etag: String(++version) }
      entries.set(key, value)
      return value
    }),
  }
}

afterEach(() => vi.restoreAllMocks())

describe('complete publication contract', () => {
  it('rejects unavailable or malformed NG policy instead of publishing unfiltered data', () => {
    expect(() => validateNGLists({}, [])).toThrow()
    expect(() =>
      validateNGLists(
        {
          videoIds: [],
          authorIds: [],
          videoTitles: { exact: [], partial: false },
          authorNames: [],
        },
        [],
      ),
    ).toThrow()
    expect(() =>
      validateNGLists(
        { videoIds: [], authorIds: [], videoTitles: [], authorNames: [] },
        [],
      ),
    ).not.toThrow()
  })
  it('aggregates all 8 groups and 46 genre/period pairs', () => {
    const result = aggregateArtifacts(artifacts(), '100')
    expect(Object.keys(result.publication.counts)).toHaveLength(46)
    expect(result.metadata.totalItems).toBe(46)
  })
  it.each([
    'missing',
    'duplicate',
    'foreign',
    'stale',
    'failed',
    'missing-tag',
    'wrong-genre',
    'invalid-date',
  ])('rejects %s before remote writes', (kind) => {
    const input = artifacts()
    if (kind === 'missing') input.pop()
    if (kind === 'duplicate') input[7] = input[0]
    if (kind === 'foreign') input[0].runId = '99'
    if (kind === 'stale')
      input[0].collectedAt = new Date(Date.now() - 121 * 60_000).toISOString()
    if (kind === 'failed') input[0].results[0].hadErrors = true
    if (kind === 'missing-tag') input[0].results[0].data.hour.tags = {}
    if (kind === 'wrong-genre') input[0].results[0].genre = 'anime'
    if (kind === 'invalid-date') input[0].completedAt = 'bad'
    expect(() => aggregateArtifacts(input, '100')).toThrow()
  })
  it('permits explicitly collected empty genres, but not an empty publication', () => {
    const input = artifacts()
    input[0].results[0].data.hour.items = []
    expect(() => aggregateArtifacts(input, '100')).not.toThrow()
    for (const artifact of input)
      for (const r of artifact.results)
        for (const p of ['hour', '24h']) r.data[p].items = []
    expect(() => aggregateArtifacts(input, '100')).toThrow('empty')
  })
  it('rejects drift at the affected genre rather than only total count', () => {
    expect(() =>
      assertCounts({ 'all/hour': 49 }, { 'all/hour': 100 }),
    ).toThrow()
    expect(() =>
      assertCounts({ 'all/hour': 50 }, { 'all/hour': 100 }),
    ).not.toThrow()
  })
})

describe('generation publication', () => {
  it.each([false, true])(
    'omits unavailable tags without publishing empty replacements (generations=%s)',
    async (generations) => {
      const { store, entries } = memoryStore()
      const previous = aggregateArtifacts(artifacts(), '100')
      const oldManifest = await publishRanking(store, previous, generations)
      const oldTagKey = generations
        ? rankingKey(oldManifest, 'rankings/all/hour/tags/tag.json')
        : 'rankings/all/hour/tags/tag.json'
      const oldTag = structuredClone(entries.get(oldTagKey))
      const input = artifacts()
      input[0].results[0].data.hour.popularTags = []
      input[0].results[0].data.hour.tags = {}
      const next = aggregateArtifacts(input, '100')
      next.publication.generation = '101-1'
      next.publication.collectedAt = new Date().toISOString()
      next.metadata.updatedAt = next.publication.collectedAt
      const manifest = await publishRanking(store, next, generations)
      const key = (canonical: string) =>
        generations ? rankingKey(manifest, canonical) : canonical
      expect(
        entries.get(key('rankings/all/hour/all.json'))?.data.popularTags,
      ).toEqual([])
      expect(
        entries.get(key('rankings/metadata.json'))?.data.tagsByGenrePeriod[
          'all/hour'
        ].tags,
      ).toEqual([])
      expect(
        entries.get(key('rankings/all/24h/tags/tag.json'))?.data.items,
      ).toHaveLength(1)
      expect(entries.get(oldTagKey)).toEqual(oldTag)
      if (generations) {
        expect(entries.has(key('rankings/all/hour/tags/tag.json'))).toBe(false)
        expect(entries.get(CURRENT_KEY)?.data.generation).toBe('101-1')
      }
    },
  )

  it('allows dots inside tag names but rejects traversal segments', () => {
    const manifest = {
      version: 1,
      generation: '1-1',
      collectedAt: new Date().toISOString(),
      publishedAt: new Date().toISOString(),
      counts: { 'all/hour': 1 },
    }
    expect(rankingKey(manifest, 'rankings/all/hour/tags/a..b.json')).toContain(
      'a..b.json',
    )
    expect(() => rankingKey(manifest, 'rankings/../current.json')).toThrow(
      'Invalid ranking key',
    )
  })
  it('rejects a concurrent pointer change without overwriting the winner', async () => {
    const { store, entries } = memoryStore()
    const write = store.write
    store.write = async (key, ...args) => {
      if (key === CURRENT_KEY)
        entries.set(key, { data: { generation: 'winner' }, etag: 'winner' })
      return write(key, ...args)
    }
    await expect(
      publishRanking(store, aggregateArtifacts(artifacts(), '100')),
    ).rejects.toThrow('CAS')
    expect(entries.get(CURRENT_KEY)?.data.generation).toBe('winner')
  })

  it('previews rollback and validates retained objects before changing the pointer', async () => {
    const { store, entries } = memoryStore()
    const data = aggregateArtifacts(artifacts(), '100')
    await publishRanking(store, data)
    const next = structuredClone(data)
    next.publication.generation = '101-1'
    next.publication.collectedAt = new Date().toISOString()
    next.metadata.updatedAt = next.publication.collectedAt
    await publishRanking(store, next)
    expect((await rollbackGeneration(store, '100-1')).applied).toBe(false)
    expect(entries.get(CURRENT_KEY)?.data.generation).toBe('101-1')
    await rollbackGeneration(store, '100-1', true)
    expect(entries.get(CURRENT_KEY)?.data.generation).toBe('100-1')
    entries.delete('rankings/generations/101-1/all/hour/all.json')
    await expect(rollbackGeneration(store, '101-1', true)).rejects.toThrow(
      'incomplete',
    )
    expect(entries.get(CURRENT_KEY)?.data.generation).toBe('100-1')
  })

  it('protects current, previous, recently touched and unknown generations during cleanup', () => {
    const now = Date.now(),
      old = now - 8 * 86400_000
    const object = (id: string, modified = old) => ({
      key: `rankings/generations/${id}/all/hour/all.json`,
      modified,
    })
    expect(
      cleanupCandidates(
        [
          object('1-1'),
          object('2-1'),
          object('3-1'),
          object('4-1', now),
          object('5-1', NaN),
          { key: 'rankings/metadata.json', modified: old },
        ],
        { generation: '1-1', previousGeneration: '2-1' },
        now,
      ),
    ).toEqual([object('3-1').key])
  })
  it('writes gzip objects, verifies them, then commits one pointer; retry is idempotent', async () => {
    const { store, entries } = memoryStore()
    const data = aggregateArtifacts(artifacts(), '100')
    const manifest = await publishRanking(store, data)
    expect(entries.get(CURRENT_KEY)?.data).toEqual(manifest)
    expect(vi.mocked(store.write).mock.calls.at(-1)?.[0]).toBe(CURRENT_KEY)
    expect(entries.has('rankings/all/hour/all.json')).toBe(false)
    const calls = vi.mocked(store.write).mock.calls.length
    await publishRanking(store, data)
    expect(vi.mocked(store.write).mock.calls).toHaveLength(calls)
  })
  it('leaves the public pointer intact after a failed upload and resumes only missing objects', async () => {
    const { store, entries } = memoryStore()
    const data = aggregateArtifacts(artifacts(), '100')
    const write = store.write
    let fail = true
    store.write = vi.fn(
      async (...args: Parameters<PublicationStore['write']>) => {
        const [key] = args
        if (fail && key.endsWith('game/hour/all.json')) throw new Error('500')
        return write(...args)
      },
    )
    await expect(publishRanking(store, data)).rejects.toThrow('500')
    expect(entries.has(CURRENT_KEY)).toBe(false)
    const saved = entries.size
    fail = false
    vi.mocked(store.write).mockClear()
    await publishRanking(store, data)
    expect(vi.mocked(store.write).mock.calls.length).toBe(entries.size - saved)
  })
  it('rejects corrupted read-back before committing', async () => {
    const { store } = memoryStore()
    const read = store.read
    store.read = async (key) => {
      const result = await read(key)
      return result && key.endsWith('all/hour/all.json')
        ? { ...result, data: {} }
        : result
    }
    await expect(
      publishRanking(store, aggregateArtifacts(artifacts(), '100')),
    ).rejects.toThrow('Read-back')
    expect(await read(CURRENT_KEY)).toBe(null)
  })
  it('rejects a stale run and disabling generations after cutover', async () => {
    const { store } = memoryStore()
    const data = aggregateArtifacts(artifacts(), '100')
    await publishRanking(store, data)
    const older = structuredClone(data)
    older.publication.generation = '99-1'
    await expect(publishRanking(store, older)).rejects.toThrow('stale')
    await expect(publishRanking(store, data, false)).rejects.toThrow('Legacy')
  })
  it('does not treat corrupt manifests as legacy', async () => {
    const b = bucket()
    await b.put(CURRENT_KEY, '{}')
    await expect(currentGeneration(b)).rejects.toThrow('Invalid')
    expect(rankingKey(null, 'rankings/all/hour/all.json')).toBe(
      'rankings/all/hour/all.json',
    )
  })
})

describe('names decoded at the source', () => {
  // all/24h だけ名前を差し替えた成果物。tag はその人気タグ（タグ別ランキングのキーにもなる）
  function withNames(
    input: GroupArtifact[],
    item: Record<string, unknown>,
    tag: string,
  ): GroupArtifact[] {
    input[0].results[0].data['24h'] = {
      items: [item],
      popularTags: [tag],
      tags: { [tag]: [item] },
    }
    return input
  }
  const marked = (): GroupArtifact[] =>
    artifacts().map((artifact) => ({ ...artifact, namesDecoded: true }))

  // Worker と同じ読み方：いまの世代のオブジェクトを読み、decodeRankingData を通す
  async function serve(store: PublicationStore, key: string) {
    const manifest = (await store.read(CURRENT_KEY))?.data ?? null
    const object = await store.read(rankingKey(manifest, key))
    return decodeRankingData(object?.data) as {
      items: Array<{ title: string; tags: string[] }>
      popularTags: string[]
      metadata: { namesDecoded?: boolean; tag?: string }
    }
  }

  it('marks every collected group artifact', () => {
    const artifact = createGroupArtifact({
      runId: '100',
      attempt: '1',
      slot: scheduledSlot(Date.now()),
      groupId: 1,
      collectedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      results: [],
    })
    expect(artifact.version).toBe(1)
    expect(artifact.namesDecoded).toBe(true)
  })

  it('aggregates the marker only when every group carries it', () => {
    expect(aggregateArtifacts(marked(), '100').metadata.namesDecoded).toBe(
      true,
    )
    const mixed = marked()
    delete mixed[3].namesDecoded
    expect(aggregateArtifacts(mixed, '100').metadata).not.toHaveProperty(
      'namesDecoded',
    )
    expect(aggregateArtifacts(artifacts(), '100').metadata).not.toHaveProperty(
      'namesDecoded',
    )
  })

  it.each([false, true])(
    'publishes the marker in every ranking object, never in unmarked ones (generations=%s)',
    async (generations) => {
      for (const [input, expected] of [
        [marked(), true],
        [artifacts(), undefined],
      ] as const) {
        const { store, entries } = memoryStore()
        await publishRanking(store, aggregateArtifacts(input, '100'), generations)
        const objects = [...entries]
          .filter(([key]) => /\/(all|tags\/[^/]+)\.json$/.test(key))
          .map(([, value]) => value.data)
        expect(objects).toHaveLength(46 * 2)
        for (const object of objects)
          expect(object.metadata.namesDecoded).toBe(expected)
      }
    },
  )

  it('serves a marked generation intact and an unmarked one decoded once, including after a rollback', async () => {
    const { store } = memoryStore()
    // 修正前の世代：タイトルは &#039; が残り、getthumbinfo のタグ名は XML のまま
    const legacy = aggregateArtifacts(
      withNames(
        artifacts(),
        { id: 'sm1', title: 'Let&#039;s &amp;lt;', tags: ['chage&amp;amp;aska'] },
        'L&#039;Arc',
      ),
      '100',
    )
    await publishRanking(store, legacy)
    // 修正後の世代：名前は取得元で 1 回戻してある（実在のタグ chage&amp;aska・タイトル中の文字 &lt;）
    const current = aggregateArtifacts(
      withNames(
        marked(),
        { id: 'sm1', title: "Let's &lt;", tags: ['chage&amp;aska'] },
        'chage&amp;aska',
      ),
      '100',
    )
    current.publication.generation = '101-1'
    current.publication.collectedAt = new Date().toISOString()
    current.metadata.updatedAt = current.publication.collectedAt
    await publishRanking(store, current)

    const fresh = await serve(store, 'rankings/all/24h/all.json')
    expect(fresh.items[0]).toMatchObject({
      title: "Let's &lt;",
      tags: ['chage&amp;aska'],
    })
    expect(fresh.popularTags).toEqual(['chage&amp;aska'])
    // 表示した人気タグの名前のまま、タグ別ランキングのキーに届く
    const tagged = await serve(
      store,
      `rankings/all/24h/tags/${encodeURIComponent(fresh.popularTags[0])}.json`,
    )
    expect(tagged.metadata).toMatchObject({
      tag: 'chage&amp;aska',
      namesDecoded: true,
    })
    expect(tagged.items[0].tags).toEqual(['chage&amp;aska'])

    await rollbackGeneration(store, '100-1', true)
    const rolledBack = await serve(store, 'rankings/all/24h/all.json')
    expect(rolledBack.metadata.namesDecoded).toBeUndefined()
    expect(rolledBack.items[0]).toMatchObject({
      title: "Let's &lt;",
      tags: ['chage&amp;aska'],
    })
    expect(rolledBack.popularTags).toEqual(["L'Arc"])
  })
})

describe('bounded retries', () => {
  it('retries transient 500/504/429 and stops on authentication failure', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new HttpFailure(500))
      .mockRejectedValueOnce(new HttpFailure(504))
      .mockRejectedValueOnce(new HttpFailure(429))
      .mockResolvedValue(7)
    const sleep = vi.fn(async () => {})
    expect(await retry(fn, { sleep })).toBe(7)
    expect(sleep).toHaveBeenCalledTimes(3)
    const denied = vi.fn().mockRejectedValue(new HttpFailure(403))
    await expect(retry(denied, { sleep })).rejects.toThrow('403')
    expect(denied).toHaveBeenCalledTimes(1)
  })
  it('does not exceed retry budget or concurrency', async () => {
    const fn = vi.fn().mockRejectedValue(new HttpFailure(429, 600_000))
    await expect(retry(fn, { sleep: async () => {} })).rejects.toThrow()
    expect(fn).toHaveBeenCalledTimes(1)
    let active = 0,
      max = 0
    await mapLimit(Array.from({ length: 20 }), 3, async () => {
      max = Math.max(max, ++active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active--
    })
    expect(max).toBe(3)
  })
})

describe('scheduler and independent freshness', () => {
  it('computes the latest hourly slot across midnight', () => {
    expect(scheduledSlot(Date.parse('2026-09-20T00:10:00Z'))).toBe(
      '2026-09-19T23:20:00.000Z',
    )
  })
  it('leases exclude competing operations and cannot release another owner', async () => {
    const b = bucket()
    const lease = await acquireLease(b, 'lock', 120_000)
    expect(await acquireLease(b, 'lock', 120_000)).toBe(null)
    await b.put(
      'lock',
      JSON.stringify({ owner: 'other', expiresAt: Date.now() + 120_000 }),
    )
    await expect(lease!.assertOwned()).rejects.toThrow()
    await lease!.release()
    expect((await (await b.get('lock'))!.json()).owner).toBe('other')
  })
  it('does not redispatch after a lost HTTP response', async () => {
    const b = bucket()
    const github = vi.fn(async (_path: string, method?: string) => {
      if (method === 'POST') throw new Error('response lost')
      return { workflow_runs: [] }
    })
    const env = { R2_BUCKET: b, DISPATCH_ENABLED: 'true' }
    await expect(dispatchRanking(env, github)).rejects.toThrow('response lost')
    expect((await dispatchRanking(env, github)).state).toBe('awaiting-run')
    expect(github.mock.calls.filter((c) => c[1] === 'POST')).toHaveLength(1)
  })
  it('tracks the dispatched run immediately even when history never lists it', async () => {
    const b = bucket(),
      now = Date.now()
    const github = vi.fn(async (path: string, method?: string) => {
      if (method === 'POST') return { workflow_run_id: 22 }
      if (path === 'actions/runs/22')
        return {
          id: 22,
          status: 'in_progress',
          created_at: new Date(now).toISOString(),
        }
      return { workflow_runs: [] }
    })
    const env = { R2_BUCKET: b, DISPATCH_ENABLED: 'true' }
    expect(await dispatchRanking(env, github, now)).toMatchObject({
      state: 'dispatched',
      runId: 22,
    })
    expect(
      (await (await b.get('pipeline/dispatch-state.json'))!.json()).runId,
    ).toBe(22)
    expect(await dispatchRanking(env, github, now + 16 * 60_000)).toMatchObject(
      { state: 'running', runId: 22 },
    )
    expect(github.mock.calls.filter((c) => c[1] === 'POST')).toHaveLength(1)
  })
  it('retains the resend delay when dispatch returns no usable run ID', async () => {
    const b = bucket()
    const github = vi.fn(async (_path: string, method?: string) =>
      method === 'POST' ? null : { workflow_runs: [] },
    )
    const env = { R2_BUCKET: b, DISPATCH_ENABLED: 'true' }
    await expect(dispatchRanking(env, github)).rejects.toThrow(
      'Missing GitHub dispatch run ID',
    )
    expect((await dispatchRanking(env, github)).state).toBe('awaiting-run')
    expect(github.mock.calls.filter((c) => c[1] === 'POST')).toHaveLength(1)
  })
  it('does not cancel or accumulate work while a collection is running', async () => {
    const github = vi.fn(async () => ({
      workflow_runs: [
        { id: 1, status: 'in_progress', created_at: new Date().toISOString() },
      ],
    }))
    expect(
      (
        await dispatchRanking(
          { R2_BUCKET: bucket(), DISPATCH_ENABLED: 'true' },
          github,
        )
      ).state,
    ).toBe('running')
    expect(github).toHaveBeenCalledTimes(1)
  })
  it('does not start in shadow mode', async () => {
    expect(
      (await dispatchRanking({ DISPATCH_ENABLED: 'false' }, null)).state,
    ).toBe('shadow')
  })
  it('follows an observed run when history later omits it beyond the resend delay', async () => {
    const now = Date.now(),
      b = bucket()
    const run = {
      id: 17,
      status: 'in_progress',
      created_at: new Date(now).toISOString(),
    }
    let omitHistory = false
    const github = vi.fn(async (path: string) =>
      path === 'actions/runs/17'
        ? run
        : { workflow_runs: omitHistory ? [] : [run] },
    )
    const env = { R2_BUCKET: b, DISPATCH_ENABLED: 'true' }
    await dispatchRanking(env, github, now)
    omitHistory = true
    expect(await dispatchRanking(env, github, now + 16 * 60_000)).toMatchObject(
      { state: 'running', runId: 17 },
    )
    expect(github.mock.calls.at(-1)?.[0]).toBe('actions/runs/17')
    expect(github).toHaveBeenCalledTimes(2)
  })
  it('keeps tracking a running collection across an hourly slot boundary', async () => {
    const now = Date.now(),
      b = bucket()
    await b.put(
      'pipeline/dispatch-state.json',
      JSON.stringify({ slot: scheduledSlot(now - 60 * 60_000), runId: 18 }),
    )
    const github = vi.fn(async () => ({
      id: 18,
      status: 'in_progress',
      created_at: new Date(now - 30 * 60_000).toISOString(),
    }))
    expect(
      await dispatchRanking(
        { R2_BUCKET: b, DISPATCH_ENABLED: 'true' },
        github,
        now,
      ),
    ).toMatchObject({ state: 'running', runId: 18 })
    expect(github).toHaveBeenCalledTimes(1)
  })
  it('does not dispatch if the observed run cannot be checked', async () => {
    const b = bucket()
    await b.put('pipeline/dispatch-state.json', JSON.stringify({ runId: 19 }))
    const github = vi.fn(async () => {
      throw new Error('GitHub unavailable')
    })
    await expect(
      dispatchRanking({ R2_BUCKET: b, DISPATCH_ENABLED: 'true' }, github),
    ).rejects.toThrow('GitHub unavailable')
    expect(github).toHaveBeenCalledExactlyOnceWith('actions/runs/19')
  })
  it('uses the exact run result instead of stale in-progress history', async () => {
    const now = Date.now(),
      slot = scheduledSlot(now),
      b = bucket()
    const completed = {
      id: 20,
      status: 'completed',
      conclusion: 'success',
      display_title: `Ranking ${slot}`,
    }
    await b.put(
      'pipeline/dispatch-state.json',
      JSON.stringify({ slot, runId: 20 }),
    )
    const github = vi.fn(async (path: string) =>
      path === 'actions/runs/20'
        ? completed
        : { workflow_runs: [{ ...completed, status: 'in_progress' }] },
    )
    expect(
      await dispatchRanking(
        { R2_BUCKET: b, DISPATCH_ENABLED: 'true' },
        github,
        now,
      ),
    ).toMatchObject({ state: 'complete' })
    expect(github).toHaveBeenCalledTimes(2)
  })
  it('retries the observed failed run even when the history listing omits it', async () => {
    const now = Date.now(),
      slot = scheduledSlot(now),
      b = bucket()
    await b.put(
      'pipeline/dispatch-state.json',
      JSON.stringify({
        slot,
        attempts: 1,
        sentAt: now - 20 * 60_000,
        runId: 21,
      }),
    )
    const github = vi.fn(async (path: string, method?: string) =>
      method === 'POST'
        ? null
        : path === 'actions/runs/21'
          ? {
              id: 21,
              status: 'completed',
              conclusion: 'failure',
              display_title: `Ranking ${slot}`,
              created_at: new Date(now - 20 * 60_000).toISOString(),
            }
          : { workflow_runs: [] },
    )
    expect(
      await dispatchRanking(
        { R2_BUCKET: b, DISPATCH_ENABLED: 'true' },
        github,
        now,
      ),
    ).toMatchObject({ state: 'retrying', runId: 21 })
    expect(github).toHaveBeenCalledWith(
      'actions/runs/21/rerun-failed-jobs',
      'POST',
    )
    expect(
      (await (await b.get('pipeline/dispatch-state.json'))!.json()).runId,
    ).toBe(21)
  })
  it('caps dispatch attempts and retries failed jobs rather than recollecting successful groups', async () => {
    const b = bucket(),
      now = Date.now(),
      slot = scheduledSlot(now)
    const github = vi.fn(async (_path: string, method?: string) =>
      method === 'POST'
        ? null
        : {
            workflow_runs: [
              {
                id: 7,
                status: 'completed',
                conclusion: 'failure',
                display_title: `Ranking ${slot}`,
                created_at: new Date(now).toISOString(),
              },
            ],
          },
    )
    const env = { R2_BUCKET: b, DISPATCH_ENABLED: 'true' }
    expect((await dispatchRanking(env, github, now)).state).toBe('retrying')
    expect(github).toHaveBeenCalledWith(
      'actions/runs/7/rerun-failed-jobs',
      'POST',
    )
    await b.put(
      'pipeline/dispatch-state.json',
      JSON.stringify({ slot, attempts: 2, sentAt: now - 16 * 60_000 }),
    )
    await expect(dispatchRanking(env, github, now)).rejects.toThrow('exhausted')
  })
  it('detects stale rankings despite fresh stats, and identifies wrong generation', () => {
    const now = Date.now()
    const manifest = {
      generation: '1-1',
      publishedAt: new Date(now - 130 * 60_000).toISOString(),
    }
    const stats = {
      metadata: { updatedAt: new Date(now).toISOString(), totalVideos: 100 },
    }
    expect(
      pipelineHealth(manifest, stats, { generation: '2-1' }, now).problems,
    ).toEqual(['ranking-critical', 'stats-generation-mismatch'])
  })

  it('attaches safe diagnostic context to stalled run errors without cancelling the run', async () => {
    const now = Date.parse('2026-12-08T19:40:00.000Z')
    const b = bucket()
    await b.put(
      'pipeline/dispatch-state.json',
      JSON.stringify({ slot: '2026-12-02T17:20:00.000Z', runId: 46932937759 }),
    )
    const github = vi.fn(async () => ({
      id: 46932937759,
      status: 'queued',
      created_at: '2026-12-02T17:20:51.000Z',
    }))

    let caught: any
    try {
      await dispatchRanking({ R2_BUCKET: b, DISPATCH_ENABLED: 'true' }, github, now)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.message).toBe('Ranking run stalled: 46932937759')
    expect(caught.dispatchDetails).toEqual({
      errorKind: 'run-stalled',
      slot: '2026-12-08T19:20:00.000Z',
      runId: 46932937759,
      runStatus: 'queued',
      ageMinutes: 8779,
    })
    expect(github).toHaveBeenCalledExactlyOnceWith('actions/runs/46932937759')
  })

  it('explicitly captures dispatch exceptions with safe tags and rethrows for the cron monitor', async () => {
    const b = bucket()
    const stalledError = Object.assign(new Error('Ranking run stalled: 46932937759'), {
      dispatchDetails: {
        errorKind: 'run-stalled',
        slot: '2026-12-08T19:20:00.000Z',
        runId: 46932937759,
        runStatus: 'queued',
        ageMinutes: 180,
      },
    })
    const captureException = vi.fn()
    const captureMessage = vi.fn()

    await expect(
      runScheduledWatchdog(
        { R2_BUCKET: b, DISPATCH_ENABLED: 'true' },
        {
          inspectPipeline: async () => ({
            changed: false,
            state: { signature: '' },
            previousSignature: '',
          }),
          githubClient: async () => vi.fn(),
          dispatchRanking: async () => {
            throw stalledError
          },
          captureException,
          captureMessage,
        },
      ),
    ).rejects.toBe(stalledError)

    expect(captureException).toHaveBeenCalledExactlyOnceWith(stalledError, {
      tags: {
        runtime: 'cloudflare-worker',
        surface: 'ranking-scheduler',
        worker_version: 'ranking-scheduler',
        upstream_kind: 'dispatch',
        error_kind: 'run-stalled',
      },
      contexts: {
        ranking_dispatch: {
          slot: '2026-12-08T19:20:00.000Z',
          run_id: 46932937759,
          run_status: 'queued',
          age_minutes: 180,
        },
      },
    })
  })

  it('captures health failures once, still runs dispatch, and rethrows healthError', async () => {
    const b = bucket()
    const healthError = new Error('Ranking metadata missing')
    const captureException = vi.fn()
    const dispatch = vi.fn(async () => ({ state: 'dispatched', runId: 99 }))

    await expect(
      runScheduledWatchdog(
        { R2_BUCKET: b, DISPATCH_ENABLED: 'true' },
        {
          inspectPipeline: async () => {
            throw healthError
          },
          githubClient: async () => vi.fn(),
          dispatchRanking: dispatch,
          captureException,
          captureMessage: vi.fn(),
        },
      ),
    ).rejects.toBe(healthError)

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(captureException).toHaveBeenCalledExactlyOnceWith(healthError, {
      tags: {
        runtime: 'cloudflare-worker',
        surface: 'ranking-scheduler',
        worker_version: 'ranking-scheduler',
        upstream_kind: 'health',
      },
    })
  })

  it('does not capture exceptions when health and dispatch succeed', async () => {
    const b = bucket()
    const captureException = vi.fn()
    const captureMessage = vi.fn()

    const result = await runScheduledWatchdog(
      { R2_BUCKET: b, DISPATCH_ENABLED: 'false' },
      {
        inspectPipeline: async () => ({
          changed: true,
          state: { signature: '', generation: '1-1', totalVideos: 100 },
          previousSignature: 'ranking-stale',
        }),
        githubClient: vi.fn(),
        dispatchRanking: async () => ({ state: 'shadow' }),
        captureException,
        captureMessage,
      },
    )

    expect(result).toEqual({ state: 'shadow' })
    expect(captureException).not.toHaveBeenCalled()
    expect(captureMessage).toHaveBeenCalledExactlyOnceWith(
      'Ranking pipeline recovered',
      'info',
    )
  })
})
