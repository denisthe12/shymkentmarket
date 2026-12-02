import type { SourceProduct } from '../../../types.js'
import type { RunOptions, StoreModule } from '../../core/index.js'
import { HttpError, runStore, type HttpClient } from '../../core/index.js'
import type { StoreLimits } from '../../core/limits.js'
import { assertArbuzScope, resolveArbuzProductPath, type ArbuzScopeEntry } from './scope.js'
import { parseArbuzTree, type ArbuzCategory } from './tree.js'
import { ArbuzParseError } from './parse.js'
import { ArbuzAccessError, matchesArbuzCategory, readArbuzCatalogPage, withArbuzSession, type ArbuzGuestContext } from './transport.js'

import type { checkedArbuzSzptScope, SzptCategoryLedger } from './szpt.js'

type Task = { category: string; page: number }
type Progress = { page: number; count: number; last: number; ids: Map<string, number> }
class ArbuzDuplicateProductError extends Error {
  constructor(id: string, firstPage: number) {
    super(`Arbuz: repeated product in category (id=${/^\d{1,16}$/.test(id) ? id : '[redacted]'}, firstPage=${firstPage})`)
  }
}

export type ArbuzCompletedCategory = {
  id: string; seen: number; total: number; pages: number; attempts: number; products: SourceProduct[]; szpt?: SzptCategoryLedger
}
export type ArbuzCategoryFailure = { id: string; page: number; kind: 'local' | 'access' | 'global'; status?: number; retryAt?: number }

export function isArbuzAccessFailure(error: unknown): boolean {
  return error instanceof ArbuzAccessError ||
    (error instanceof HttpError && error.status !== null && [401, 403, 429].includes(error.status))
}

export type ArbuzPageSample = {
  category: string; page: number; count: number; last: number; next?: number | null; limit: number
  seen: number; available: number; unique: number; requests: number; elapsedMs: number
}

type CatalogueOptions = {
  limits: StoreLimits
  maxPages?: number
  maxRequests?: number
  szpt?: typeof checkedArbuzSzptScope
  manual?: {
    complete(category: ArbuzCompletedCategory): void
    failure(failure: ArbuzCategoryFailure): void
    log(message: string): void
  }
  onCategory?: (phase: 'start' | 'end', entry: ArbuzScopeEntry, position: number, total: number) => void
  onPage?: (page: ArbuzPageSample, products: readonly SourceProduct[]) => void
}

const PAGE_SIZE = 40
export const ARBUZ_LIMITS = { concurrency: 1, rps: 0.45, maxConcurrency: 1, maxRps: 0.45 }
const DEFAULT_PAGES = 100

function createArbuzModule(
  scope: readonly ArbuzScopeEntry[], tree: readonly ArbuzCategory[], signal: AbortSignal, options: CatalogueOptions,
  szpt?: ReturnType<typeof checkedArbuzSzptScope>,
) {
  assertArbuzScope(scope, tree)
  if (szpt && scope.some(({ id }) => !szpt.allows(id))) throw new Error('Arbuz: seed outside SZPT scope')
  const byId = new Map(scope.map(category => [category.id, category]))
  const positions = new Map(scope.map(({ id }, i) => [id, i + 1]))
  const progress = new Map<string, Progress>()
  const totals = new Map<string, { available: number; pages: number }>()
  const unique = new Set<string>()
  const started = performance.now()
  const maxPages = options.maxPages ?? DEFAULT_PAGES
  const maxRequests = options.maxRequests ?? Number.MAX_SAFE_INTEGER
  const categoryProducts: SourceProduct[] = []
  let categoryStartRequests = 0
  let ledger: SzptCategoryLedger | undefined
  const module: StoreModule<Task> = {
    storeCode: 'ARBUZ', city: 'Almaty', limits: options.limits,
    seeds: () => scope.map(({ id }) => ({ category: id, page: 1 })),
    describe: task => `Arbuz category ${task.category} page ${task.page}`,
    async handle(task, _, http) {
      try {
        return await handlePage(task, http)
      } catch (error) {
        if (!options.manual || signal.aborted) throw error
        const local = error instanceof ArbuzDuplicateProductError ||
          (error instanceof HttpError && error.status === 404) ||
          (error instanceof ArbuzParseError && error.row !== undefined)
        const status = error instanceof HttpError ? error.status : error instanceof ArbuzAccessError ? error.responseStatus : undefined
        options.manual.failure({ id: task.category, page: task.page,
          kind: local ? 'local' : isArbuzAccessFailure(error) ? 'access' : 'global',
          ...(status == null ? {} : { status }),
          ...(error instanceof HttpError && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}) })
        if (!local) throw error
        options.manual.log(`Skipped Arbuz category ${task.category} page ${task.page}: ${error.message}`)
        return {}
      }
    },
  }

  async function handlePage(task: Task, http: HttpClient) {
    const category = byId.get(task.category)
    const position = positions.get(task.category)
    if (!category || position === undefined || task.page > maxPages) {
      throw new Error('Arbuz: task outside scope or page limit')
    }
    signal.throwIfAborted()
    if (http.stats().requests >= maxRequests) throw new Error('Arbuz: catalogue request budget exhausted')
    if (task.page === 1) {
      categoryStartRequests = http.stats().requests
      categoryProducts.length = 0
      ledger = szpt && { unavailable: 0, invalidKg: 0, excluded: 0, unknown: {}, drift: szpt.unknownLeaves }
      options.onCategory?.('start', category, position, scope.length)
    }
    const result = await readArbuzCatalogPage(http, category.id, task.page, category.path, signal, Boolean(szpt))
    const page = result.page
    if (!matchesArbuzCategory(category.id, result.categoryId) || !page || page.current !== task.page || page.limit !== PAGE_SIZE) {
      throw new Error('Arbuz: unexpected category or page metadata')
    }
    const { count, last, current, next } = page
    const expectedLast = Math.ceil(count / PAGE_SIZE)
    if ((last !== expectedLast && !(count === 0 && last === 1)) || last > maxPages ||
        current > Math.max(1, last) || result.rows.length !== Math.min(PAGE_SIZE, count - (current - 1) * PAGE_SIZE)) {
      throw new Error('Arbuz: inconsistent catalogue totals or page limit')
    }
    if (current === 1 && http.stats().requests + Math.max(0, last - 1) + scope.length - position > maxRequests) {
      throw new Error(`Arbuz: category reports ${last} pages, exceeding remaining request budget with pending category seeds`)
    }
    const hasMore = current < last
    if (hasMore && next !== current + 1) throw new Error('Arbuz: invalid next page')
    // Terminal metadata is checked, but never enqueued.
    if (!hasMore && typeof next === 'number' && next !== 0 && next !== current) {
      throw new Error('Arbuz: unexpected next on final page')
    }
    const state = progress.get(category.id) ?? { page: 0, count, last, ids: new Map<string, number>() }
    if (state.page + 1 !== current || state.count !== count || state.last !== last) {
      throw new Error('Arbuz: unstable catalogue pagination')
    }
    const products = []
    for (const row of result.rows) {
      const id = row.kind === 'product' ? row.product.sourceProductId : row.sourceProductId
      const firstPage = state.ids.get(id)
      if (firstPage !== undefined) throw new ArbuzDuplicateProductError(id, firstPage)
      state.ids.set(id, current)
      if (row.kind !== 'product') {
        if (ledger) {
          if (row.kind === 'invalid-kg') ledger.invalidKg++
          else ledger.unavailable++
        }
        continue
      }
      if (!ledger || !szpt) {
        products.push(resolveArbuzProductPath(row.product, category, tree))
        continue
      }
      const result = szpt.classify(row.product, category.id)
      if (result === 'excluded') ledger.excluded++
      else if ('unknown' in result) ledger.unknown[result.unknown] = (ledger.unknown[result.unknown] ?? 0) + 1
      else products.push(result)
    }
    state.page = current
    progress.set(category.id, state)
    const previous = totals.get(category.id)?.available ?? 0
    totals.set(category.id, { available: previous + products.length, pages: current })
    for (const product of products) unique.add(product.sourceProductId)
    options.onPage?.({
      category: category.id, page: current, count, last, next, limit: page.limit,
      seen: result.rows.length, available: products.length, unique: unique.size,
      requests: http.stats().requests, elapsedMs: Math.round(performance.now() - started),
    }, products)
    if (options.manual) {
      categoryProducts.push(...products)
      if (!hasMore) {
        signal.throwIfAborted()
        options.manual.complete({ id: category.id, seen: state.ids.size, total: count, pages: current,
          attempts: http.stats().requests - categoryStartRequests, products: [...categoryProducts], ...(ledger && { szpt: ledger }) })
      }
    }
    if (!hasMore) options.onCategory?.('end', category, position, scope.length)
    return {
      products,
      seen: result.rows.length,
      total: count,
      next: hasMore ? [{ category: category.id, page: current + 1 }] : [],
    }
  }
  return { module, totals }
}

type CatalogueGuest = ArbuzGuestContext & { catalogueHtml(): string }

export async function runArbuz(
  create: () => CatalogueGuest, scope: readonly ArbuzScopeEntry[] | ((tree: readonly ArbuzCategory[]) => readonly ArbuzScopeEntry[]), options: CatalogueOptions,
  run: Pick<RunOptions, 'env' | 'log' | 'clock'> & { signal?: AbortSignal } = {},
) {
  let provider: CatalogueGuest
  return withArbuzSession(() => { provider = create(); return provider }, async ({ signal, transport }) => {
    const tree = parseArbuzTree(provider.catalogueHtml())
    const selected = typeof scope === 'function' ? scope(tree) : scope
    const { module, totals } = createArbuzModule(selected, tree, signal, options, options.szpt?.(tree, run.log ?? console.error))
    const file = await runStore(module, {
      ...run, ...transport, recount: false, followUpsFirst: true,
      http: { ...transport.http, retries: 0, ...(options.manual ? { retryDelaysMs: [5_000, 60_000], maxDelayMs: 120_000 } : {}) },
    })
    let available = 0
    for (const [id, count] of totals) {
      file.sourceStats[`cat.${id}.available`] = count.available
      file.sourceStats[`cat.${id}.unavailable`] = Number(file.sourceStats[`cat.${id}.seen`]) - count.available
      file.sourceStats[`cat.${id}.pages`] = count.pages
      available += count.available
    }
    file.sourceStats.available = available
    file.sourceStats.duplicates = available - file.products.length
    return file
  }, { signal: run.signal, maxRequests: options.maxRequests, recovery: Boolean(options.manual) })
}
