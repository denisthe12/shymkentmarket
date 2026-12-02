import { chromium, type Browser, type BrowserContext, type Route } from 'playwright'
import { arbuzCatalogUrl, type ArbuzGuestContext } from './transport.js'

const ORIGIN = 'https://arbuz.kz'
const STOREFRONT = '/ru/almaty/catalog/cat/19986-moloko_slivki'
const TOKEN = '/api/auth/v2/token'
const TIMEOUT = 10_000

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
      /\.(?:m?js|css)$/i.test(url.pathname) && !url.pathname.startsWith('/api/')) return 'asset'
  return null
}

export type ArbuzGuestStats = {
  bootstrapRequests: number; catalogRequests: number; bootstrapMs: number
  bootstrapStop: string | null; catalogStatuses: number[]; catalogStartOffsetsMs: number[]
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
    catalogStartOffsetsMs: [], city: null, closed: false,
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
          if (stats.bootstrapRequests >= 36) {
            stats.bootstrapStop = 'request-budget'
            await route.abort()
            abort()
            return
          }
          used.add(key)
          stats.bootstrapRequests++
          try {
            const reply = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: TIMEOUT })
            try {
              const code = reply.status()
              if (reply.headers()['cf-mitigated'] === 'challenge' || [401, 403, 429].includes(code) ||
                  (code >= 300 && code < 400)) {
                stats.bootstrapStop = reply.headers()['cf-mitigated'] === 'challenge' ? 'challenge' : `HTTP ${code}`
                await route.abort()
                abort()
                return
              }
              await route.fulfill({ response: reply })
            } finally {
              await reply.dispose()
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
        if (!await guestReady) {
          stats.bootstrapStop ??= 'guest initialization not observed'
          throw new Error('Arbuz: guest initialization not observed')
        }
        ready = true
        html = await response.text()
        signal.throwIfAborted()
        stats.city = 'Almaty'
      } catch (error) {
        stats.bootstrapStop ??= signal.aborted ? 'cancelled' : browser ? 'setup failed' : 'browser launch failed'
        throw error
      } finally {
        stats.bootstrapMs = Math.round(performance.now() - started)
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
    stats: () => ({ ...stats, catalogStatuses: [...stats.catalogStatuses], catalogStartOffsetsMs: [...stats.catalogStartOffsetsMs] }),
  }
}
