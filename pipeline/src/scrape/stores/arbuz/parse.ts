import { z } from 'zod'
import { SourceProductSchema, type SourceProduct } from '../../../types.js'

export type ArbuzProductResult =
  | { kind: 'product'; product: SourceProduct }
  | { kind: 'unavailable' | 'invalid-kg'; sourceProductId: string }

export class ArbuzParseError extends Error {
  constructor(readonly field: string, readonly row?: number, readonly unitDetails?: string) {
    super(`Arbuz: invalid ${field}${row === undefined ? '' : ` at product row ${row + 1}`}` +
      (unitDetails === undefined ? '' : ` (${unitDetails})`))
    this.name = 'ArbuzParseError'
  }
}

const ObjectSchema = z.record(z.string(), z.unknown())
const IdSchema = z.union([
  z.string().trim().min(1),
  z.number().int().positive().transform(String),
])
// Arbuz can publish decimal tenge. The output contract stores whole tenge.
const MoneySchema = z.number().positive().transform(Math.round).pipe(SourceProductSchema.shape.price)
const NameSchema = SourceProductSchema.shape.name
const BrandSchema = z.string().trim().nullish()
const PageSchema = z.object({
  current: z.number().int().positive(),
  last: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  count: z.number().int().nonnegative(),
  next: z.number().int().nonnegative().nullish(),
})

function required<T>(schema: z.ZodType<T>, value: unknown, field: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new ArbuzParseError(field)
  return parsed.data
}

function httpsImage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!/^https:\/\/[^/?#\\\s@]+(?:[/?#]|$)/i.test(value)) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

function imageUrl(primary: unknown, alternatives: unknown): string | null {
  const main = httpsImage(primary)
  if (main !== null) return main
  if (!Array.isArray(alternatives)) return null
  for (const alternative of alternatives) {
    const image = ObjectSchema.safeParse(alternative)
    if (!image.success) continue
    const url = httpsImage(image.data.url)
    if (url !== null) return url
  }
  return null
}

function unitError(field: 'isWeighted' | 'measure', id: string, measure: unknown, flag: unknown): ArbuzParseError {
  const safeId = /^[0-9]{1,16}$/.test(id) ? id : '[redacted]'
  const safeMeasure = typeof measure === 'string' && /^[а-яё]{1,8}\.?$/iu.test(measure)
    ? JSON.stringify(measure)
    : measure === null ? 'null' : measure === undefined ? '[missing]' : '[redacted]'
  const safeFlag = typeof flag === 'boolean' ? String(flag) : flag === undefined ? '[missing]' : '[invalid]'
  return new ArbuzParseError(field, undefined, `id=${safeId}, measure=${safeMeasure}, isWeighted=${safeFlag}`)
}

export function parseArbuzProduct(input: unknown, categoryPath: readonly string[], countInvalidKg = false): ArbuzProductResult {
  const raw = required(ObjectSchema, input, 'product')
  const sourceProductId = required(IdSchema, raw.id, 'id')
  const isAvailable = required(z.boolean(), raw.isAvailable, 'isAvailable')
  if (!isAvailable) return { kind: 'unavailable', sourceProductId }

  const name = required(NameSchema, raw.name, 'name')
  const brand = required(BrandSchema, raw.brandName, 'brandName') || null
  const price = required(MoneySchema, raw.priceActual, 'priceActual')
  const previous = MoneySchema.safeParse(raw.pricePrevious)
  const { isWeighted, measure } = raw
  if (typeof isWeighted !== 'boolean') throw unitError('isWeighted', sourceProductId, measure, isWeighted)
  if (countInvalidKg && measure === 'кг' && !isWeighted) return { kind: 'invalid-kg', sourceProductId }
  // Arbuz's card displays priceActual per measure. isWeighted controls quantity behavior.
  if (measure !== 'шт' && !(measure === 'кг' && isWeighted)) {
    throw unitError('measure', sourceProductId, measure, isWeighted)
  }

  const rawPayload: SourceProduct['rawPayload'] = {
    isAvailable,
    isWeighted,
    measure,
    priceUnit: measure === 'кг' ? 'kg' : null,
  }
  if (typeof raw.weightMin === 'number' && Number.isFinite(raw.weightMin) && raw.weightMin > 0) {
    rawPayload.weightMin = raw.weightMin
  }
  if (typeof raw.barcode === 'string' && /^\d+$/.test(raw.barcode)) rawPayload.barcode = raw.barcode
  for (const field of ['catalogId', 'parentCatalogId'] as const) {
    const id = IdSchema.safeParse(raw[field])
    if (id.success) rawPayload[field] = id.data
  }
  const special = MoneySchema.safeParse(raw.priceSpecial)
  if (special.success) rawPayload.priceSpecial = special.data

  const product = required(SourceProductSchema, {
    sourceProductId,
    name,
    price,
    oldPrice: previous.success && previous.data > price ? previous.data : null,
    imageUrl: imageUrl(raw.image, raw.images),
    sourceUrl: null,
    brand,
    sourceCategoryPath: [...categoryPath],
    rawPayload,
  }, 'SourceProduct')
  return { kind: 'product', product }
}

export type ArbuzCatalogPage = {
  categoryId?: string
  page?: z.infer<typeof PageSchema>
  rows: ArbuzProductResult[]
}

export function parseArbuzCatalogPage(input: unknown, categoryPath: readonly string[], countInvalidKg = false): ArbuzCatalogPage {
  const root = required(ObjectSchema, input, 'catalog')
  const data = required(ObjectSchema, root.data, 'data')
  const products = required(ObjectSchema, data.products, 'data.products')
  const items = required(z.array(z.unknown()), products.data, 'data.products.data')
  const result: ArbuzCatalogPage = { rows: [] }
  if (data.id !== undefined) result.categoryId = required(IdSchema, data.id, 'data.id')
  if (products.page !== undefined) result.page = required(PageSchema, products.page, 'data.products.page')
  result.rows = items.map((item, row) => {
    try {
      return parseArbuzProduct(item, categoryPath, countInvalidKg)
    } catch (error) {
      if (error instanceof ArbuzParseError) throw new ArbuzParseError(error.field, row, error.unitDetails)
      throw error
    }
  })
  return result
}
