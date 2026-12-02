import type { SourceFile, SourceProduct } from '../../../types.js'
import type { ArbuzCategory } from './tree.js'

export type ArbuzScopeEntry = Pick<ArbuzCategory, 'id' | 'path'>

// Scope in priority order. The limited verification scope is not a publishable catalogue.
export const ARBUZ_SCOPE = [
  { id: '19986', path: ['Молоко, сыр и яйца', 'Молоко, сливки'] },
] as const satisfies readonly ArbuzScopeEntry[]

export const ARBUZ_FULL_SCOPE_CONFIRMED: boolean = false

export function assertArbuzFullScope(confirmed = ARBUZ_FULL_SCOPE_CONFIRMED): void {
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

export function assertArbuzCoverage(file: SourceFile, scope: readonly ArbuzScopeEntry[], confirmed: boolean): void {
  assertArbuzFullScope(confirmed)
  if (!scope.length || new Set(scope.map(category => category.id)).size !== scope.length ||
      file.storeCode !== 'ARBUZ' || file.city !== 'Almaty' || file.errorCount !== 0 ||
      !file.products.length || file.sourceStats.categories !== scope.length || file.sourceStats.aborted !== false ||
      file.sourceStats.recounted !== 0) {
    throw new Error('Arbuz: incomplete catalogue coverage')
  }
  for (const { id } of scope) {
    const seen = file.sourceStats[`cat.${id}.seen`]
    const total = file.sourceStats[`cat.${id}.total`]
    if (typeof total !== 'number' || total < 0 || !Number.isSafeInteger(total) || seen !== total) {
      throw new Error('Arbuz: incomplete category coverage')
    }
  }
}
