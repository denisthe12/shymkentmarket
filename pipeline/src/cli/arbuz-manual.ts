import { createArbuzBrowserGuest } from '../scrape/stores/arbuz/guest.js'
import { collectManualArbuz, manualArbuzBudgets } from '../scrape/stores/arbuz/manual.js'

const [mode, ...args] = process.argv.slice(2)
const resume = mode === '--manual-resume'
if (process.env.CI || (!resume && mode !== '--manual-full')) {
  console.error('Arbuz: use the isolated manual runner outside CI')
  process.exit(2)
}

const cancelled = new AbortController()
const interrupt = () => cancelled.abort(new Error('Arbuz: interrupted'))
const terminate = () => cancelled.abort(new Error('Arbuz: terminated'))
process.on('SIGINT', interrupt)
process.on('SIGTERM', terminate)
try {
  const budgets = manualArbuzBudgets(args, resume)
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new Error('Arbuz: wall time exhausted')), budgets.minutes * 60_000)
  const guest = createArbuzBrowserGuest(budgets.maxRequests)
  const signal = AbortSignal.any([cancelled.signal, deadline.signal])
  try {
    await collectManualArbuz(() => guest, process.env.SOURCES_DIR, budgets, signal, console.log, undefined, {
      head: process.env.ARBUZ_RUN_HEAD ?? '', resume,
    })
  } catch (error) {
    const stats = guest.stats()
    const failure = signal.aborted ? signal.reason : error
    console.error(`Arbuz: ${failure instanceof Error ? failure.message : 'manual run failed'}; ` +
      `bootstrap=${stats.bootstrapStop ?? 'none'} bootstrapRequests=${stats.bootstrapRequests} ` +
      `catalogRequests=${stats.catalogRequests} recoveryRequests=${stats.recoveryRequests ?? 0} closed=${stats.closed}`)
    process.exitCode = 1
  } finally {
    clearTimeout(timer)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Arbuz: invalid manual options')
  process.exitCode = 2
} finally {
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', terminate)
}
