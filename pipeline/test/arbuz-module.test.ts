import { mkdtempSync, readFileSync, statSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { acceptScrape } from '../src/scrape/accept.js'
import { runArbuz } from '../src/scrape/stores/arbuz/index.js'
import { ARBUZ_SCOPE, assertArbuzCoverage, assertArbuzScope } from '../src/scrape/stores/arbuz/scope.js'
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
const limits = { concurrency: 2, maxConcurrency: 2, rps: 20, maxRps: 20 }
const quiet = { env: {}, log: () => {} }

function context(build: (id: string, page: number) => unknown | Promise<unknown>, nodes: unknown = tree) {
  return {
    prepare: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    catalogueHtml: () => html(nodes),
    fetch: vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input))
      return Response.json(await build(url.pathname.split('/').at(-1)!, Number(url.searchParams.get('page') ?? 1)))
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

  it.each([false, true])('deduplicates across categories deterministically if the first task is slow (%s)', async slow => {
    const ctx = context(async (id, p) => {
      if ((id === category.id) === slow) await new Promise(resolve => setTimeout(resolve, 150))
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
    expect(ctx.fetch.mock.calls.filter(([url]) => String(url).includes('/19986?'))).toHaveLength(2)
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
    const file = await runArbuz(() => ctx, ARBUZ_SCOPE, { verificationOnly: true, limits }, quiet)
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
      expect(() => acceptScrape(path, { ...file, products: file.products.slice(0, 5) }, coverage)).toThrow(/drop above/)
      expect(readFileSync(path)).toEqual(saved)
      expect(statSync(path).mtimeMs).toBe(savedAt)
      expect(existsSync(path + '.tmp')).toBe(false)
      const cli = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/cli/scrape.ts'), 'ARBUZ', '--accept-drop'], {
        env: { PATH: process.env.PATH, SOURCES_DIR: dir, DOTENV_CONFIG_PATH: join(dir, 'absent') }, encoding: 'utf8',
      })
      expect(cli.status).toBe(1)
      expect(cli.stderr).toMatch(/full catalogue scope must be confirmed/)
      expect(readFileSync(path)).toEqual(saved)
      expect(statSync(path).mtimeMs).toBe(savedAt)
      const updated = { ...file, products: file.products.map(p => ({ ...p, price: 200 })) }
      acceptScrape(path, updated, coverage)
      expect(SourceFileSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).products[0]?.price).toBe(200)
      expect(existsSync(path + '.tmp')).toBe(false)
    } finally { rmSync(dir, { force: true, recursive: true }) }
  })
})
