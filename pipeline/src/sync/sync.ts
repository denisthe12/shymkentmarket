import { buildBundle, type Bundle } from '../agent/bundle.js'
import type { Attributes, ClassifiedProduct } from '../agent/classify.js'
import type { Cluster } from '../agent/match.js'
import type { CategorySlug } from '../agent/taxonomy.js'
import { extractFat, extractSize } from '../agent/units.js'
import { resolveCategory, type Dictionary } from '../mapping/dictionary.js'
import { isolateForPublish } from '../mapping/publish.js'
import { filterClustersByScope } from '../mapping/scope.js'
import type { SourceFile, StoreCode } from '../types.js'

export type Unmapped = { storeCode: StoreCode; sourceProductId: string; name: string; price: number
  sourceCategoryPath: string[]; guessedCategory: CategorySlug }

/** Доля товаров Arbuz без утверждённой карточки, выше которой sync не публикует (словарь не от той сети, сломанный формат id) */
export const ARBUZ_SKIP_LIMIT = 0.2

/** Превышен порог пропуска Arbuz; несёт список и счётчики, чтобы CLI записал их до падения (они нужны для PR со словарём) */
export class ArbuzSkipLimitError extends Error {
  constructor(message: string, readonly unmapped: Unmapped[], readonly skippedUnmapped: Partial<Record<StoreCode, number>>) {
    super(message)
    this.name = 'ArbuzSkipLimitError'
  }
}

export function assertFresh(files: SourceFile[], required: StoreCode[], now: Date, maxAgeHours: number): void {
  for (const store of required) {
    const file = files.find((f) => f.storeCode === store)
    if (!file) throw new Error(`${store}: source file missing — run pnpm scrape:${store.toLowerCase().replace('_', '')}`)
    const ageHours = (now.getTime() - Date.parse(file.capturedAt)) / 3_600_000
    if (ageHours > maxAgeHours) throw new Error(`${store}: source file is stale (${Math.round(ageHours)} h old)`)
  }
}

/** scope — какие категории публикуем; без него публикуется всё, что есть в словаре */
export function buildSyncBundle(files: SourceFile[], dict: Dictionary, generatedAt: string, scope?: Set<CategorySlug>): { bundle: Bundle; unmapped: Unmapped[]; skippedUnmapped: Partial<Record<StoreCode, number>> } {
  const known = new Map<string, ClassifiedProduct[]>()
  const clusters: Cluster[] = []
  const unmapped: Unmapped[] = []
  const skippedUnmapped: Partial<Record<StoreCode, number>> = {}
  for (const file of files) {
    if (file.storeCode === 'ARBUZ') skippedUnmapped.ARBUZ = 0
    for (const product of file.products) {
      const { key, card, category: resolved } = resolveCategory(dict, file.storeCode, product)
      if (file.storeCode === 'ARBUZ' && (!key || !card || card.review !== 'approved')) {
        // Новый товар Arbuz без утверждённой карточки не публикуется (ни как pending), но и не роняет sync целиком
        unmapped.push({ storeCode: file.storeCode, sourceProductId: product.sourceProductId, name: product.name,
          price: product.price, sourceCategoryPath: product.sourceCategoryPath, guessedCategory: resolved })
        skippedUnmapped.ARBUZ = (skippedUnmapped.ARBUZ ?? 0) + 1
        continue
      }
      if (key && card) {
        // Все участники несут данные карточки из словаря → buildBundle выдаст то же название/бренд/атрибуты
        known.set(key, [...(known.get(key) ?? []), { storeCode: file.storeCode, product, category: resolved,
          productType: 'dictionary', brand: card.brand, attributes: card.attributes as Attributes, displayName: card.name, flags: [] }])
        continue
      }
      if (scope && !scope.has(resolved)) continue
      const fat = extractFat(product.name)
      unmapped.push({ storeCode: file.storeCode, sourceProductId: product.sourceProductId, name: product.name,
        price: product.price, sourceCategoryPath: product.sourceCategoryPath, guessedCategory: resolved })
      clusters.push({ method: 'deterministic', confidence: 1, review: 'pending', members: [{ storeCode: file.storeCode, product,
        category: resolved, productType: 'unmapped', brand: product.brand,
        attributes: { ...extractSize(product.name), ...(fat !== null ? { fatPercent: fat } : {}) }, displayName: product.name, flags: ['unmapped'] }] })
    }
  }
  const arbuzFile = files.find((f) => f.storeCode === 'ARBUZ')
  const skipped = skippedUnmapped.ARBUZ ?? 0
  if (arbuzFile && arbuzFile.products.length > 0 && skipped / arbuzFile.products.length > ARBUZ_SKIP_LIMIT) {
    throw new ArbuzSkipLimitError(`ARBUZ: skipped ${skipped} of ${arbuzFile.products.length} products without approved dictionary mapping (limit ${ARBUZ_SKIP_LIMIT * 100}%)`, unmapped, skippedUnmapped)
  }
  for (const key of [...known.keys()].sort()) {
    const card = dict.canonicals[key]!
    clusters.push({ members: known.get(key)!, method: card.method, confidence: card.confidence, review: card.review })
  }
  const sources = files.map(({ products: _products, ...meta }) => meta)
  return { bundle: buildBundle(isolateForPublish(scope ? filterClustersByScope(clusters, scope) : clusters), sources, generatedAt), unmapped, skippedUnmapped }
}
