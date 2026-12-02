import type { RunOptions, StoreModule } from '../../core/index.js'
import { runStore } from '../../core/index.js'
import type { StoreLimits } from '../../core/limits.js'
import { assertArbuzScope, resolveArbuzProductPath, type ArbuzScopeEntry } from './scope.js'
import { parseArbuzTree, type ArbuzCategory } from './tree.js'
import { readArbuzCatalogPage, withArbuzSession, type ArbuzGuestContext } from './transport.js'

type Task = { category: string; page: number }
type Progress = { page: number; count: number; last: number; ids: Set<string> }

export type ArbuzPageSample = {
  category: string; page: number; count: number; last: number; next?: number | null; seen: number; available: number
}

type CatalogueOptions = {
  limits: StoreLimits
  verificationOnly?: boolean
  onPage?: (page: ArbuzPageSample) => void
}

const PAGE_SIZE = 40
const MAX_PAGES = 100

export function createArbuzModule(
  scope: readonly ArbuzScopeEntry[], tree: readonly ArbuzCategory[], signal: AbortSignal, options: CatalogueOptions,
): StoreModule<Task> {
  assertArbuzScope(scope, tree)
  const byId = new Map(scope.map(category => [category.id, category]))
  const progress = new Map<string, Progress>()
  return {
    storeCode: 'ARBUZ', city: 'Almaty', limits: options.limits,
    seeds: () => scope.map(({ id }) => ({ category: id, page: 1 })),
    describe: task => `Arbuz category ${task.category} page ${task.page}`,
    async handle(task, _, http) {
      const category = byId.get(task.category)
      if (!category || task.page > MAX_PAGES) throw new Error('Arbuz: task outside scope or page limit')
      const result = await readArbuzCatalogPage(http, category.id, task.page, category.path, signal)
      const page = result.page
      if (result.categoryId !== category.id || !page || page.current !== task.page || page.limit !== PAGE_SIZE) {
        throw new Error('Arbuz: unexpected category or page metadata')
      }
      const { count, last, current, next } = page
      const expectedLast = Math.ceil(count / PAGE_SIZE)
      if ((last !== expectedLast && !(count === 0 && last === 1)) || last > MAX_PAGES ||
          current > Math.max(1, last) || result.rows.length !== Math.min(PAGE_SIZE, count - (current - 1) * PAGE_SIZE)) {
        throw new Error('Arbuz: inconsistent catalogue totals or page limit')
      }
      const hasMore = current < last
      if (hasMore && next !== current + 1) throw new Error('Arbuz: invalid next page')
      // The API's final-page sentinel has not been observed. Never follow it.
      if (!hasMore && typeof next === 'number' && next !== 0 && next !== current) {
        throw new Error('Arbuz: unexpected next on final page')
      }
      const state = progress.get(category.id) ?? { page: 0, count, last, ids: new Set<string>() }
      if (state.page + 1 !== current || state.count !== count || state.last !== last) {
        throw new Error('Arbuz: unstable catalogue pagination')
      }
      const products = []
      for (const row of result.rows) {
        const id = row.kind === 'product' ? row.product.sourceProductId : row.sourceProductId
        if (state.ids.has(id)) throw new Error('Arbuz: repeated product in category')
        state.ids.add(id)
        if (row.kind === 'product') products.push(resolveArbuzProductPath(row.product, category, tree))
      }
      state.page = current
      progress.set(category.id, state)
      options.onPage?.({ category: category.id, page: current, count, last, next, seen: result.rows.length, available: products.length })
      return {
        products,
        seen: result.rows.length,
        total: options.verificationOnly ? undefined : count,
        next: hasMore && (!options.verificationOnly || current < 2) ? [{ category: category.id, page: current + 1 }] : [],
      }
    },
  }
}

type CatalogueGuest = ArbuzGuestContext & { catalogueHtml(): string }

export async function runArbuz(
  create: () => CatalogueGuest, scope: readonly ArbuzScopeEntry[], options: CatalogueOptions,
  run: Pick<RunOptions, 'env' | 'log' | 'clock'> & { signal?: AbortSignal } = {},
) {
  let provider: CatalogueGuest
  return withArbuzSession(() => { provider = create(); return provider }, ({ signal, transport }) => {
    const tree = parseArbuzTree(provider.catalogueHtml())
    const module = createArbuzModule(scope, tree, signal, options)
    return runStore(module, {
      ...run, ...transport, recount: false,
      http: { ...transport.http, ...(options.verificationOnly ? { retries: 0 } : {}) },
    })
  }, { signal: run.signal })
}
