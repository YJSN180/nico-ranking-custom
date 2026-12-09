import {
  Sentry,
  captureWorkerException,
  createWorkerSentryOptions,
} from '../sentry.js'
import { githubClient } from './github.js'
import { dispatchRanking } from './scheduler.js'
import { inspectPipeline } from './health.js'

const SCHEDULER_SENTRY_TAGS = {
  runtime: 'cloudflare-worker',
  surface: 'ranking-scheduler',
  worker_version: 'ranking-scheduler',
}

function buildDispatchErrorOptions(error, upstreamKind = 'dispatch') {
  const details =
    error &&
    typeof error === 'object' &&
    error.dispatchDetails &&
    typeof error.dispatchDetails === 'object'
      ? error.dispatchDetails
      : null
  const tags = {
    ...SCHEDULER_SENTRY_TAGS,
    upstream_kind: upstreamKind,
    ...(details?.errorKind ? { error_kind: details.errorKind } : {}),
  }
  const rankingDispatch = {}
  if (typeof details?.slot === 'string') rankingDispatch.slot = details.slot
  if (Number.isSafeInteger(details?.runId))
    rankingDispatch.run_id = details.runId
  if (typeof details?.runStatus === 'string')
    rankingDispatch.run_status = details.runStatus
  if (
    typeof details?.ageMinutes === 'number' &&
    Number.isFinite(details.ageMinutes)
  ) {
    rankingDispatch.age_minutes = details.ageMinutes
  }
  return Object.keys(rankingDispatch).length > 0
    ? { tags, contexts: { ranking_dispatch: rankingDispatch } }
    : { tags }
}

export async function runScheduledWatchdog(env, overrides = {}) {
  const deps = {
    inspectPipeline,
    githubClient,
    dispatchRanking,
    captureException: captureWorkerException,
    captureMessage: (message, level) => Sentry.captureMessage(message, level),
    fetchFn: fetch,
    ...overrides,
  }
  // Health read/write failures must not prevent attempts to start a fresh collection.
  let health
  let healthError
  try {
    health = await deps.inspectPipeline(env)
    if (health?.changed) {
      if (health.state.signature !== health.previousSignature)
        deps.captureMessage(
          health.state.signature
            ? `Ranking pipeline: ${health.state.signature}`
            : 'Ranking pipeline recovered',
          health.state.signature ? 'error' : 'info',
        )
      await env.R2_BUCKET.put(
        'pipeline/health.json',
        JSON.stringify(health.state),
      )
    }
  } catch (error) {
    healthError = error
    deps.captureException(error, {
      tags: {
        ...SCHEDULER_SENTRY_TAGS,
        upstream_kind: 'health',
      },
    })
  }
  let result
  try {
    const github =
      env.DISPATCH_ENABLED === 'true' ? await deps.githubClient(env) : null
    result = await deps.dispatchRanking(env, github)
  } catch (error) {
    deps.captureException(error, buildDispatchErrorOptions(error, 'dispatch'))
    throw error
  }
  console.log(
    JSON.stringify({
      ...result,
      health:
        health?.state.signature || (healthError ? 'unavailable' : 'healthy'),
    }),
  )
  if (env.DEADMAN_URL) {
    try {
      const url = new URL(env.DEADMAN_URL)
      if (url.protocol !== 'https:')
        throw new Error('Deadman endpoint must use HTTPS')
      const response = await deps.fetchFn(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) throw new Error('Deadman heartbeat failed')
    } catch (error) {
      deps.captureException(error, {
        tags: {
          ...SCHEDULER_SENTRY_TAGS,
          upstream_kind: 'deadman',
        },
      })
      throw error
    }
  }
  if (healthError) throw healthError
  return result
}

const handler = {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      Sentry.withMonitor(
        'ranking-pipeline-watchdog',
        () => runScheduledWatchdog(env),
        {
          schedule: { type: 'crontab', value: '*/5 * * * *' },
          checkinMargin: 5,
          maxRuntime: 4,
          timezone: 'UTC',
        },
      ),
    )
  },
  fetch() {
    return new Response('Not found', { status: 404 })
  },
}
export default Sentry.withSentry(
  (env) => createWorkerSentryOptions(env),
  handler,
)
