import type { Browser, Route, Response as BrowserResponse } from 'playwright'
import { describe, expect, it, vi } from 'vitest'
import { createArbuzBrowserGuest } from '../src/scrape/stores/arbuz/guest.js'
import { arbuzCatalogUrl, withArbuzSession } from '../src/scrape/stores/arbuz/transport.js'

const origin = 'https://arbuz.kz'
const storefront = origin + '/ru/almaty/catalog/cat/19986-moloko_slivki'
const token = origin + '/api/auth/v2/token'
const pageUrl = arbuzCatalogUrl('19986', 1)

function route(url: string, method: string, navigation = false, code = 200) {
  const response = { status: () => code, headers: () => ({}), dispose: vi.fn(async () => {}) }
  const wire = {
    request: () => ({ url: () => url, method: () => method, isNavigationRequest: () => navigation, resourceType: () => 'document' }),
    abort: vi.fn(async () => {}),
    fetch: vi.fn(async () => response),
    fulfill: vi.fn(async () => {}),
  }
  return { wire, response }
}

function fixture(code = 200) {
  const document = route(storefront, 'GET', true, code)
  const bootstrap = route(token, 'POST')
  const repeated = route(token, 'POST')
  const outside = route('https://example.test/a.js', 'GET')
  const automatic = route(pageUrl, 'GET')
  const request = {
    get: vi.fn(async (_url: string, _options: unknown) => ({
      status: () => 200, headers: () => ({ 'content-type': 'application/json' }),
      body: async () => Buffer.from('{}'), dispose: vi.fn(async () => {}),
    })),
  }
  let receive: (route: Route) => Promise<void>
  const context = {
    close: vi.fn(async () => {}),
    route: async (_pattern: string, handler: typeof receive) => { receive = handler },
    request,
    newPage: async () => ({
      waitForResponse: async (predicate: (response: BrowserResponse) => boolean) => {
        const response = { url: () => token, ok: () => true, request: () => ({ method: () => 'POST' }) }
        if (!predicate(response as unknown as BrowserResponse)) throw new Error('unexpected guest predicate')
        return response
      },
      goto: async () => {
        await receive(document.wire as unknown as Route)
        if (code !== 200) throw new Error('navigation stopped')
        for (const { wire } of [outside, automatic, bootstrap, repeated]) await receive(wire as unknown as Route)
        return { ok: () => true, text: async () => '<html></html>' }
      },
      url: () => storefront,
    }),
  }
  const browser = { close: vi.fn(async () => {}), newContext: vi.fn(async () => context) }
  return { context, browser, document, bootstrap, repeated, outside, automatic, request, launch: async () => browser as unknown as Browser }
}

describe('Arbuz browser guest wiring', () => {
  it('isolates bootstrap, refuses browser catalogue requests and reads via the same context', async () => {
    const mock = fixture()
    const guest = createArbuzBrowserGuest(1, mock.launch)
    await withArbuzSession(() => guest, async ({ signal, transport }) => {
      expect(guest.catalogueHtml()).toBe('<html></html>')
      await expect(transport.fetchImpl?.(pageUrl, { method: 'GET', signal })).resolves.toMatchObject({ status: 200 })
      await expect(transport.fetchImpl?.(pageUrl, { method: 'GET', signal })).rejects.toThrow('Arbuz transport failed')
    })
    await guest.close()
    expect(mock.browser.newContext).toHaveBeenCalledWith({ serviceWorkers: 'block' })
    expect(mock.document.wire.fetch).toHaveBeenCalledWith({ maxRedirects: 0, maxRetries: 0, timeout: 10_000 })
    expect(mock.document.response.dispose).toHaveBeenCalledOnce()
    expect(mock.bootstrap.wire.fetch).toHaveBeenCalledOnce()
    for (const blocked of [mock.automatic, mock.outside, mock.repeated]) {
      expect(blocked.wire.abort).toHaveBeenCalledOnce()
      expect(blocked.wire.fetch).not.toHaveBeenCalled()
    }
    expect(mock.request.get).toHaveBeenCalledExactlyOnceWith(pageUrl, {
      headers: { accept: 'application/json' }, maxRedirects: 0, maxRetries: 0, timeout: 10_000,
    })
    expect(guest.stats()).toMatchObject({ city: 'Almaty', bootstrapRequests: 2, catalogRequests: 1, closed: true })
    expect(mock.context.close).toHaveBeenCalledOnce()
    expect(mock.browser.close).toHaveBeenCalledOnce()
  })

  it.each([401, 403, 429, 302])('stops bootstrap on HTTP %s without opening a second session', async code => {
    const mock = fixture(code)
    const guest = createArbuzBrowserGuest(2, mock.launch)
    const callback = vi.fn()
    await expect(withArbuzSession(() => guest, callback)).rejects.toThrow('Arbuz session: setup')
    expect(callback).not.toHaveBeenCalled()
    expect(mock.document.response.dispose).toHaveBeenCalledOnce()
    expect(guest.stats()).toMatchObject({ bootstrapStop: `HTTP ${code}`, bootstrapRequests: 1, catalogRequests: 0, closed: true })
    expect(mock.browser.close).toHaveBeenCalledOnce()
  })

  it('closes the owned context when an active catalogue request is cancelled', async () => {
    const mock = fixture()
    const ac = new AbortController()
    mock.request.get.mockImplementationOnce(() => new Promise((_, reject) => {
      mock.context.close.mockImplementationOnce(async () => reject(new Error('synthetic provider stop')))
      queueMicrotask(() => ac.abort())
    }))
    const guest = createArbuzBrowserGuest(2, mock.launch)
    await expect(withArbuzSession(() => guest, async ({ signal, transport }) => {
      await transport.fetchImpl?.(pageUrl, { method: 'GET', signal })
    }, { signal: ac.signal })).rejects.toThrow('Arbuz session cancelled')
    expect(mock.request.get).toHaveBeenCalledOnce()
    expect(mock.context.close).toHaveBeenCalledOnce()
    expect(mock.browser.close).toHaveBeenCalledOnce()
    expect(guest.stats().closed).toBe(true)
  })
})
