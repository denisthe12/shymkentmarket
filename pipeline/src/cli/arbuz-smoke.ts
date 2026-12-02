import { ARBUZ_LIMITS, runArbuz } from '../scrape/stores/arbuz/index.js'
import { ARBUZ_SCOPE, assertArbuzCoverage, type ArbuzScopeEntry } from '../scrape/stores/arbuz/scope.js'
import { createArbuzBrowserGuest } from '../scrape/stores/arbuz/guest.js'
import { z } from 'zod'

if (process.env.CI || process.argv.length !== 3 || process.argv[2] !== '--live-two-categories') {
  console.error('Arbuz: limited manual smoke requires --live-two-categories outside CI')
  process.exit(2)
}

const MAX_REQUESTS = 30
const started = performance.now()
const guest = createArbuzBrowserGuest(MAX_REQUESTS)
const diagnostics: string[] = []
const prices = new Map<string, { checked: number; weighted: number; promotional: number }>()
const PriceSample = z.object({
  id: z.union([z.string(), z.number().int().positive()]).transform(value => String(value).trim()),
  isAvailable: z.literal(true), measure: z.enum(['кг', 'шт']),
  priceActual: z.number().positive(),
  pricePrevious: z.unknown(),
})
const WirePage = z.object({ data: z.object({ products: z.object({ data: z.array(z.unknown()) }) }) })
let samples = new Map<string, z.infer<typeof PriceSample>>()
let selected: readonly ArbuzScopeEntry[] = []
let result = 'FAIL'
let totals: unknown
const emit = (data: unknown) => console.log(JSON.stringify(data))
try {
  const file = await runArbuz(() => ({
    ...guest,
    async fetch(input, init) {
      const response = await guest.fetch(input, init)
      samples = new Map()
      if (response.status === 200 && response.headers.get('content-type')?.startsWith('application/json')) {
        const read = WirePage.safeParse(await response.clone().json().catch(() => null))
        if (read.success) {
          for (const row of read.data.data.products.data) {
            const parsed = PriceSample.safeParse(row)
            if (parsed.success) samples.set(parsed.data.id, parsed.data)
          }
        }
      }
      return response
    },
  }), tree => {
    emit({ event: 'inventory', observedAt: new Date().toISOString(), city: 'Almaty', tree })
    const [first] = ARBUZ_SCOPE
    if (!first) throw new Error('Arbuz: first smoke category missing')
    const leaf = tree.find(node => node.id === '225444' && node.parentId === '225164' &&
      node.path.join('/') === 'Овощи, фрукты, зелень/Грибы')
    if (!leaf || tree.some(node => node.parentId === leaf.id)) {
      throw new Error('Arbuz: observed second smoke category missing or no longer a leaf')
    }
    selected = [first, leaf]
    return selected
  }, {
    limits: ARBUZ_LIMITS, maxPages: MAX_REQUESTS, maxRequests: MAX_REQUESTS,
    onCategory: (phase, entry, position, total) => emit({ event: phase, entry, position, total }),
    onPage(page, products) {
      const tally = prices.get(page.category) ?? { checked: 0, weighted: 0, promotional: 0 }
      const stats = guest.stats()
      emit({ event: 'page', ...page, unavailable: page.seen - page.available,
        status: stats.catalogStatuses.at(-1), requestStartMs: stats.catalogStartOffsetsMs.at(-1),
        terminal: page.page >= page.last })
      if (samples.size !== products.length) throw new Error('Arbuz: JSON price samples do not cover available products')
      for (const product of products) {
        const sample = samples.get(product.sourceProductId)
        const previous = sample?.pricePrevious
        const roundedPrevious = typeof previous === 'number' ? Math.round(previous) : NaN
        const oldPrice = roundedPrevious > product.price && roundedPrevious <= 2_147_483_647 ? roundedPrevious : null
        if (!sample || product.price !== Math.round(sample.priceActual) || product.oldPrice !== oldPrice ||
            product.rawPayload.priceUnit !== (sample.measure === 'кг' ? 'kg' : null)) {
          throw new Error('Arbuz: JSON price or unit mismatch')
        }
        tally.checked++
        if (sample.measure === 'кг') tally.weighted++
        if (oldPrice !== null) tally.promotional++
      }
      prices.set(page.category, tally)
    },
  }, { env: {}, signal: AbortSignal.timeout(175_000), log: message => diagnostics.push(message) })
  totals = { unique: file.products.length, errors: file.errorCount, ...file.sourceStats }
  assertArbuzCoverage(file, selected, true)
  const stats = guest.stats()
  const validIntervals = stats.catalogStartOffsetsMs.every((current, i, offsets) => i === 0 || current - offsets[i - 1]! >= 2000)
  if (!validIntervals || stats.city !== 'Almaty' || !stats.closed || stats.catalogRequests > MAX_REQUESTS ||
      stats.catalogStatuses.length !== file.sourceStats.requests || stats.catalogStatuses.some(code => code !== 200) ||
      Number(file.sourceStats[`cat.${selected[0]?.id}.pages`]) < 2 ||
      !selected.every(({ id }) => (prices.get(id)?.checked ?? 0) >= 3) ||
      new Set(file.products.map(product => product.sourceProductId)).size !== file.products.length || diagnostics.length) {
    throw new Error('Arbuz: smoke did not meet acceptance criteria')
  }
  result = 'PASS'
} catch (error) {
  diagnostics.push(error instanceof Error ? error.message : 'Arbuz: smoke failed')
}
emit({ event: 'summary', result, ...guest.stats(), elapsedMs: Math.round(performance.now() - started),
  totals, prices: Object.fromEntries(prices), diagnostics })
process.exitCode = result === 'PASS' ? 0 : 1
