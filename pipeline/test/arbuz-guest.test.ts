import type { Browser, Route, Response as BrowserResponse } from 'playwright'
import { describe, expect, it, vi } from 'vitest'
import { createHttpClient, Limiter } from '../src/scrape/core/index.js'
import { createArbuzBrowserGuest } from '../src/scrape/stores/arbuz/guest.js'
import { arbuzCatalogUrl, withArbuzSession } from '../src/scrape/stores/arbuz/transport.js'

const origin = 'https://arbuz.kz'
const storefront = origin + '/ru/almaty/catalog/cat/19986-moloko_slivki'
const token = origin + '/api/auth/v2/token'
const pageUrl = arbuzCatalogUrl('19986', 1)
const jsd = '/cdn-cgi/challenge-platform/scripts/jsd/main.js'
const versioned = '/cdn-cgi/challenge-platform/h/b/scripts/jsd/ea9f21c91213/main.js'

function route(url: string, method: string, navigation = false, code = 200, location?: string, resource = 'document') {
  const response = { status: () => code, headers: () => location ? { location } : {}, dispose: vi.fn(async () => {}) }
  const wire = {
    request: () => ({ url: () => url, method: () => method, isNavigationRequest: () => navigation, resourceType: () => resource }),
    abort: vi.fn(async () => {}),
    fetch: vi.fn(async () => response),
    fulfill: vi.fn(async () => {}),
  }
  return { wire, response }
}

function fixture(code = 200, assets: ReturnType<typeof route>[] = []) {
  const document = route(storefront, 'GET', true, code)
  const bootstrap = route(token, 'POST')
  const repeated = route(token, 'POST')
  const outside = route('https://example.test/a.js', 'GET')
  const automatic = route(pageUrl, 'GET')
  const refreshResponse = {
    ok: () => true, status: () => 200, headers: () => ({ 'content-type': 'application/json' }),
    dispose: vi.fn(async () => {}),
  }
  const request = {
    fetch: vi.fn(async (_url: string, _options: unknown) => refreshResponse),
    get: vi.fn(async (_url: string, _options: unknown) => ({
      status: (): number => 200, headers: () => ({ 'content-type': 'application/json' }),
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
        for (const { wire } of [outside, automatic, ...assets, bootstrap, repeated]) await receive(wire as unknown as Route)
        return { ok: () => true, text: async () => '<html></html>' }
      },
      url: () => storefront,
    }),
  }
  const browser = { close: vi.fn(async () => {}), newContext: vi.fn(async () => context) }
  return { context, browser, document, bootstrap, repeated, outside, automatic, request, refreshResponse, launch: async () => browser as unknown as Browser }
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
    await expect(withArbuzSession(() => guest, callback)).rejects.toThrow(/authorization|rate-limit|unexpected-response/)
    expect(callback).not.toHaveBeenCalled()
    expect(mock.document.response.dispose).toHaveBeenCalledOnce()
    expect(guest.stats()).toMatchObject({
      bootstrapStop: code === 302 ? 'redirect-location-invalid' : `HTTP ${code}`,
      bootstrapRequests: 1, catalogRequests: 0, closed: true,
    })
    expect(mock.browser.close).toHaveBeenCalledOnce()
  })

  it.each([200, 401, 403, 429, 'replay-401'] as const)(
    'attempts only the same-session refresh after 401 (%s)', async code => {
    const mock = fixture()
    const guest = createArbuzBrowserGuest(3, mock.launch)
    const refused = {
      status: (): number => 401, headers: () => ({ 'content-type': 'application/json' }),
      body: async () => Buffer.from(''), dispose: vi.fn(async () => {}),
    }
    mock.request.get.mockResolvedValueOnce(refused)
    if (code === 'replay-401') mock.request.get.mockResolvedValueOnce(refused)
    else if (code !== 200) mock.request.fetch.mockResolvedValueOnce({
      ...mock.refreshResponse, ok: () => false, status: () => code,
    })
    const request = withArbuzSession(() => guest, async ({ transport, signal }) => {
      const client = createHttpClient({ ...transport.http, fetchImpl: transport.fetchImpl,
        limiter: new Limiter({ rps: 1000, concurrency: 1 }), retryDelaysMs: [5000,60000] })
      return client.json(pageUrl, { signal })
    }, { recovery: true, maxRequests: 3 })
    if (code === 200) await expect(request).resolves.toEqual({})
    else await expect(request).rejects.toThrow(/authorization|rate-limit|HTTP 401/)
    expect(mock.browser.newContext).toHaveBeenCalledOnce()
    const refreshed = code === 200 || code === 'replay-401'
    expect(mock.request.get).toHaveBeenCalledTimes(refreshed ? 2 : 1)
    expect(mock.request.fetch).toHaveBeenCalledTimes(refreshed ? 2 : 1)
    expect(mock.request.fetch).toHaveBeenNthCalledWith(1, token + '/refresh', {
      method: 'POST', data: {}, headers: { accept: 'application/json' }, maxRedirects: 0, maxRetries: 0, timeout: 10_000,
    })
    if (code === 200) expect(mock.request.fetch).toHaveBeenNthCalledWith(2, origin + '/api/v1/auth/token?id=',
      { method: 'GET', headers: { accept: 'application/json' }, maxRedirects: 0, maxRetries: 0, timeout: 10_000 })
    expect(mock.context.close).toHaveBeenCalledOnce()
  })

  it('follows only the observed public same-origin script redirect and disposes both responses', async () => {
    const asset = route(origin + jsd, 'GET', false, 302, versioned, 'script')
    const final = route(origin + versioned, 'GET')
    asset.wire.fetch.mockResolvedValueOnce(asset.response).mockResolvedValueOnce(final.response)
    const mock = fixture(200, [asset])
    const guest = createArbuzBrowserGuest(2, mock.launch)
    await expect(withArbuzSession(() => guest, async () => guest.catalogueHtml())).resolves.toBe('<html></html>')
    expect(asset.wire.fetch).toHaveBeenNthCalledWith(2, {
      url: origin + versioned, maxRedirects: 0, maxRetries: 0, timeout: 10_000,
    })
    expect(asset.wire.fulfill).toHaveBeenCalledExactlyOnceWith({ response: final.response })
    expect(asset.response.dispose).toHaveBeenCalledOnce()
    expect(final.response.dispose).toHaveBeenCalledOnce()
    expect(mock.browser.close).toHaveBeenCalledOnce()
    expect(guest.stats()).toMatchObject({
      bootstrapStop: null, bootstrapRequests: 4, closed: true,
      redirects: [{ resource: 'script', method: 'GET', path: jsd, status: 302, location: versioned }],
    })
  })

  it.each([
    ['/unrecognized/path?value=synthetic-sensitive#data', 'redirect-route-unconfirmed', '[unrecognized path]'],
    ['/login?token=synthetic-sensitive', 'redirect-auth', '[auth path]'],
    ['/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?x=synthetic-sensitive', 'redirect-challenge', '[challenge path]'],
    ['https://example.test/' + versioned + '?x=synthetic-sensitive', 'redirect-origin', '[other origin]'],
    [versioned + '?x=synthetic-sensitive', 'redirect-route-unconfirmed', versioned],
  ])('rejects an unapproved redirect and clears its report (%s)', async (target, reason, location) => {
    const asset = route(origin + jsd, 'GET', false, 302, target, 'script')
    const mock = fixture(200, [asset])
    const guest = createArbuzBrowserGuest(2, mock.launch)
    await expect(withArbuzSession(() => guest, async () => {
      throw new Error('unexpected ready')
    })).rejects.toThrow(/challenge|unexpected-response/)
    expect(asset.wire.fetch).toHaveBeenCalledOnce()
    expect(asset.response.dispose).toHaveBeenCalledOnce()
    expect(mock.bootstrap.wire.fetch).not.toHaveBeenCalled()
    expect(mock.browser.close).toHaveBeenCalledOnce()
    expect(guest.stats()).toMatchObject({ bootstrapStop: reason, redirects: [{ location }], closed: true })
    expect(JSON.stringify(guest.stats())).not.toContain('synthetic-sensitive')
  })

  it.each([
    [jsd, 'redirect-loop'],
    [versioned.replace('ea9f21c91213', '123456789abc'), 'redirect-limit'],
  ])('blocks a second redirect after the first allowed hop (%s)', async (target, reason) => {
    const asset = route(origin + jsd, 'GET', false, 302, versioned, 'script')
    const hop = route(origin + versioned, 'GET', false, 302, target, 'script')
    asset.wire.fetch.mockResolvedValueOnce(asset.response).mockResolvedValueOnce(hop.response)
    const mock = fixture(200, [asset])
    const guest = createArbuzBrowserGuest(2, mock.launch)
    await expect(withArbuzSession(() => guest, vi.fn())).rejects.toThrow('Arbuz: unexpected-response')
    expect(asset.wire.fetch).toHaveBeenCalledTimes(2)
    expect(hop.response.dispose).toHaveBeenCalledOnce()
    expect(mock.browser.close).toHaveBeenCalledOnce()
    expect(guest.stats()).toMatchObject({ bootstrapStop: reason, closed: true })
  })

  it('counts accepted redirect hops in the shared bootstrap budget', async () => {
    const fillers = Array.from({ length: 34 }, (_, i) => route(origin + `/assets/test-${i}.js`, 'GET', false, 200, undefined, 'script'))
    const asset = route(origin + jsd, 'GET', false, 302, versioned, 'script')
    const mock = fixture(200, [...fillers, asset])
    const guest = createArbuzBrowserGuest(2, mock.launch)
    await expect(withArbuzSession(() => guest, vi.fn())).rejects.toThrow('Arbuz session: setup')
    expect(asset.wire.fetch).toHaveBeenCalledOnce()
    expect(guest.stats()).toMatchObject({ bootstrapStop: 'request-budget', bootstrapRequests: 36, closed: true })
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
