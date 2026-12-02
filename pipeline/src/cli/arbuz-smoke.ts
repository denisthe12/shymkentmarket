import { runArbuz, type ArbuzPageSample } from '../scrape/stores/arbuz/index.js'
import { ARBUZ_SCOPE } from '../scrape/stores/arbuz/scope.js'
import { createArbuzBrowserGuest } from '../scrape/stores/arbuz/guest.js'
import { z } from 'zod'

if (process.env.CI || process.argv.length !== 3 || process.argv[2] !== '--live') {
  console.error('Arbuz: limited manual smoke requires --live outside CI')
  process.exit(2)
}

const guest = createArbuzBrowserGuest(2)
const pages: ArbuzPageSample[] = []
const diagnostics: string[] = []
const PriceSample = z.object({
  id: z.union([z.string(), z.number().int().positive()]).transform(value => String(value).trim()),
  isAvailable: z.literal(true), isWeighted: z.boolean(),
  priceActual: z.number().int().positive(),
  pricePrevious: z.unknown(),
})
const WirePage = z.object({ data: z.object({ products: z.object({ data: z.array(z.unknown()) }) }) })
const samples: z.infer<typeof PriceSample>[][] = []
let pricesChecked = 0
let result = 'FAIL'
const limits = { concurrency: 1, rps: 0.45, maxConcurrency: 1, maxRps: 0.45 }
try {
  const file = await runArbuz(() => ({
    ...guest,
    async fetch(input, init) {
      const response = await guest.fetch(input, init)
      if (response.status === 200 && response.headers.get('content-type')?.startsWith('application/json')) {
        const read = WirePage.safeParse(await response.clone().json().catch(() => null))
        if (read.success) {
          const eligible = read.data.data.products.data.flatMap(row => {
            const parsed = PriceSample.safeParse(row)
            return parsed.success ? [parsed.data] : []
          })
          const base = eligible.slice(0, 3)
          for (const extra of [eligible.find(row => row.isWeighted), eligible.find(row =>
            typeof row.pricePrevious === 'number' && row.pricePrevious > row.priceActual)]) {
            if (extra && !base.includes(extra)) base.push(extra)
          }
          samples.push(base)
        }
      }
      return response
    },
  }), ARBUZ_SCOPE, {
    limits, verificationOnly: true, onPage: page => pages.push(page),
  }, { env: {}, signal: AbortSignal.timeout(45_000), log: message => diagnostics.push(message) })
  const stats = guest.stats()
  const [first, second] = stats.catalogStartOffsetsMs
  const products = new Map(file.products.map(product => [product.sourceProductId, product]))
  const pricesMatch = samples.length === 2 && samples.every(page => page.length > 0) && samples.flat().every(sample => {
    const product = products.get(sample.id)
    const previous = sample.pricePrevious
    const oldPrice = typeof previous === 'number' && Number.isInteger(previous) &&
      previous > sample.priceActual && previous <= 2_147_483_647 ? previous : null
    const match = product?.price === sample.priceActual && product.oldPrice === oldPrice &&
      product.rawPayload.priceUnit === (sample.isWeighted ? 'kg' : null)
    if (match) pricesChecked++
    return match
  })
  if (file.errorCount === 0 && pages.length === 2 && stats.city === 'Almaty' && stats.closed &&
      stats.catalogRequests === 2 && stats.catalogStatuses.length === 2 &&
      first !== undefined && second !== undefined && second - first >= 2000 &&
      pages.every(page => page.available > 0) && pricesMatch && products.size === file.products.length &&
      stats.catalogStatuses.every(code => code === 200)) result = 'PASS'
} catch (error) {
  diagnostics.push(error instanceof Error ? error.message : 'Arbuz: smoke failed')
}
console.log(JSON.stringify({ result, ...guest.stats(), pages, pricesChecked, diagnostics }))
process.exitCode = result === 'PASS' ? 0 : 1
