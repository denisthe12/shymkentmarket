import { describe, expect, it, vi } from 'vitest'
import { arbuzCatalogUrl, isArbuzCatalogUrl, matchesArbuzCategory, readArbuzCatalogPage, withArbuzSession } from '../src/scrape/stores/arbuz/transport.js'
import { createHttpClient, Limiter, runStore, type Clock, type StoreModule } from '../src/scrape/core/index.js'


it('uses only the public canonical route for the confirmed discount root and two children', () => {
  const root = 'https://arbuz.kz/api/v1/shop/discounts'
  for (const [id, expected] of [
    ['225443', root + '?page=2&limit=40'],
    ['224710', root + '/224710?page=2&limit=40'],
    ['225504', root + '/225504?page=2&limit=40'],
  ] as const) {
    expect(arbuzCatalogUrl(id, 2)).toBe(expected)
    expect(isArbuzCatalogUrl(expected)).toBe(true)
    expect(isArbuzCatalogUrl(expected + '&where%5Bavailable%5D%5Be%5D=0')).toBe(false)
    expect(isArbuzCatalogUrl('https://arbuz.kz/api/v1/shop/catalog/' + id + '?limit=40')).toBe(false)
  }
  expect(isArbuzCatalogUrl(root + '/19986?limit=40')).toBe(false)
  expect(isArbuzCatalogUrl(root + '/225443?limit=40')).toBe(false)
  expect(isArbuzCatalogUrl(root.replace('arbuz.kz', 'example.test') + '?limit=40')).toBe(false)
})

it('allows the observed discount envelope only for its confirmed children', () => {
  expect(matchesArbuzCategory('224710', '225443')).toBe(true)
  expect(matchesArbuzCategory('225504', '225443')).toBe(true)
  expect(matchesArbuzCategory('225443', '225443')).toBe(true)
  expect(matchesArbuzCategory('19986', '225443')).toBe(false)
  expect(matchesArbuzCategory('224710', '225504')).toBe(false)
  expect(matchesArbuzCategory('225504', undefined)).toBe(false)
})

const path = ['Синтетический каталог']
const category = '19986'
const marker = 'synthetic-private-marker'
const page = (id: string) => ({
  data: { id: category, products: { data: [
    { id, name: 'Тестовое молоко', isAvailable: true, isWeighted: false, measure: 'шт', priceActual: 969 },
  ] } },
})
const json = (data: unknown) => Response.json(data)
const status = (code: number, headers?: HeadersInit) => new Response(null, { status: code, headers })

function stepClock(): Clock {
  let time = 0
  return {
    now: () => time,
    sleep: async (ms, signal) => { signal?.throwIfAborted(); time += ms },
  }
}

function queuedClock(): Clock {
  let time = 0
  const sleepers: { at: number; wake: () => void }[] = []
  function tick() {
    sleepers.sort((a, b) => a.at - b.at)
    const next = sleepers.shift()
    if (!next) return
    time = next.at
    next.wake()
    if (sleepers.length) setImmediate(tick)
  }
  return {
    now: () => time,
    sleep: ms => new Promise<void>(wake => {
      sleepers.push({ at: time + ms, wake })
      if (sleepers.length === 1) setImmediate(tick)
    }),
  }
}

function guest(fetchImpl = vi.fn<typeof fetch>(async () => json(page('1')))) {
  return {
    prepare: vi.fn(async (_signal: AbortSignal) => {}),
    fetch: fetchImpl,
    close: vi.fn(async () => {}),
  }
}

function cancels(signal?: AbortSignal | null): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) reject(new Error(marker))
    else signal?.addEventListener('abort', () => reject(new Error(marker)), { once: true })
  })
}

type Context = ReturnType<typeof guest>

async function expectRedacted(failure: Promise<unknown>, fields: object) {
  const error = await failure.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject(fields)
  expect(error).not.toHaveProperty('cause')
  expect(String(error)).not.toContain(marker)
}

async function withClient<T>(ctx: Context, work: (
  client: ReturnType<typeof createHttpClient>, read: (pageNo?: number) => ReturnType<typeof readArbuzCatalogPage>,
) => Promise<T>, { clock = stepClock(), signal, timeoutMs = 100, retries = 1 }:
  { clock?: Clock; signal?: AbortSignal; timeoutMs?: number; retries?: number } = {}) {
  return withArbuzSession(() => ctx, ({ signal: runSignal, transport }) => {
    const http = createHttpClient({
      limiter: new Limiter({ concurrency: 1, rps: 2, clock }),
      ...transport.http, fetchImpl: transport.fetchImpl, clock, timeoutMs, retries, random: () => 0.5,
    })
    return work(http, (pageNo = 1) => readArbuzCatalogPage(http, category, pageNo, path, runSignal))
  }, { signal })
}

describe('Arbuz session and runStore', () => {
  it('injects one prepared context for two sequential catalogue reads', async () => {
    const ctx = guest(vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(page('one'))).mockResolvedValueOnce(json(page('two'))))
    const create = vi.fn(() => ctx)
    const file = await withArbuzSession(create, ({ signal, transport }) => {
      const module: StoreModule<{ category: string; page: number }> = {
        storeCode: 'MAGNUM', // Existing code for a synthetic run only; no ARBUZ registration.
        city: 'Almaty',
        limits: { concurrency: 1, rps: 2, maxConcurrency: 1, maxRps: 2 },
        seeds: () => [{ category, page: 1 }, { category, page: 2 }],
        describe: task => String(task.page),
        async handle(task, _, http) {
          const response = await readArbuzCatalogPage(http, task.category, task.page, path, signal)
          return { products: response.rows.flatMap(row => row.kind === 'product' ? [row.product] : []) }
        },
      }
      return runStore(module, { ...transport, env: {}, clock: stepClock() })
    })
    expect(file.errorCount).toBe(0)
    expect(file.products.map(product => product.sourceProductId)).toEqual(['one', 'two'])
    expect(file.sourceStats).toMatchObject({ requests: 2, retries: 0 })
    expect(file.sourceStats.bytes).toBe(Buffer.byteLength(JSON.stringify(page('one'))) + Buffer.byteLength(JSON.stringify(page('two'))))
    expect(create).toHaveBeenCalledOnce()
    expect(ctx.prepare).toHaveBeenCalledOnce()
    expect(ctx.close).toHaveBeenCalledOnce()
    expect(ctx.fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://arbuz.kz/api/v1/shop/catalog/19986?where%5Bavailable%5D%5Be%5D=0&limit=40',
      'https://arbuz.kz/api/v1/shop/catalog/19986?page=2&where%5Bavailable%5D%5Be%5D=0&limit=40',
    ])
    for (const [, init] of ctx.fetch.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { accept: 'application/json' } })
    }
    expect(ctx.prepare.mock.invocationCallOrder[0]).toBeLessThan(ctx.fetch.mock.invocationCallOrder[0]!)
  })

  it('starts a new context after denial closes the previous context', async () => {
    const first = guest(vi.fn<typeof fetch>().mockResolvedValueOnce(status(401)))
    const second = guest()
    await expect(withClient(first, (_, read) => read())).rejects.toMatchObject({ status: 401 })
    await expect(withClient(second, (_, read) => read())).resolves.toMatchObject({ categoryId: category })
    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).toHaveBeenCalledOnce()
    expect(first.prepare.mock.calls[0]?.[0]).not.toBe(second.prepare.mock.calls[0]?.[0])
  })

  it('cleans up failed bootstrap and reports a redacted setup error', async () => {
    const ctx = guest()
    ctx.prepare.mockRejectedValueOnce(new Error(marker))
    ctx.close.mockRejectedValueOnce(new Error(marker))
    await expectRedacted(withArbuzSession(() => ctx, vi.fn()), { phase: 'setup' })
    expect(ctx.close).toHaveBeenCalledOnce()
    expect(ctx.fetch).not.toHaveBeenCalled()
  })

  it('keeps the handler error when cleanup also fails', async () => {
    const ctx = guest()
    const original = new Error('handler failed')
    ctx.close.mockRejectedValueOnce(new Error(marker))
    await expect(withArbuzSession(() => ctx, async () => { throw original })).rejects.toBe(original)
    expect(ctx.close).toHaveBeenCalledOnce()
  })

  it('aborts bootstrap at a deadline and closes its context', async () => {
    // Keep the loop referenced while exercising AbortSignal.timeout.
    const hold = setTimeout(() => {}, 200)
    const ctx = guest()
    ctx.prepare.mockImplementation(cancels)
    try {
      await expect(withArbuzSession(() => ctx, vi.fn(), { setupTimeoutMs: 10 }))
        .rejects.toMatchObject({ phase: 'setup-timeout' })
      expect(ctx.prepare.mock.calls[0]?.[0].aborted).toBe(true)
      expect(ctx.close).toHaveBeenCalledOnce()
    } finally {
      clearTimeout(hold)
    }
  })

  it('sanitizes cancellation and cancels the pending request without another attempt', async () => {
    const ac = new AbortController()
    const ctx = guest(vi.fn<typeof fetch>(async (_, init) => {
      queueMicrotask(() => ac.abort(new Error(marker)))
      return cancels(init?.signal)
    }))
    await expectRedacted(withClient(ctx, async (http, read) => {
      const results = await Promise.allSettled([read(), read(2)])
      expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
      expect(http.stats()).toMatchObject({ requests: 1, retries: 0 })
      if (results[0]?.status === 'rejected') throw results[0].reason
    }, { signal: ac.signal }), {
      name: 'AbortError', message: 'Arbuz session cancelled',
    })
    expect(ctx.fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(ctx.fetch).toHaveBeenCalledOnce()
    expect(ctx.close).toHaveBeenCalledOnce()
  })

  it('does not allocate for an already cancelled run', async () => {
    const ac = new AbortController()
    ac.abort(new Error(marker))
    const create = vi.fn(() => guest())
    await expect(withArbuzSession(create, vi.fn(), { signal: ac.signal })).rejects.toThrow('Arbuz session cancelled')
    expect(create).not.toHaveBeenCalled()
  })

  it('reports failure to close a successful run without exposing its provider error', async () => {
    const ctx = guest()
    ctx.close.mockRejectedValueOnce(new Error(marker))
    await expectRedacted(withClient(ctx, (_, read) => read()), { phase: 'close' })
    expect(ctx.close).toHaveBeenCalledOnce()
  })
})

describe('Arbuz HTTP policy', () => {
  it.each([401, 403, 503])('stops after HTTP %s denial or challenge', async (code) => {
    const ctx = guest(vi.fn<typeof fetch>().mockResolvedValue(status(code,
      code === 503 ? { 'cf-mitigated': 'challenge' } : undefined)))
    await withClient(ctx, async (http, read) => {
      await expect(read()).rejects.toThrow(code === 503 ? 'access challenge' : `HTTP ${code}`)
      await expect(read(2)).rejects.toThrow('catalog access stopped')
      expect(http.stats()).toMatchObject({ requests: 1, retries: 0, status5xx: code === 503 ? 1 : 0 })
    })
    expect(ctx.fetch).toHaveBeenCalledOnce()
  })

  it.each([429, 503])('honors full Retry-After on HTTP %s inside the retry budget', async (code) => {
    const clock = stepClock()
    const times: number[] = []
    const ctx = guest(vi.fn<typeof fetch>(async () => {
      times.push(clock.now())
      return times.length === 1 ? status(code, { 'retry-after': '10' }) : json(page('1'))
    }))
    await withClient(ctx, async (http, read) => {
      await read()
      expect(times).toEqual([0, 10_000])
      expect(http.stats()).toMatchObject({
        requests: 2, retries: 1, status429: code === 429 ? 1 : 0, status5xx: code === 503 ? 1 : 0,
      })
    }, { clock })
  })

  it.each([429, 503])('refuses instead of shortening HTTP %s Retry-After > 30s', async (code) => {
    const ctx = guest(vi.fn<typeof fetch>().mockResolvedValue(status(code, { 'retry-after': '31' })))
    await withClient(ctx, async (http, read) => {
      const settled = await Promise.allSettled([read(), read(2)])
      expect(settled).toMatchObject([
        { status: 'rejected', reason: { status: code, attempts: 1 } },
        { status: 'rejected', reason: { message: 'HTTP cooldown exceeds retry budget' } },
      ])
      expect(http.stats()).toMatchObject({ requests: 1, retries: 0 })
    })
    expect(ctx.fetch).toHaveBeenCalledOnce()
  })

  it.each([429, 503])('backs off on HTTP %s without Retry-After', async (code) => {
    const clock = stepClock()
    const times: number[] = []
    const ctx = guest(vi.fn<typeof fetch>(async () => {
      times.push(clock.now())
      return times.length === 1 ? status(code) : json(page('1'))
    }))
    await withClient(ctx, (_, read) => read(), { clock })
    expect(times).toEqual([0, 750])
  })

  it('holds queued attempts while respecting the source cooldown', async () => {
    const clock = queuedClock()
    const times: number[] = []
    const ctx = guest(vi.fn<typeof fetch>(async () => {
      times.push(clock.now())
      return times.length === 1 ? status(429, { 'retry-after': '10' }) : json(page('1'))
    }))
    await withClient(ctx, (_, read) => Promise.all([read(), read(2)]), { clock })
    expect(times).toHaveLength(3)
    expect(times[1]).toBeGreaterThanOrEqual(10_000)
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(500)
  })

  it('cancels retry backoff without forwarding another request', async () => {
    const ac = new AbortController()
    const clock: Clock = {
      now: () => 0,
      sleep: async (_, signal) => {
        ac.abort(new Error(marker))
        signal?.throwIfAborted()
      },
    }
    const ctx = guest(vi.fn<typeof fetch>().mockResolvedValue(status(429, { 'retry-after': '10' })))
    await expectRedacted(withClient(ctx, (_, read) => read(), { clock, signal: ac.signal }), {
      name: 'AbortError', message: 'Arbuz session cancelled',
    })
    expect(ctx.fetch).toHaveBeenCalledOnce()
    expect(ctx.close).toHaveBeenCalledOnce()
  })

  it('retries transient server and network errors once per core attempt, then redacts exhaustion', async () => {
    const ctx = guest(vi.fn<typeof fetch>()
      .mockResolvedValueOnce(status(500)).mockRejectedValue(new Error(marker)))
    await withClient(ctx, async (http, read) => {
      await expectRedacted(read(), { name: 'HttpError', attempts: 3, status: null })
      expect(http.stats()).toMatchObject({ requests: 3, retries: 2, status5xx: 1, networkErrors: 2 })
    }, { retries: 2 })
    expect(ctx.fetch).toHaveBeenCalledTimes(3)
  })

  it('times out and releases active requests before retry and cleanup', async () => {
    const hold = setTimeout(() => {}, 500)
    const ctx = guest(vi.fn<typeof fetch>((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })))
    try {
      await withClient(ctx, async (http, read) => {
        await expectRedacted(read(), { name: 'HttpError', attempts: 2 })
        expect(http.stats()).toMatchObject({ requests: 2, retries: 1, timeouts: 2 })
      }, { timeoutMs: 10 })
      expect(ctx.fetch.mock.calls.every(([, i]) => i?.signal?.aborted)).toBe(true)
      expect(ctx.close).toHaveBeenCalledOnce()
    } finally {
      clearTimeout(hold)
    }
  })

  it.each([
    ['HTML', () => new Response(marker, { headers: { 'content-type': 'text/html' } }), 'expected catalog JSON'],
    ['broken JSON', () => new Response(marker, { headers: { 'content-type': 'application/json' } }), 'invalid JSON'],
    ['bad envelope', () => json({ unrelated: marker }), 'invalid data'],
    ['redirect', () => status(302, { location: 'https://example.test/' + marker }), 'unexpected catalog redirect'],
  ] as const)('does not retry %s or expose its content', async (_, response, error) => {
    const ctx = guest(vi.fn<typeof fetch>().mockImplementation(async () => response()))
    await withClient(ctx, async (_, read) => {
      const failure = await read().catch((e: unknown) => e)
      expect(failure).toBeInstanceOf(Error)
      expect(String(failure)).toContain(error)
      expect(String(failure)).not.toContain(marker)
      expect(failure).not.toHaveProperty('cause')
    })
    expect(ctx.fetch).toHaveBeenCalledOnce()
  })

  it('rejects invalid coordinates of catalogue requests before forwarding', async () => {
    const ctx = guest()
    for (const invalid of ['../1', '1?x=2', '01', 'https://example.test/', '9007199254740992']) {
      expect(() => arbuzCatalogUrl(invalid, 1)).toThrow('invalid catalog category')
    }
    for (const invalid of [0, -1, 1.2, NaN, Infinity]) {
      expect(() => arbuzCatalogUrl(category, invalid)).toThrow('invalid catalog page')
    }
    await withClient(ctx, async (http) => {
      await expect(http.json('https://example.test/?data=' + marker)).rejects.toThrow(/^Arbuz: catalog URL outside policy$/)
      await expect(http.json(arbuzCatalogUrl(category, 1) + '&x=' + marker)).rejects.toThrow(/^Arbuz: catalog URL outside policy$/)
      await expect(http.json(arbuzCatalogUrl(category, 1), { method: 'POST' })).rejects.toThrow('only catalog GET')
      expect(http.stats()).toMatchObject({ requests: 0, retries: 0, networkErrors: 0 })
    })
    expect(ctx.fetch).not.toHaveBeenCalled()
  })

  it('retains the configured concurrency and pacing of the shared limiter', async () => {
    const clock = stepClock()
    const times: number[] = []
    let active = 0
    const ctx = guest(vi.fn<typeof fetch>(async () => {
      active++
      expect(active).toBe(1)
      times.push(clock.now())
      await Promise.resolve()
      active--
      return json(page('1'))
    }))
    await withClient(ctx, async (http, read) => {
      await Promise.all([read(), read(2), read(3)])
      expect(http.stats().requests).toBe(3)
    }, { clock })
    expect(times).toEqual([0, 500, 1000])
  })
})
