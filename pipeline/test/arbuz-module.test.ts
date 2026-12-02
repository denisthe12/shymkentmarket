import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { acceptScrape } from '../src/scrape/accept.js'
import { runArbuz } from '../src/scrape/stores/arbuz/index.js'
import { ARBUZ_SCOPE, assertArbuzCoverage, assertArbuzScope, checkedArbuzFullScope } from '../src/scrape/stores/arbuz/scope.js'
import { ARBUZ_FULL_SCOPE, ARBUZ_TREE_INVENTORY } from '../src/scrape/stores/arbuz/scope.inventory.js'
import type { ArbuzCategory } from '../src/scrape/stores/arbuz/tree.js'
import { collectManualArbuz, manualArbuzBudgets, manualArbuzOutput } from '../src/scrape/stores/arbuz/manual.js'
import { parseArbuzTree } from '../src/scrape/stores/arbuz/tree.js'
import { SourceFileSchema } from '../src/types.js'

const category = ARBUZ_SCOPE[0]
const second = { id: '90002', path: ['Тестовый раздел'] }
const html = (nodes: unknown) => `<script>window.siteCatalogTree = Object.values(${JSON.stringify(nodes)});</script>`
const tree = [
  { id: 225161, name: category.path[0], uri: '/example', children: [
    { id: category.id, name: category.path[1], uri: '/example', children: [
      { id: 20050, name: 'Молоко ] \\ "', uri: '/example', children: [] },
    ] },
  ] },
  { ...second, name: second.path[0], uri: '/example', children: [] },
  { id: category.id, name: 'Акция', uri: '/example', children: [] },
]

const item = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: 'Синтетический товар', isAvailable: true, isWeighted: false, measure: 'шт', priceActual: 150,
  ...extra,
})
const rows = (size: number, start = 0) => Array.from({ length: size }, (_, i) => item('item-' + (start + i)))
const frame = (id: string, current: number, count: number, data: unknown[], meta: Record<string, unknown> = {}) => {
  const last = Math.ceil(count / 40)
  return { data: { id, products: { data, page: { current, count, last, limit: 40, next: current < last ? current + 1 : null, ...meta } } } }
}
const limits = { concurrency: 1, maxConcurrency: 1, rps: 20, maxRps: 20 }
function fakeClock() {
  let time = 0
  return { now: () => time, sleep: async (ms: number) => { time += ms } }
}
const quiet = { env: {}, log: () => {} }
const quick = () => ({ ...quiet, clock: fakeClock() })

function treeMarkup(nodes: readonly ArbuzCategory[], path: readonly string[] = []): unknown[] {
  return nodes.filter(node => node.path.length === path.length + 1 && path.every((part, i) => node.path[i] === part))
    .map(node => ({ id: node.id, name: node.path.at(-1), uri: '/test',
      children: treeMarkup(nodes, node.path) }))
}

function context(build: (id: string, page: number) => unknown | Promise<unknown>, nodes: unknown = tree) {
  return {
    prepare: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    catalogueHtml: () => html(nodes),
    fetch: vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input))
      const id = url.pathname.endsWith('/shop/discounts') ? '225443' : url.pathname.split('/').at(-1)!
      return Response.json(await build(id, Number(url.searchParams.get('page') ?? 1)))
    }),
  }
}

describe('Arbuz catalogue tree', () => {
  it('handles nested JSON, escaped strings and repeated IDs under different paths', () => {
    const actual = parseArbuzTree(html(tree))
    expect(actual.filter(node => node.id === category.id)).toHaveLength(2)
    expect(actual.find(node => node.id === '20050')).toEqual({ id: '20050', path: [...category.path, 'Молоко ] \\ "'], parentId: category.id })
    expect(() => assertArbuzScope(ARBUZ_SCOPE, actual)).not.toThrow()
  })

  it.each(['', '<script>window.siteCatalogTree = Object.values([{},{}",]);</script>', html([]), html([{ id: 'bad' }]),
    '<script>window.siteCatalogTree = Object.values([alert(1)]);</script>', html(tree) + html(tree)])(
    'rejects unsafe or invalid tree markup (%s)',
    input => expect(() => parseArbuzTree(input)).toThrow('Arbuz:'),
  )

  it('rejects path conflicts, missing scope, empty scope and repeated planned IDs', () => {
    const nodes = parseArbuzTree(html(tree))
    const conflict = [...nodes, { id: '123', path: category.path, parentId: null }]
    expect(() => assertArbuzScope(ARBUZ_SCOPE, conflict)).toThrow(/ambiguous/)
    expect(() => assertArbuzScope([{ ...category, path: ['missing'] }], nodes)).toThrow(/missing/)
    expect(() => assertArbuzScope([], nodes)).toThrow(/empty/)
    expect(() => assertArbuzScope([category, category], nodes)).toThrow(/repeated/)
  })
})

describe('Arbuz StoreModule', () => {
  it('uses ordered, bounded pages and classifies seen before filtering', async () => {
    const ctx = context((id, p) => frame(id, p, 81,
      p === 1 ? [item('unavailable', { isAvailable: false, priceActual: null }),
        item('weighted', { isWeighted: true, measure: 'кг', priceActual: 859, weightMin: 1.3, catalogId: 20050, parentCatalogId: category.id }), ...rows(38, 2)]
      : p === 2 ? rows(40, 40) : rows(1, 80)))
    const file = await runArbuz(() => ctx, ARBUZ_SCOPE, { limits }, quiet)
    expect(file.errorCount).toBe(0)
    expect(file.products).toHaveLength(80)
    expect(file.products.find(product => product.sourceProductId === 'weighted')).toMatchObject({
      price: 859, sourceCategoryPath: [...category.path, 'Молоко ] \\ "'], rawPayload: { priceUnit: 'kg' },
    })
    expect(file.sourceStats).toMatchObject({ 'cat.19986.seen': 81, 'cat.19986.total': 81, requests: 3, retries: 0 })
    expect(ctx.close).toHaveBeenCalledOnce()
    expect(() => assertArbuzCoverage(file, ARBUZ_SCOPE, true)).not.toThrow()
    expect(() => assertArbuzCoverage(file, ARBUZ_SCOPE, false)).toThrow(/PART_04/)
  })

  it('counts an empty category, accepts a synthetic complete file and preserves scoped priority', async () => {
    const ctx = context((id, p) => id === category.id ? frame(id, p, 0, []) : frame(id, p, 1, [item('x')]))
    const scope = [category, second]
    const file = await runArbuz(() => ctx, scope, { limits }, quiet)
    expect(file.products.map(p => p.sourceProductId)).toEqual(['x'])
    expect(file.sourceStats).toMatchObject({ 'cat.19986.seen': 0, 'cat.19986.total': 0 })
    expect(() => assertArbuzCoverage(file, scope, true)).not.toThrow()
    expect(() => assertArbuzCoverage(file, ARBUZ_SCOPE, true)).toThrow(/coverage/)
  })

  it('deduplicates across categories using the first category in scope', async () => {
    const ctx = context(async (id, p) => {
      return frame(id, p, 1, [item('overlap', { priceActual: id === category.id ? 200 : 400 })])
    })
    const file = await runArbuz(() => ctx, [category, second], { limits }, quiet)
    expect(file.products).toHaveLength(1)
    expect(file.products[0]).toMatchObject({ price: 200, sourceCategoryPath: category.path })
  })

  it.each([
    ['category', (id: string) => frame(id + '1', 1, 1, [item('x')])],
    ['current', (id: string) => frame(id, 2, 1, [item('x')])],
    ['limit', (id: string) => frame(id, 1, 1, [item('x')], { limit: 50 })],
    ['count', (id: string) => frame(id, 1, 2, [item('x')])],
    ['next', (id: string) => frame(id, 1, 41, rows(40), { next: 1 })],
    ['last', (id: string) => frame(id, 1, 1, [item('x')], { last: 2 })],
    ['cap', (id: string) => frame(id, 1, 4040, rows(40))],
    ['price', (id: string) => frame(id, 1, 1, [item('x', { priceActual: 0 })])],
    ['duplicate', (id: string) => frame(id, 1, 2, [item('x'), item('x', { isAvailable: false })])],
  ] as const)('rejects invalid %s as a failed task', async (_, build) => {
    const ctx = context(build)
    const bad = await runArbuz(() => ctx, ARBUZ_SCOPE, { limits }, quiet)
    expect(bad.errorCount).toBe(1)
    expect(bad.products).toHaveLength(0)
    expect(ctx.fetch).toHaveBeenCalledOnce()
    expect(ctx.close).toHaveBeenCalledOnce()
  })

  it('repeats no incomplete category pass and cannot publish the mixed first-pass products', async () => {
    const ctx = context((id, p) => id === second.id ? frame(id, 1, 1, [item('item-0', { priceActual: 999 })])
      : p === 1 ? frame(id, p, 41, rows(40))
      : frame(id, p, 42, [item('different'), item('new', { priceActual: 777 })]))
    const scope = [category, second]
    const file = await runArbuz(() => ctx, scope, { limits }, quiet)
    expect(file.errorCount).toBe(1)
    expect(file.sourceStats.recounted).toBe(0)
    expect(ctx.fetch).toHaveBeenCalledTimes(2)
    expect(ctx.fetch.mock.calls.every(([url]) => String(url).includes('/19986?'))).toBe(true)
    expect(() => assertArbuzCoverage(file, scope, true)).toThrow(/coverage/)
  })

  it('rejects an ID repeated on another page even if the repeated row is unavailable', async () => {
    const ctx = context((id, p) => frame(id, p, 41, p === 1
      ? rows(40)
      : [item('item-0', { isAvailable: false })]))
    const bad = await runArbuz(() => ctx, ARBUZ_SCOPE, { limits }, quiet)
    expect(bad.errorCount).toBe(1)
    expect(ctx.fetch).toHaveBeenCalledTimes(2)
    expect(() => assertArbuzCoverage(bad, ARBUZ_SCOPE, true)).toThrow(/coverage/)
  })

  it('does not refresh on rate limit in the limited run', async () => {
    const ctx = context(() => null)
    ctx.fetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '1' } }))
    const file = await runArbuz(() => ctx, ARBUZ_SCOPE, { limits }, quiet)
    expect(file.errorCount).toBe(1)
    expect(ctx.fetch).toHaveBeenCalledOnce()
    expect(ctx.prepare).toHaveBeenCalledOnce()
  })

  it('validates atomic replacement, failure and >10% drop without writes outside the temporary directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arbuz-accept-'))
    try {
      const path = join(dir, 'arbuz.json')
      const missing = join(dir, 'missing.json')
      const ctx = context((id, p) => frame(id, p, 10, rows(10)))
      const file = await runArbuz(() => ctx, ARBUZ_SCOPE, { limits }, quiet)
      const coverage = (candidate: typeof file) => assertArbuzCoverage(candidate, ARBUZ_SCOPE, true)
      acceptScrape(path, file, coverage)
      const saved = readFileSync(path)
      const savedAt = statSync(path).mtimeMs
      expect(SourceFileSchema.parse(JSON.parse(String(saved))).products).toHaveLength(10)
      const incomplete = { ...file, errorCount: 1 }
      expect(() => acceptScrape(path, incomplete, coverage)).toThrow()
      expect(() => acceptScrape(missing, incomplete, coverage)).toThrow()
      expect(existsSync(missing)).toBe(false)
      const shortened = await runArbuz(() => context((id, p) => frame(id, p, 5, rows(5))), ARBUZ_SCOPE, { limits }, quick())
      expect(() => acceptScrape(path, shortened, coverage)).toThrow(/drop above/)
      expect(readFileSync(path)).toEqual(saved)
      expect(statSync(path).mtimeMs).toBe(savedAt)
      expect(existsSync(path + '.tmp')).toBe(false)
      const cli = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/cli/scrape.ts'), 'ARBUZ', '--accept-drop'], {
        env: { PATH: process.env.PATH, SOURCES_DIR: dir, DOTENV_CONFIG_PATH: join(dir, 'absent') }, encoding: 'utf8',
      })
      expect(cli.status).toBe(1)
      expect(cli.stderr).toMatch(/isolated manual Arbuz entry point/)
      expect(readFileSync(path)).toEqual(saved)
      expect(statSync(path).mtimeMs).toBe(savedAt)
      const updated = { ...file, products: file.products.map(p => ({ ...p, price: 200 })) }
      acceptScrape(path, updated, coverage)
      expect(SourceFileSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).products[0]?.price).toBe(200)
      expect(existsSync(path + '.tmp')).toBe(false)
    } finally { rmSync(dir, { force: true, recursive: true }) }
  })
})

describe('Arbuz PART_04', () => {
  it('runs all pages and end events before starting the next category in one context', async () => {
    const events: string[] = []
    const ctx = context((id, page) => {
      events.push(`get ${id}:${page}`)
      const last = id === category.id ? 3 : 2
      return frame(id, page, (last - 1) * 40 + 1, rows(page === last ? 1 : 40, (page - 1) * 40),
        { next: Math.min(last, page + 1) })
    })
    const selected = [category, second]
    const file = await runArbuz(() => ctx, selected, { limits,
      onCategory: (phase, entry) => events.push(`${phase} ${entry.id}`),
    }, quick())
    expect(events).toEqual([
      'start 19986', 'get 19986:1', 'get 19986:2', 'get 19986:3', 'end 19986',
      'start 90002', 'get 90002:1', 'get 90002:2', 'end 90002',
    ])
    expect(ctx.prepare).toHaveBeenCalledOnce()
    expect(ctx.close).toHaveBeenCalledOnce()
    expect(() => assertArbuzCoverage(file, selected, true)).not.toThrow()
    expect(file.sourceStats).toMatchObject({ available: 122, duplicates: 41, requests: 5, recounted: 0 })
  })

  it('stops from first-page metadata when the two-category request budget cannot fit the announced pages', async () => {
    const ctx = context((id, p) => frame(id, p, 30 * 40, rows(40)))
    const file = await runArbuz(() => ctx, [category, second], { limits, maxRequests: 30, maxPages: 30 }, quick())
    expect(file.sourceStats).toMatchObject({ aborted: true, requests: 1, retries: 0 })
    expect(file.errorCount).toBe(1)
    expect(ctx.fetch).toHaveBeenCalledOnce()
    expect(ctx.close).toHaveBeenCalledOnce()
  })

  it('cancels in-flight work and never starts the second category', async () => {
    const ctx = context(() => null)
    const cancelled = new AbortController()
    ctx.fetch.mockImplementation(async (_, init) => {
      cancelled.abort()
      init?.signal?.throwIfAborted()
      throw new Error('missing cancellation')
    })
    await expect(runArbuz(() => ctx, [category, second], { limits }, { ...quick(), signal: cancelled.signal }))
      .rejects.toThrow(/cancelled/)
    expect(ctx.fetch).toHaveBeenCalledOnce()
    expect(ctx.close).toHaveBeenCalledOnce()
  })

  it('verifies every observed ID and rejects new, lost, conflicting and repeated paths', () => {
    expect(checkedArbuzFullScope([...ARBUZ_TREE_INVENTORY].reverse())).toEqual(ARBUZ_FULL_SCOPE)
    expect(ARBUZ_FULL_SCOPE).toHaveLength(149)
    expect(ARBUZ_TREE_INVENTORY).toHaveLength(170)
    expect(ARBUZ_FULL_SCOPE.find(({ id }) => id === '225161')?.path).toEqual(['Молоко, сыр и яйца'])
    expect(ARBUZ_FULL_SCOPE.find(({ id }) => id === '225504')?.path).toEqual(['Скидки', 'Аптека'])
    expect(() => checkedArbuzFullScope(ARBUZ_TREE_INVENTORY.slice(1))).toThrow()
    const [alias] = ARBUZ_TREE_INVENTORY.slice(-1)
    expect(() => checkedArbuzFullScope(ARBUZ_TREE_INVENTORY.slice(0, -1))).toThrow(/drift/)
    if (!alias) throw new Error('expected inventory alias')
    expect(() => checkedArbuzFullScope([...ARBUZ_TREE_INVENTORY, alias])).toThrow(/drift/)
    expect(() => checkedArbuzFullScope([...ARBUZ_TREE_INVENTORY,
      { id: '9000000', path: ['new'], parentId: null }])).toThrow(/drift/)
  })

  const head = 'a'.repeat(40)
  const newRun = { head, resume: false }
  const resumed = { head, resume: true }
  const nodes = treeMarkup(ARBUZ_TREE_INVENTORY)
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

  it('resumes a failed local category only and restores the original deduplication priority', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'arbuz-full-run-test-'))
    const log = vi.fn()
    const budgets = manualArbuzBudgets(['1000', '100', '90'])
    const [first, next] = ARBUZ_FULL_SCOPE
    if (!first || !next) throw new Error('expected populated inventory')
    try {
      const path = manualArbuzOutput(folder)
      const active = new AbortController()
      // The first-priority category fails. All the later ones are checkpointed.
      const partial = context((id, p) => frame(id, p, 1, [item('shared', { priceActual: id === first.id ? 0 : 150 })]), nodes)
      await expect(collectManualArbuz(() => partial, folder, budgets, active.signal, log, fakeClock(), newRun)).rejects.toThrow()
      expect(existsSync(path)).toBe(false)
      const status = read(join(folder, 'checkpoint/status.json'))
      expect(status.completed).toHaveLength(148)
      expect(status.failed).toMatchObject([{ id: first.id, kind: 'local' }])
      expect(status.pending).toEqual([])
      const saved = read(join(folder, 'arbuz.partial.json'))
      expect(saved).toMatchObject({ kind: 'arbuz-partial', products: [{ price: 150 }] })
      expect(SourceFileSchema.safeParse(saved).success).toBe(false)

      const success = context((id, p) => frame(id, p, 1, [item('shared', { priceActual: 200 })]), nodes)
      await collectManualArbuz(() => success, folder, budgets, active.signal, log, fakeClock(), resumed)
      expect(success.fetch).toHaveBeenCalledOnce()
      expect(String(success.fetch.mock.calls[0]![0])).toContain('/' + first.id + '?')
      const full = SourceFileSchema.parse(read(path))
      expect(full.products).toHaveLength(1)
      expect(full.products[0]).toMatchObject({ price: 200, sourceCategoryPath: first.path })
      expect(full.sourceStats.duplicates).toBe(148)
      expect(existsSync(join(folder, 'arbuz.partial.json'))).toBe(false)

      const bytes = readFileSync(path)
      const time = statSync(path).mtimeMs
      const checkpoint = join(folder, 'checkpoint', `category-${first.id}.json`)
      const invalid = read(checkpoint)
      invalid.category.products[0].price = 201
      writeFileSync(checkpoint, JSON.stringify(invalid))
      const never = vi.fn(() => success)
      await expect(collectManualArbuz(never, folder, budgets, active.signal, log, fakeClock(), resumed))
        .rejects.toThrow(/SHA256/)
      expect(never).not.toHaveBeenCalled()
      expect(readFileSync(path)).toEqual(bytes)
      expect(statSync(path).mtimeMs).toBe(time)
    } finally { rmSync(folder, { force: true, recursive: true }) }
  }, 20000)

  it('continues after a repeated SKU, and resumes the failed category from page 1 across FIX_02 checkout', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'arbuz-full-run-test-'))
    const prior = 'a3792f7bfbf593f1eb954049a6a441d667315f3e'
    const first = ARBUZ_FULL_SCOPE[0]!
    const budgets = manualArbuzBudgets(['1000', '100', '90'])
    const signal = new AbortController().signal
    const log = vi.fn()
    try {
      const duplicate = context((id, page) => {
        if (id !== first.id) return frame(id, page, 1, [item(id)])
        return frame(id, page, 41, page === 1 ? [item('1234'), ...rows(39)] : [item('1234')])
      }, nodes)
      await expect(collectManualArbuz(() => duplicate, folder, budgets, signal, log, fakeClock(),
        { head: prior, resume: false })).rejects.toThrow()
      expect(log).toHaveBeenCalledWith(expect.stringContaining('id=1234, firstPage=1'))
      expect(read(join(folder, 'checkpoint/status.json')).failed)
        .toMatchObject([{ id: first.id, page: 2, kind: 'local' }])
      expect(read(join(folder, 'checkpoint/status.json')).completed).toHaveLength(148)
      expect(existsSync(join(folder, 'arbuz.json'))).toBe(false)
      const fixed = context((id, page) => frame(id, page, 1, [item(id)]), nodes)
      await collectManualArbuz(() => fixed, folder, budgets, signal, log, fakeClock(), resumed)
      expect(fixed.fetch).toHaveBeenCalledOnce()
      expect(String(fixed.fetch.mock.calls[0]![0])).toMatch(new RegExp('/' + first.id + '\\?'))
      expect(read(join(folder, 'arbuz.json')).products).toHaveLength(149)
      expect(read(join(folder, 'checkpoint/manifest.json')).head).toBe(prior)
    } finally { rmSync(folder, { force: true, recursive: true }) }
  }, 20000)

  it('records a single category HTTP 404 and finishes the next category without accepting the first one', async () => {
    const [first, second] = ARBUZ_FULL_SCOPE
    if (!first || !second) throw new Error('missing fixture categories')
    const provider = context((id, page) => frame(id, page, 1, [item(id)]), nodes)
    provider.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
    const failure = vi.fn(), complete = vi.fn()
    const file = await runArbuz(() => provider, [first, second], {
      limits, manual: { failure, complete, log: vi.fn() },
    }, { env: {}, clock: fakeClock(), log: vi.fn() })
    expect(failure).toHaveBeenCalledExactlyOnceWith({ id: first.id, page: 1, kind: 'local', status: 404 })
    expect(complete).toHaveBeenCalledOnce()
    expect(complete.mock.calls[0]![0].id).toBe(second.id)
    expect(provider.fetch).toHaveBeenCalledTimes(2)
    expect(() => assertArbuzCoverage(file, [first, second], true)).toThrow()
  })

  it('retains 76 fully committed categories after request 400 receives 401 and refuses to hop sessions', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'arbuz-full-run-test-'))
    const positions = new Map(ARBUZ_FULL_SCOPE.map(({ id }, i) => [id, i]))
    const bids = manualArbuzBudgets(['1000', '100', '90'])
    const signal = new AbortController().signal
    const log = vi.fn()
    const fetches = context((id, page) => {
      const i = positions.get(id)!
      const count = (i < 18 ? 6 : 5) * 40
      const start = (page - 1) * 40
      return frame(id, page, count, rows(40, start))
    }, nodes)
    const raw = fetches.fetch.getMockImplementation()!
    let calls = 0
    fetches.fetch.mockImplementation((...args) =>
      ++calls === 400 ? Promise.resolve(new Response(null, { status: 401 })) : raw(...args))
    try {
      await expect(collectManualArbuz(() => fetches, folder, bids, signal, log, fakeClock(), newRun)).rejects.toThrow()
      expect(calls).toBe(400)
      expect(fetches.close).toHaveBeenCalledOnce()
      const status = read(join(folder, 'checkpoint/status.json'))
      expect(status.completed).toHaveLength(76)
      expect(status.pending).toHaveLength(72)
      expect(status.failed).toMatchObject([{ id: ARBUZ_FULL_SCOPE[76]!.id, page: 2, status: 401, kind: 'access' }])
      expect(existsSync(join(folder, 'arbuz.json'))).toBe(false)
      const never = vi.fn(() => fetches)
      await expect(collectManualArbuz(never, folder, bids, signal, log, fakeClock(), resumed))
        .rejects.toThrow(/unresolved source access refusal/)
      expect(never).not.toHaveBeenCalled()
    } finally { rmSync(folder, { force: true, recursive: true }) }
  }, 20000)

  it('checkpoints before Ctrl+C and restarts the interrupted category from page one', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'arbuz-full-run-test-'))
    const log = vi.fn()
    const runtime = new AbortController()
    const budgets = manualArbuzBudgets(['1000', '100', '90'])
    const interruptedId = ARBUZ_FULL_SCOPE[1]!.id
    const checkpointedId = ARBUZ_FULL_SCOPE[0]!.id
    const stopped = context((id, page) => {
      if (id === interruptedId && page === 2) runtime.abort()
      return id === interruptedId ? frame(id, page, 41, rows(page === 1 ? 40 : 1, 40 * (page - 1))) :
        frame(id, page, 1, [item(id)])
    }, nodes)
    try {
      await expect(collectManualArbuz(() => stopped, folder, budgets, runtime.signal, log, fakeClock(), newRun)).rejects.toThrow()
      const p = read(join(folder, 'arbuz.partial.json'))
      expect(p.completed).toEqual([checkpointedId])
      expect(p.pending).toContain(interruptedId)
      expect(existsSync(join(folder, 'arbuz.json'))).toBe(false)
      const finish = context((id, page) => frame(id, page, 1, [item(id)]), nodes)
      const recovered = new AbortController()
      await collectManualArbuz(() => finish, folder, budgets, recovered.signal, log, fakeClock(), resumed)
      expect(finish.prepare).toHaveBeenCalledOnce()
      expect(finish.fetch).toHaveBeenCalledTimes(148)
      const [target] = finish.fetch.mock.calls[0]!
      expect(new URL(String(target)).pathname).toContain(interruptedId)
      expect(new URL(String(target)).searchParams.has('page')).toBe(false)
      expect(SourceFileSchema.parse(read(join(folder, 'arbuz.json'))).products).toHaveLength(149)
    } finally { rmSync(folder, { force: true, recursive: true }) }
  }, 20000)

  it('fails closed before publication on a full request cap or in-flight deadline', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'arbuz-full-run-test-'))
    const nodes = treeMarkup(ARBUZ_TREE_INVENTORY)
    const cap = manualArbuzBudgets(['149', '100', '90'])
    const log = vi.fn()
    try {
      const many = context((id, p) => frame(id, p, 41, rows(40)), nodes)
      await expect(collectManualArbuz(() => many, folder, cap, new AbortController().signal, log, fakeClock(), newRun))
        .rejects.toThrow()
      expect(many.fetch).toHaveBeenCalledOnce()
      expect(many.close).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/remaining request budget/))

      const deadline = new AbortController()
      const stalled = context(() => null, nodes)
      stalled.fetch.mockImplementation(async (_, init) => {
        const signal = init?.signal
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          deadline.abort(new Error('simulated deadline'))
        })
      })
      await expect(collectManualArbuz(() => stalled, folder, cap, deadline.signal, log, fakeClock(), resumed))
        .rejects.toThrow(/cancelled/)
      expect(stalled.fetch).toHaveBeenCalledOnce()
      expect(stalled.close).toHaveBeenCalledOnce()
      expect(existsSync(manualArbuzOutput(folder))).toBe(false)
    } finally { rmSync(folder, { force: true, recursive: true }) }
  })

  it('refuses the smoke file as full and refuses default output or unbounded manual options', async () => {
    const file = await runArbuz(() => context((id, p) => frame(id, p, 1, [item(id)])), [category, second], { limits }, quick())
    expect(() => assertArbuzCoverage(file, ARBUZ_FULL_SCOPE, true)).toThrow(/coverage/)
    expect(() => manualArbuzOutput(undefined)).toThrow(/isolated/)
    expect(() => manualArbuzOutput('data/sources')).toThrow(/isolated/)
    for (const args of [['148', '100', '90'], ['2001', '100', '90'], ['200', '201', '90'], ['200', '100', '121']]) {
      expect(() => manualArbuzBudgets(args)).toThrow(/invalid/)
    }
  })
})
