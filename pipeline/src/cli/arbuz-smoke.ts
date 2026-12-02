import { runArbuz, type ArbuzPageSample } from '../scrape/stores/arbuz/index.js'
import { ARBUZ_SCOPE } from '../scrape/stores/arbuz/scope.js'
import { createArbuzBrowserGuest } from '../scrape/stores/arbuz/guest.js'

if (process.env.CI || process.argv.length !== 3 || process.argv[2] !== '--live') {
  console.error('Arbuz: limited manual smoke requires --live outside CI')
  process.exit(2)
}

const guest = createArbuzBrowserGuest(2)
const pages: ArbuzPageSample[] = []
const diagnostics: string[] = []
let result = 'FAIL'
const limits = { concurrency: 1, rps: 0.45, maxConcurrency: 1, maxRps: 0.45 }
try {
  const file = await runArbuz(() => guest, ARBUZ_SCOPE, {
    limits, verificationOnly: true, onPage: page => pages.push(page),
  }, { env: {}, signal: AbortSignal.timeout(45_000), log: message => diagnostics.push(message) })
  const stats = guest.stats()
  const [first, second] = stats.catalogStartOffsetsMs
  if (file.errorCount === 0 && pages.length === 2 && stats.city === 'Almaty' && stats.closed &&
      stats.catalogRequests === 2 && stats.catalogStatuses.length === 2 &&
      first !== undefined && second !== undefined && second - first >= 2000 &&
      pages.every(page => page.available > 0) && stats.catalogStatuses.every(code => code === 200)) result = 'PASS'
} catch (error) {
  diagnostics.push(error instanceof Error ? error.message : 'Arbuz: smoke failed')
}
console.log(JSON.stringify({ result, ...guest.stats(), pages, diagnostics }))
process.exitCode = result === 'PASS' ? 0 : 1
