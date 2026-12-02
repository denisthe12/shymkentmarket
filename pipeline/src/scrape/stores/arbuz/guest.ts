import { chromium, type Browser, type BrowserContext, type Route } from 'playwright'
import { ArbuzAccessError, arbuzCatalogUrl, type ArbuzGuestContext } from './transport.js'

const ORIGIN = 'https://arbuz.kz'
const STOREFRONT = '/ru/almaty/catalog/cat/19986-moloko_slivki'
const TOKEN = '/api/auth/v2/token'
const TIMEOUT = 10_000
const BOOTSTRAP_BUDGET = 36
const REDIRECT_LIMIT = 1
const JSD_ENTRY = '/cdn-cgi/challenge-platform/scripts/jsd/main.js'
const JSD_VERSIONED = /^\/cdn-cgi\/challenge-platform\/h\/b\/scripts\/jsd\/[a-f0-9]{12}\/main\.js$/
const REDIRECTS = [301, 302, 303, 307, 308]

function safePath(url: URL): string {
  const path = url.pathname
  if (url.origin !== ORIGIN) return '[other origin]'
  if ([STOREFRONT, TOKEN, TOKEN + '/refresh', '/api/v1/auth/token', JSD_ENTRY].includes(path) ||
      JSD_VERSIONED.test(path)) return path
  if (isAuthPath(path)) return '[auth path]'
  if (path.startsWith('/cdn-cgi/challenge-platform/')) return '[challenge path]'
  return '[unrecognized path]'
}

const isAuthPath = (path: string) => /(?:^|\/)(?:login|LogIn|signin|sign-in|auth|oauth|profile)(?:\/|$)/i.test(path)

type RedirectDiagnostic = {
  resource: string; method: string; path: string; location: string | null; status: number
}

function bootstrapKey(route: Route): string | null {
  const request = route.request()
  const url = new URL(request.url())
  if (url.origin !== ORIGIN || url.username || url.password) return null
  const method = request.method()
  if (method === 'GET' && request.isNavigationRequest() && url.pathname === STOREFRONT && !url.search) return 'storefront'
  if (method === 'POST' && !url.search && url.pathname === TOKEN) return 'guest'
  if (method === 'POST' && !url.search && url.pathname === TOKEN + '/refresh') return 'guest-initial'
  if (method === 'GET' && url.pathname === '/api/v1/auth/token' && url.search === '?id=') return 'guest-web'
  if (method === 'GET' && ['script', 'stylesheet'].includes(request.resourceType()) &&
      /\.(?:m?js|css)$/i.test(url.pathname) && !url.pathname.startsWith('/api/')) {
    if (url.pathname.startsWith('/cdn-cgi/') &&
        (url.pathname !== JSD_ENTRY || url.search || request.resourceType() !== 'script')) return null
    return 'asset'
  }
  return null
}

function redirectProblem(from: URL, to: URL | null, resource: string, method: string, seen: Set<string>): string | null {
  if (!to) return 'redirect-location-invalid'
  if (to.origin !== ORIGIN || to.username || to.password) return 'redirect-origin'
  if (isAuthPath(to.pathname)) return 'redirect-auth'
  const publicJsd = to.pathname === JSD_ENTRY || JSD_VERSIONED.test(to.pathname)
  if (to.pathname.startsWith('/cdn-cgi/') && !publicJsd) return 'redirect-challenge'
  if (seen.has(to.href)) return 'redirect-loop'
  if (seen.size > REDIRECT_LIMIT) return 'redirect-limit'
  if (method !== 'GET' || resource !== 'script' || from.pathname !== JSD_ENTRY ||
      !JSD_VERSIONED.test(to.pathname) || to.search || to.hash) return 'redirect-route-unconfirmed'
  return null
}

export type ArbuzGuestStats = {
  bootstrapRequests: number; catalogRequests: number; bootstrapMs: number
  bootstrapStop: string | null; catalogStatuses: number[]; catalogStartOffsetsMs: number[]
  redirects: RedirectDiagnostic[]
  recoveryRequests?: number
  city: 'Almaty' | null; closed: boolean
}

export function createArbuzBrowserGuest(maxCatalogRequests: number, launch = () => chromium.launch({ timeout: TIMEOUT })):
ArbuzGuestContext & { catalogueHtml(): string; stats(): ArbuzGuestStats } {
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let html: string | undefined
  let closing: Promise<void> | undefined
  const navigation = performance.now()
  const stats: ArbuzGuestStats = {
    bootstrapRequests: 0, catalogRequests: 0, bootstrapMs: 0, bootstrapStop: null, catalogStatuses: [],
    catalogStartOffsetsMs: [], redirects: [], city: null, closed: false,
  }
  const close = () => closing ??= (async () => {
    html = undefined
    try {
      await context?.close()
    } finally {
      await browser?.close()
      stats.closed = true
    }
  })()
  const abort = () => { void close().catch(() => {}) }

  return {
    async prepare(signal) {
      const started = performance.now()
      try {
        signal.throwIfAborted()
        browser = await launch()
        signal.throwIfAborted()
        signal.addEventListener('abort', abort, { once: true })
        context = await browser.newContext({ serviceWorkers: 'block' })
        const used = new Set<string>()
        let ready = false
        await context.route('**/*', async route => {
          const key = bootstrapKey(route)
          if (ready || stats.bootstrapStop || key === null || (key !== 'asset' && used.has(key))) {
            await route.abort()
            return
          }
          used.add(key)
          const stop = async (reason: string) => {
            stats.bootstrapStop ??= reason
            await route.abort().catch(() => {})
            abort()
          }
          const request = route.request()
          const resource = request.resourceType()
          const method = request.method()
          let url = new URL(request.url())
          const seen = new Set([url.href])
          try {
            for (;;) {
              if (stats.bootstrapStop) return await route.abort()
              if (stats.bootstrapRequests >= BOOTSTRAP_BUDGET) return await stop('request-budget')
              stats.bootstrapRequests++
              const reply = await route.fetch({
                ...(seen.size > 1 ? { url: url.href } : {}),
                maxRedirects: 0, maxRetries: 0, timeout: TIMEOUT,
              })
              try {
                const code = reply.status()
                const headers = reply.headers()
                if (headers['cf-mitigated']?.toLowerCase() === 'challenge') return await stop('challenge')
                if ([401, 403, 429].includes(code)) return await stop(`HTTP ${code}`)
                if (!REDIRECTS.includes(code)) {
                  await route.fulfill({ response: reply })
                  return
                }
                const location = headers.location ? URL.parse(headers.location, url) : null
                stats.redirects.push({
                  resource, method, path: safePath(url), status: code,
                  location: location ? safePath(location) : null,
                })
                const problem = redirectProblem(url, location, resource, method, seen)
                if (problem || !location) return await stop(problem ?? 'redirect-location-invalid')
                url = location
                seen.add(url.href)
              } finally {
                await reply.dispose()
              }
            }
          } catch {
            await route.abort().catch(() => {})
          }
        })
        const page = await context.newPage()
        const guestReady = page.waitForResponse(response => {
          const url = new URL(response.url())
          return url.origin === ORIGIN && url.pathname === TOKEN && response.request().method() === 'POST' && response.ok()
        }, { timeout: TIMEOUT }).catch(() => null)
        const response = await page.goto(ORIGIN + STOREFRONT, { waitUntil: 'domcontentloaded', timeout: TIMEOUT })
        if (!response?.ok() || new URL(page.url()).pathname !== STOREFRONT || new URL(page.url()).origin !== ORIGIN) {
          stats.bootstrapStop ??= response ? `storefront HTTP ${response.status()}` : 'storefront unavailable'
          throw new Error('Arbuz: storefront unavailable')
        }
        if (!await guestReady || stats.bootstrapStop) {
          stats.bootstrapStop ??= 'guest initialization not observed'
          throw new Error('Arbuz: guest initialization not observed')
        }
        ready = true
        html = await response.text()
        signal.throwIfAborted()
        if (stats.bootstrapStop) throw new Error('Arbuz: guest initialization stopped')
        stats.city = 'Almaty'
      } catch (error) {
        stats.bootstrapStop ??= signal.aborted ? 'cancelled' : browser ? 'setup failed' : 'browser launch failed'
        if (stats.bootstrapStop === 'HTTP 401' || stats.bootstrapStop === 'HTTP 403') {
          throw new ArbuzAccessError('authorization', Number(stats.bootstrapStop.slice(5)))
        }
        if (stats.bootstrapStop === 'HTTP 429') throw new ArbuzAccessError('rate-limit', 429)
        if (stats.bootstrapStop === 'challenge' || stats.bootstrapStop === 'redirect-challenge') {
          throw new ArbuzAccessError('challenge')
        }
        if (stats.bootstrapStop.startsWith('redirect-')) throw new ArbuzAccessError('unexpected-response')
        throw error
      } finally {
        stats.bootstrapMs = Math.round(performance.now() - started)
        signal.removeEventListener('abort', abort)
      }
    },
    async refresh(signal) {
      if (!context || !html || closing || stats.recoveryRequests || stats.catalogRequests >= maxCatalogRequests) {
        throw new ArbuzAccessError('authorization', 401)
      }
      const api = context.request
      signal.throwIfAborted()
      signal.addEventListener('abort', abort, { once: true })
      try {
        // Match the public client's same-session refresh and token hydration.
        // Never fall back to creating a new identity when refresh is refused.
        for (const { url, method } of [
          { url: TOKEN + '/refresh', method: 'POST' },
          { url: '/api/v1/auth/token?id=', method: 'GET' },
        ]) {
          signal.throwIfAborted()
          stats.recoveryRequests = (stats.recoveryRequests ?? 0) + 1
          const reply = await api.fetch(ORIGIN + url, {
            method, ...(method === 'POST' ? { data: {} } : {}),
            headers: { accept: 'application/json' }, maxRedirects: 0, maxRetries: 0, timeout: TIMEOUT,
          })
          try {
            const status = reply.status()
            const headers = reply.headers()
            if (headers['cf-mitigated']?.toLowerCase() === 'challenge') throw new ArbuzAccessError('challenge', status)
            if (status === 429) throw new ArbuzAccessError('rate-limit', status)
            const json = headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json'
            if (!reply.ok() || !(json || (method === 'POST' && status === 204))) {
              throw new ArbuzAccessError('authorization', status)
            }
          } finally {
            await reply.dispose()
          }
        }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ArbuzAccessError) throw error
        throw new ArbuzAccessError('authorization', 401)
      } finally {
        signal.removeEventListener('abort', abort)
      }
    },
    async fetch(input, init) {
      if (!context || !html || closing) throw new Error('Arbuz: guest context unavailable')
      const url = typeof input === 'string' ? URL.parse(input) : null
      const prefix = '/api/v1/shop/catalog/'
      if (!url || url.origin !== ORIGIN || !url.pathname.startsWith(prefix) || init?.method !== 'GET' ||
          url.href !== arbuzCatalogUrl(url.pathname.slice(prefix.length), Number(url.searchParams.get('page') ?? '1'))) {
        throw new Error('Arbuz: browser request outside catalogue policy')
      }
      if (stats.catalogRequests >= maxCatalogRequests) throw new Error('Arbuz: catalogue request budget exhausted')
      const signal = init.signal
      signal?.throwIfAborted()
      signal?.addEventListener('abort', abort, { once: true })
      try {
        stats.catalogRequests++
        stats.catalogStartOffsetsMs.push(Math.floor(performance.now() - navigation))
        const result = await context.request.get(url.href, {
          headers: { accept: 'application/json' }, maxRedirects: 0, maxRetries: 0, timeout: TIMEOUT,
        })
        try {
          const code = result.status()
          stats.catalogStatuses.push(code)
          const headers = new Headers()
          const source = result.headers()
          for (const name of ['content-type', 'retry-after', 'cf-mitigated']) {
            if (source[name] !== undefined) headers.set(name, source[name])
          }
          const body = code === 200 && source['cf-mitigated'] !== 'challenge' ? new Uint8Array(await result.body()) : null
          signal?.throwIfAborted()
          return new Response(body, { status: code, headers })
        } finally {
          await result.dispose()
        }
      } finally {
        signal?.removeEventListener('abort', abort)
      }
    },
    close,
    catalogueHtml() {
      if (html === undefined) throw new Error('Arbuz: storefront HTML unavailable')
      return html
    },
    stats: () => ({ ...stats, redirects: stats.redirects.map(entry => ({ ...entry })),
      catalogStatuses: [...stats.catalogStatuses], catalogStartOffsetsMs: [...stats.catalogStartOffsetsMs] }),
  }
}
