import { createHash } from 'node:crypto'
import { z } from 'zod'
import { SourceFileSchema, type SourceFile, type SourceProduct } from '../../../types.js'
import { assertArbuzCoverage } from './scope.js'
import { ARBUZ_FULL_SCOPE, ARBUZ_TREE_INVENTORY } from './scope.inventory.js'
import type { ArbuzCategory } from './tree.js'

const rows = [
  ['225178', 56, ['vegetables']], ['225176', 58, ['vegetables']], ['225177', 46, ['vegetables']],
  ['19986', 234, ['milk', 'dairy']], ['225446', 310, ['dairy']], ['20160', 341, ['dairy']],
  ['225245', 129, ['eggs', 'dairy']], ['20118', 76, ['bread']], ['225452', 48, ['bread']],
  ['19907', 81, ['meat']], ['225173', 89, ['meat']], ['225175', 133, ['fish']], ['225174', 95, ['fish']],
  ['224399', 166, ['groats']], ['224398', 172, ['groats']], ['225181', 215, ['groats']],
  ['225448', 59, ['oil']], ['224402', 348, ['sugar', 'salt']], ['225447', 218, ['tea-coffee']],
] as const

export const ARBUZ_SZPT_CITY = 'Almaty'
export const ARBUZ_SZPT_SCOPE = rows.map(([id, historicalAvailable, slugs]) => {
  const entry = ARBUZ_FULL_SCOPE.find(node => node.id === id)
  if (!entry?.parentId) throw new Error(`Arbuz: missing historical leaf ${id}`)
  return { ...entry, slugs, historicalAvailable, minimum: Math.ceil(historicalAvailable / 2) }
})
const selected = new Set<string>(ARBUZ_SZPT_SCOPE.map(({ id }) => id))
const parents = new Set(ARBUZ_SZPT_SCOPE.map(({ parentId }) => parentId))
export const ARBUZ_SZPT_EXCLUDED = ARBUZ_FULL_SCOPE.filter(({ id }) => !selected.has(id))
export const ARBUZ_SZPT_IDENTITY = JSON.stringify({
  mode: 'arbuz-szpt', normalization: 1, city: ARBUZ_SZPT_CITY, plan: ARBUZ_SZPT_SCOPE,
})

// Owner approved the exact Almaty SZPT plan from cd120249fd7e in B0.
const APPROVED_SZPT_IDENTITY_SHA256 = 'be6223ba75d030ff0a63e2f7a12662d8e3a8f10bc599114714e884d62bdb7569'

export function assertArbuzSzptLiveApproved(identity = ARBUZ_SZPT_IDENTITY): void {
  if (createHash('sha256').update(identity).digest('hex') !== APPROVED_SZPT_IDENTITY_SHA256) {
    throw new Error('Arbuz: SZPT scope is outside the approved Almaty identity')
  }
}

const key = (node: ArbuzCategory) => JSON.stringify([node.id, node.parentId, node.path])
const inventory = new Set(ARBUZ_TREE_INVENTORY.map(key))
const excluded = new Set(ARBUZ_SZPT_EXCLUDED.map(({ id }) => id))

export function checkedArbuzSzptScope(tree: readonly ArbuzCategory[], log: (message: string) => void) {
  const groups = new Map<string, ArbuzCategory[]>()
  const parentsInTree = new Set(tree.map(node => node.parentId))
  for (const node of tree) {
    const group = groups.get(node.id) ?? []
    group.push(node)
    groups.set(node.id, group)
  }
  for (const leaf of ARBUZ_SZPT_SCOPE) {
    const canonical = groups.get(leaf.id) ?? []
    const expected = key(leaf)
    if (canonical.filter(node => key(node) === expected).length !== 1 ||
        canonical.some(node => !inventory.has(key(node))) ||
        new Set(canonical.map(key)).size !== canonical.length ||
        tree.filter(node => JSON.stringify(node.path) === JSON.stringify(leaf.path)).length !== 1 ||
        parentsInTree.has(leaf.id)) throw new Error(`Arbuz: selected leaf missing, moved, ambiguous or no longer a leaf: ${leaf.id}`)
  }
  const paths = new Map(tree.map(node => [JSON.stringify(node.path), node]))
  const unknown = tree.filter(node => !parentsInTree.has(node.id) && !inventory.has(key(node)) &&
    !excluded.has(node.id) && node.path.some((_, i) =>
      parents.has(paths.get(JSON.stringify(node.path.slice(0, i)))?.id ?? null)))
  for (const node of unknown) log(`Arbuz: unknown leaf ${node.id} ${JSON.stringify(node.path)}`)
  const current = new Set(tree.map(key))
  const outside = tree.filter(node => !inventory.has(key(node)) && !unknown.includes(node)).length
  const removed = [...inventory].filter(node => !current.has(node)).length
  if (outside || removed) log(`Arbuz: informational tree changes outside selected leaves: added/changed=${outside} removed=${removed}`)
  const unknownIds = new Set(unknown.map(({ id }) => id))
  const knownParentIds = new Set(ARBUZ_TREE_INVENTORY.map(node => node.parentId))
  return {
    unknownLeaves: [...unknownIds],
    allows: (id: string) => selected.has(id),
    classify(product: SourceProduct, category: string): SourceProduct | 'excluded' | { unknown: string } {
      const { catalogId, parentCatalogId, barcode } = product.rawPayload
      for (const candidate of [catalogId, parentCatalogId]) {
        if (typeof candidate === 'string' && unknownIds.has(candidate)) return { unknown: candidate }
      }
      if (typeof catalogId === 'string' && excluded.has(catalogId) && !knownParentIds.has(catalogId) &&
          catalogId !== parentCatalogId) return 'excluded'
      // The storefront tree omits internal catalogue IDs. A response from a verified
      // leaf is membership evidence even when the product has another internal parent.
      return { ...product, rawPayload: { ...product.rawPayload, categoryId: category,
        barcode: typeof barcode === 'string' && /^\d{13}$/.test(barcode) ? barcode : null } }
    },
  }
}

const count = z.number().int().nonnegative()
const leafId = z.string().regex(/^[1-9]\d*$/)
export const SzptCategoryLedger = z.strictObject({
  unavailable: count, invalidKg: count, excluded: count, unknown: z.record(leafId, count),
  drift: z.array(leafId),
})
export type SzptCategoryLedger = z.infer<typeof SzptCategoryLedger>

export function assertArbuzSzptDrift(skipped: number, available: number, unmeasured: string): void {
  if (!Number.isSafeInteger(skipped) || skipped < 0 || !Number.isSafeInteger(available) ||
      available <= 0 || skipped * 10 > available) throw new Error('Arbuz: unknownLeafProducts above 10% or missing counts')
  if (unmeasured) throw new Error(`Arbuz: unknown_count_unavailable ${unmeasured}`)
}

export function assertArbuzSzptCoverage(file: SourceFile, identityHash: string): void {
  SourceFileSchema.parse(file)
  assertArbuzCoverage(file, ARBUZ_SZPT_SCOPE, true, true, true)
  if (file.city !== ARBUZ_SZPT_CITY || file.sourceStats.scopeSha256 !== identityHash ||
      file.sourceStats.scopeMode !== 'arbuz-szpt' ||
      file.products.some(product => !selected.has(String(product.rawPayload.categoryId)))) {
    throw new Error('Arbuz: incompatible SZPT snapshot')
  }
  const stats = file.sourceStats
  const stat = (key: string) => count.parse(stats[key])
  let invalidKg = 0, excluded = 0, unknown = 0, unavailable = 0
  for (const { id, minimum } of ARBUZ_SZPT_SCOPE) {
    const prefix = `cat.${id}.`
    if (stat(prefix + 'available') < minimum) throw new Error(`Arbuz: SZPT leaf below minimum: ${id}`)
    const kg = stat(prefix + 'invalidKg')
    const omitted = stat(prefix + 'excluded')
    const fresh = stat(prefix + 'unknownLeafProducts')
    if (stat(prefix + 'filtered') !== kg + omitted + fresh) throw new Error('Arbuz: inconsistent SZPT category filters')
    invalidKg += kg
    excluded += omitted
    unknown += fresh
    unavailable += stat(prefix + 'unavailable')
  }
  const before = stat('availableBeforeFilter')
  if (stat('invalidKg') !== invalidKg || stat('excluded') !== excluded || stat('unavailable') !== unavailable ||
      stat('unknownLeafProducts') !== unknown || before !== stat('available') + invalidKg + excluded + unknown) {
    throw new Error('Arbuz: inconsistent SZPT totals')
  }
  assertArbuzSzptDrift(unknown, before, z.string().parse(stats.unknown_count_unavailable))
}

export function assertArbuzSzptPublication(file: SourceFile, verifiedSlugs: ReadonlySet<string>): void {
  if (file.city !== ARBUZ_SZPT_CITY) throw new Error('Arbuz: unexpected price origin for the Almaty storefront')
  const required = new Set(ARBUZ_SZPT_SCOPE.flatMap(({ slugs }) => [...slugs]))
  if ([...required].some(slug => !verifiedSlugs.has(slug))) {
    throw new Error('Arbuz: actual publication slug coverage is unverified')
  }
}
