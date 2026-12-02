import { Buffer } from 'node:buffer'
import { realClock, type Clock, type Limiter } from './limiter.js'

export type HttpStats = {
  requests: number
  retries: number
  status429: number
  status5xx: number
  timeouts: number
  networkErrors: number
  bytes: number
}

export class HttpError extends Error {
  readonly url: string
  readonly status: number | null
  readonly attempts: number
  readonly retryAt?: number

  constructor(message: string, url: string, status: number | null, attempts: number, options?: { cause?: unknown; retryAt?: number }) {
    super(message, options)
    this.name = 'HttpError'
    this.url = url
    this.status = status
    this.attempts = attempts
    this.retryAt = options?.retryAt
  }
}

/** A transport can refuse a request or response without treating it as a network failure. */
export class HttpPolicyError extends Error {
  constructor(message: string, readonly responseStatus?: number) {
    super(message)
    this.name = 'HttpPolicyError'
  }
}

export type HttpClientOptions = {
  limiter: Limiter
  headers?: Record<string, string>
  timeoutMs?: number
  retries?: number
  /** Opt-in fixed retries for network errors and transient upstream HTTP errors. */
  retryDelaysMs?: readonly number[]
  recoverUnauthorized?: (signal: AbortSignal) => Promise<boolean>
  baseDelayMs?: number
  maxDelayMs?: number
  strictRetryAfter?: boolean
  redactErrors?: boolean
  abortPending?: boolean
  fetchImpl?: typeof fetch
  clock?: Clock
  random?: () => number
}

export type HttpClient = {
  json<T = unknown>(url: string, init?: RequestInit): Promise<T>
  text(url: string, init?: RequestInit): Promise<string>
  stats(): HttpStats
}

/** Outcome of one attempt (fetch + body read), decided inside the limiter slot. */
type Attempt =
  | { kind: 'ok'; status: number; body: string }
  | { kind: 'status'; status: number; retryAfter: string | null; strictDelay?: number }
  | { kind: 'error'; timeout: boolean; error: unknown }

const isAbortLike = (e: unknown) =>
  e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')

// IMF-fixdate, e.g. "Sun, 06 Nov 1994 08:49:37 GMT". Date.parse alone is too
// lenient (it accepts "-5", "1.5", "soon 5"), so only this shape reaches it.
const IMF_FIXDATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/

/**
 * Parses Retry-After (delta-seconds or IMF-fixdate) into milliseconds, or null
 * if unusable (caller then falls back to jitter). A date in the past gives 0.
 */
function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null
  const v = value.trim()
  if (/^\d+$/.test(v)) return Number(v) * 1000
  if (!IMF_FIXDATE.test(v)) return null
  const at = Date.parse(v)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

export function createHttpClient(opts: HttpClientOptions): HttpClient {
  const {
    limiter,
    timeoutMs = 20_000,
    retries = 4,
    baseDelayMs = 500,
    maxDelayMs = 30_000,
    strictRetryAfter = false,
    retryDelaysMs,
    recoverUnauthorized,
    redactErrors = false,
    abortPending = false,
    fetchImpl = fetch,
    clock = realClock,
    random = Math.random,
  } = opts
  const defaultHeaders = opts.headers ?? {}
  const stats: HttpStats = { requests: 0, retries: 0, status429: 0, status5xx: 0, timeouts: 0, networkErrors: 0, bytes: 0 }
  let cooldownBlocked = false

  const countStatus = (status: number) => {
    if (status === 429) stats.status429++
    if (status >= 500) stats.status5xx++
  }
  const backoffCap = (attempt: number) => Math.min(maxDelayMs, baseDelayMs * 2 ** attempt)
  const busyBackoff = (attempt: number) => {
    const floor = Math.min(maxDelayMs, baseDelayMs)
    return floor + random() * Math.max(0, backoffCap(attempt) - floor)
  }

  const attemptOnce = (url: string, init: RequestInit | undefined, attempt: number): Promise<Attempt> =>
    limiter.run(async () => {
      if (cooldownBlocked) throw new HttpPolicyError('HTTP cooldown exceeds retry budget')
      const headers = new Headers(defaultHeaders)
      new Headers(init?.headers).forEach((v, k) => headers.set(k, v))
      const timeout = AbortSignal.timeout(timeoutMs)
      const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout
      stats.requests++
      if (attempt > 1) stats.retries++
      try {
        const res = await fetchImpl(url, { ...init, headers, signal })
        if (!res.ok) {
          res.body?.cancel().catch(() => {})
          const retryAfter = res.headers.get('retry-after')
          if (!retryDelaysMs && strictRetryAfter && (res.status === 429 || res.status === 503)) {
            const strictDelay = parseRetryAfter(retryAfter, clock.now()) ?? busyBackoff(attempt)
            if (strictDelay > maxDelayMs || attempt > retries) cooldownBlocked = true
            // Publish the pause before releasing this slot to a queued attempt.
            else limiter.pauseUntil(clock.now() + strictDelay)
            return { kind: 'status', status: res.status, retryAfter, strictDelay }
          }
          return { kind: 'status', status: res.status, retryAfter }
        }
        const body = await res.text()
        // Decoded body length in UTF-8, not wire bytes (compression/charset ignored).
        stats.bytes += Buffer.byteLength(body, 'utf8')
        return { kind: 'ok', status: res.status, body }
      } catch (error) {
        if (error instanceof HttpPolicyError) {
          if (error.responseStatus === undefined) {
            stats.requests--
            if (attempt > 1) stats.retries--
          } else countStatus(error.responseStatus)
          throw error
        }
        if (init?.signal?.aborted) throw redactErrors ? init.signal.reason : error
        return { kind: 'error', timeout: isAbortLike(error), error }
      }
    }, abortPending ? init?.signal ?? undefined : undefined)

  const request = async (url: string, init: RequestInit | undefined): Promise<{ status: number; body: string; attempts: number }> => {
    let temporaryFailures = 0
    for (let attempt = 1; ; attempt++) {
      const r = await attemptOnce(url, init, attempt)
      if (r.kind === 'ok') return { status: r.status, body: r.body, attempts: attempt }

      if (r.kind === 'status' && r.status === 401 && recoverUnauthorized && init?.signal &&
          await recoverUnauthorized(init.signal)) continue

      if (retryDelaysMs) {
        const fallback = retryDelaysMs[temporaryFailures++]
        const status = r.kind === 'status' ? r.status : null
        if (status !== null) countStatus(status)
        else if (r.kind === 'error' && r.timeout) stats.timeouts++
        else stats.networkErrors++
        const retryable = status === null || [408, 500, 502, 503, 504].includes(status)
        const retryAfter = r.kind === 'status' ? parseRetryAfter(r.retryAfter, clock.now()) : null
        const delay = Math.max(fallback ?? 0, retryAfter ?? 0)
        if (!retryable || fallback === undefined || delay > maxDelayMs) {
          const reason = status === null
            ? (r.kind === 'error' && r.timeout ? 'timeout' : 'network error')
            : `HTTP ${status}`
          throw new HttpError(`${reason} after ${attempt} attempt(s)`, url, status, attempt,
            retryable && retryAfter !== null ? { retryAt: Math.min(8_640_000_000_000_000, clock.now() + retryAfter) } : undefined)
        }
        limiter.pauseUntil(clock.now() + delay)
        await clock.sleep(delay, abortPending ? init?.signal ?? undefined : undefined)
        continue
      }

      let retryAfterMs: number | null = null
      let serverBusy = false // 429/503: the pause applies to every request, not just this one
      if (r.kind === 'status') {
        const retryable = r.status === 429 || r.status >= 500
        countStatus(r.status)
        serverBusy = r.status === 429 || r.status === 503
        if (serverBusy) retryAfterMs = parseRetryAfter(r.retryAfter, clock.now())
        if (r.strictDelay !== undefined && (r.strictDelay > maxDelayMs || attempt > retries)) {
          throw new HttpError(`HTTP ${r.status} cooldown exceeds retry budget for ${url} after ${attempt} attempt(s)`, url, r.status, attempt)
        }
        if (!retryable || attempt > retries) {
          throw new HttpError(`HTTP ${r.status} for ${url} after ${attempt} attempt(s)`, url, r.status, attempt)
        }
      } else {
        if (r.timeout) stats.timeouts++
        else stats.networkErrors++
        if (attempt > retries) {
          const what = r.timeout ? 'timeout' : redactErrors ? 'network error' : `network error (${r.error instanceof Error ? r.error.message : String(r.error)})`
          throw new HttpError(`${what} for ${url} after ${attempt} attempt(s)`, url, null, attempt, redactErrors ? undefined : { cause: r.error })
        }
      }

      const cap = backoffCap(attempt)
      let delay: number
      const strictDelay = r.kind === 'status' ? r.strictDelay : undefined
      if (strictDelay !== undefined) delay = strictDelay
      else if (retryAfterMs !== null) delay = Math.min(retryAfterMs, maxDelayMs)
      else if (r.kind === 'status' && r.status === 429) delay = busyBackoff(attempt)
      else delay = random() * cap
      if (serverBusy && strictDelay === undefined) limiter.pauseUntil(clock.now() + delay)
      await clock.sleep(delay, abortPending ? init?.signal ?? undefined : undefined)
    }
  }

  return {
    async text(url, init) {
      return (await request(url, init)).body
    },
    async json<T = unknown>(url: string, init?: RequestInit): Promise<T> {
      const { status, body, attempts } = await request(url, init)
      try {
        return JSON.parse(body) as T
      } catch (error) {
        throw new HttpError(`invalid JSON (HTTP ${status}) for ${url}`, url, status, attempts, redactErrors ? undefined : { cause: error })
      }
    },
    stats: () => ({ ...stats }),
  }
}
