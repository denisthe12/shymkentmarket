import type { SourceFile, SourceProduct } from '../../../types.js'
import { ARBUZ_FULL_SCOPE, ARBUZ_TREE_INVENTORY } from './scope.inventory.js'
import type { ArbuzCategory } from './tree.js'

export type ArbuzScopeEntry = Pick<ArbuzCategory, 'id' | 'path'>

// Scope in priority order. The limited verification scope is not a publishable catalogue.
export const ARBUZ_SCOPE = [
  { id: '19986', path: ['Молоко, сыр и яйца', 'Молоко, сливки'] },
] as const satisfies readonly ArbuzScopeEntry[]

export function assertArbuzFullScope(confirmed: boolean): void {
  if (!confirmed) throw new Error('Arbuz: full catalogue scope must be confirmed in PART_04')
}

const samePath = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((part, i) => part === b[i])

export function assertArbuzScope(scope: readonly ArbuzScopeEntry[], tree: readonly ArbuzCategory[]): void {
  if (!scope.length || new Set(scope.map(category => category.id)).size !== scope.length) {
    throw new Error('Arbuz: empty or repeated scope')
  }
  for (const category of scope) {
    if (!category.path.length) throw new Error('Arbuz: empty scope path')
    const matches = tree.filter(node => samePath(node.path, category.path))
    if (!matches.length || matches.some(node => node.id !== category.id)) {
      throw new Error('Arbuz: scope path missing or ambiguous')
    }
  }
}

function inventoryKey({ id, parentId, path }: ArbuzCategory): string {
  return JSON.stringify([id, parentId, ...path])
}

export function checkedArbuzFullScope(tree: readonly ArbuzCategory[]): readonly ArbuzScopeEntry[] {
  assertArbuzScope(ARBUZ_FULL_SCOPE, tree)
  const expected = new Set(ARBUZ_TREE_INVENTORY.map(inventoryKey))
  const actual = new Set(tree.map(inventoryKey))
  if (actual.size !== tree.length || expected.size !== ARBUZ_TREE_INVENTORY.length ||
      expected.size !== actual.size || [...actual].some(key => !expected.has(key))) {
    throw new Error('Arbuz: storefront scope drift (added, missing, changed or repeated category path)')
  }
  if (new Set(tree.map(node => node.id)).size !== ARBUZ_FULL_SCOPE.length) {
    throw new Error('Arbuz: inventory does not cover every storefront category ID')
  }
  return ARBUZ_FULL_SCOPE
}

export function resolveArbuzProductPath(
  product: SourceProduct, category: ArbuzScopeEntry, tree: readonly ArbuzCategory[],
): SourceProduct {
  const { catalogId, parentCatalogId } = product.rawPayload
  const descendants = tree.filter(node => node.id === catalogId &&
    (parentCatalogId === undefined || node.parentId === parentCatalogId) &&
    node.path.length > category.path.length && category.path.every((part, i) => node.path[i] === part))
  const first = descendants[0]
  if (!first) return product
  if (descendants.some(node => !samePath(first.path, node.path))) throw new Error('Arbuz: ambiguous product category')
  return { ...product, sourceCategoryPath: [...first.path] }
}

export function assertArbuzCoverage(file: SourceFile, scope: readonly ArbuzScopeEntry[], confirmed: boolean, allowRetries = false, countExcluded = false): void {
  assertArbuzFullScope(confirmed)
  const retries = file.sourceStats.retries
  if (!scope.length || new Set(scope.map(category => category.id)).size !== scope.length ||
      file.storeCode !== 'ARBUZ' || file.city !== 'Almaty' || file.errorCount !== 0 ||
      !file.products.length || file.sourceStats.categories !== scope.length || file.sourceStats.aborted !== false ||
      file.sourceStats.recounted !== 0 || typeof retries !== 'number' || !Number.isSafeInteger(retries) || retries < 0 || (!allowRetries && retries !== 0) || file.sourceStats.skipped !== 0) {
    throw new Error('Arbuz: incomplete catalogue coverage')
  }
  let available = 0
  let requests = 0
  for (const { id } of scope) {
    const seen = file.sourceStats[`cat.${id}.seen`]
    const total = file.sourceStats[`cat.${id}.total`]
    const ready = file.sourceStats[`cat.${id}.available`]
    const missing = file.sourceStats[`cat.${id}.unavailable`]
    const pages = file.sourceStats[`cat.${id}.pages`]
    const filtered = countExcluded ? file.sourceStats[`cat.${id}.filtered`] : 0
    if (typeof filtered !== 'number' || !Number.isSafeInteger(filtered) || filtered < 0 ||
        typeof total !== 'number' || total < 0 || !Number.isSafeInteger(total) || seen !== total ||
        typeof ready !== 'number' || ready < 0 || !Number.isSafeInteger(ready) || missing !== total - ready - filtered ||
        ready > total || pages !== Math.max(1, Math.ceil(total / 40))) {
      throw new Error('Arbuz: incomplete category coverage')
    }
    available += ready
    requests += pages
  }
  if (file.sourceStats.requests !== requests + retries || file.sourceStats.tasks !== requests ||
      file.sourceStats.available !== available || available < file.products.length ||
      file.sourceStats.duplicates !== available - file.products.length ||
      new Set(file.products.map(product => product.sourceProductId)).size !== file.products.length) {
    throw new Error('Arbuz: inconsistent availability or duplicate totals')
  }
}
