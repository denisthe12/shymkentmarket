import { HttpPolicyError, type HttpClient } from '../../core/http.js'
import type { RunOptions } from '../../core/store.js'
import { parseArbuzCatalogPage } from './parse.js'

const origin = 'https://arbuz.kz'
const catalog = '/api/v1/shop/catalog/'

/** A provider owns bounded cleanup. Its setup, fetch and body reads must honor AbortSignal. */
export interface ArbuzGuestContext {
  prepare(signal: AbortSignal): Promise<void>
  fetch: typeof fetch
  close(): Promise<void>
}

export type ArbuzSession = {
  signal: AbortSignal
  transport: Pick<RunOptions, 'fetchImpl' | 'http'>
}

export class ArbuzSessionError extends Error {
  constructor(readonly phase: 'setup' | 'setup-timeout' | 'close') {
    super(`Arbuz session: ${phase}`)
    this.name = 'ArbuzSessionError'
  }
}

export function arbuzCatalogUrl(category: string, page: number): string {
  if (typeof category !== 'string' || !/^[1-9]\d*$/.test(category) || !Number.isSafeInteger(Number(category))) {
    throw new HttpPolicyError('Arbuz: invalid catalog category')
  }
  if (!Number.isSafeInteger(page) || page < 1) throw new HttpPolicyError('Arbuz: invalid catalog page')
  const url = new URL(catalog + category, origin)
  if (page > 1) url.searchParams.set('page', String(page))
  url.searchParams.set('where[available][e]', '0')
  url.searchParams.set('limit', '40')
  return url.href
}

function allowCatalogGet(input: Parameters<typeof fetch>[0], init?: RequestInit): string {
  if (typeof input !== 'string' || (init?.method && init.method !== 'GET') || init?.body != null) {
    throw new HttpPolicyError('Arbuz: only catalog GET is allowed')
  }
  const url = URL.parse(input)
  if (!url || url.origin !== origin || !url.pathname.startsWith(catalog) ||
      arbuzCatalogUrl(url.pathname.slice(catalog.length), Number(url.searchParams.get('page') ?? '1')) !== input) {
    throw new HttpPolicyError('Arbuz: catalog URL outside policy')
  }
  return input
}

export async function readArbuzCatalogPage(
  http: HttpClient, category: string, page: number, categoryPath: readonly string[], signal: AbortSignal,
) {
  const body = await http.json<unknown>(arbuzCatalogUrl(category, page), { method: 'GET', signal })
  return parseArbuzCatalogPage(body, categoryPath)
}

/** The factory allocates a run-owned handle. Network setup starts in prepare(). */
export async function withArbuzSession<T>(
  create: () => ArbuzGuestContext,
  work: (session: ArbuzSession) => Promise<T>,
  options: { signal?: AbortSignal; setupTimeoutMs?: number } = {},
): Promise<T> {
  const controller = new AbortController()
  const cancel = () => controller.abort(new DOMException('Arbuz session cancelled', 'AbortError'))
  if (options.signal?.aborted) cancel()
  controller.signal.throwIfAborted()
  const deadline = AbortSignal.timeout(options.setupTimeoutMs ?? 20_000)
  options.signal?.addEventListener('abort', cancel, { once: true })

  let guest: ArbuzGuestContext | undefined
  let failed = false
  let blocked = false
  try {
    try {
      guest = create()
      await guest.prepare(AbortSignal.any([controller.signal, deadline]))
      controller.signal.throwIfAborted()
      deadline.throwIfAborted()
    } catch {
      controller.signal.throwIfAborted()
      throw new ArbuzSessionError(deadline.aborted ? 'setup-timeout' : 'setup')
    }
    const ready = guest
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = allowCatalogGet(input, init)
      controller.signal.throwIfAborted()
      if (blocked) throw new HttpPolicyError('Arbuz: catalog access stopped')
      const signal = init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal
      signal.throwIfAborted()
      let response: Response
      try {
        // The provider must implement manual redirects and return the original response.
        response = await ready.fetch(url, {
          method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual', signal,
        })
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new DOMException('Arbuz request timed out', 'TimeoutError')
        }
        throw new Error('Arbuz transport failed')
      }
      const reject = (message: string) => {
        blocked = true
        void response.body?.cancel().catch(() => {})
        throw new HttpPolicyError(message, response.status)
      }
      if (response.redirected || (response.url && response.url !== url) ||
          response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        reject('Arbuz: unexpected catalog redirect')
      }
      if (response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge') reject('Arbuz: access challenge')
      if (response.status === 401 || response.status === 403) blocked = true
      if (response.ok && (response.status !== 200 ||
          response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')) {
        reject('Arbuz: expected catalog JSON (HTTP 200)')
      }
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {})
        signal.throwIfAborted()
      }
      return response
    }
    const result = await work({
      signal: controller.signal,
      transport: { fetchImpl, http: { strictRetryAfter: true, redactErrors: true, abortPending: true } },
    })
    controller.signal.throwIfAborted()
    return result
  } catch (error) {
    failed = true
    throw error
  } finally {
    cancel()
    options.signal?.removeEventListener('abort', cancel)
    try {
      await guest?.close()
    } catch {
      if (!failed) throw new ArbuzSessionError('close')
    }
  }
}
