import { describe, expect, it, vi } from 'vitest'
import {
  ArbuzParseError,
  parseArbuzCatalogPage,
  parseArbuzProduct,
} from '../src/scrape/stores/arbuz/parse.js'
import { SourceProductSchema } from '../src/types.js'

const path = Object.freeze(['Синтетический раздел', 'Синтетическая категория'])
const maxPrice = 2_147_483_647
const primary = 'https://images.example.test/primary.png'
const fallback = 'https://images.example.test/fallback.png'

// Synthetic factory. The two price examples are from the reconnaissance notes.
const item = (overrides: Record<string, unknown> = {}) => ({
  id: '9001',
  name: '  Тестовое молоко  ',
  brandName: '  Тест  ',
  isAvailable: true,
  isWeighted: false,
  measure: 'шт',
  priceActual: 969,
  ...overrides,
})

function product(overrides: Record<string, unknown> = {}) {
  const result = parseArbuzProduct(item(overrides), path)
  if (result.kind !== 'product') throw new Error('Expected a parsed product')
  expect(SourceProductSchema.safeParse(result.product).success).toBe(true)
  return result.product
}

describe('parseArbuzProduct', () => {
  it('keeps a stable ID when the price changes and trims the display fields', () => {
    expect(product()).toEqual({
      sourceProductId: '9001', name: 'Тестовое молоко', brand: 'Тест',
      price: 969, oldPrice: null, imageUrl: null, sourceUrl: null, sourceCategoryPath: path,
      rawPayload: { isAvailable: true, isWeighted: false, measure: 'шт', priceUnit: null },
    })
    expect(product({ id: 9001, priceActual: 990 }).sourceProductId).toBe('9001')
    expect(product({ id: ' 90071992547409931234 ' }).sourceProductId).toBe('90071992547409931234')
    expect(product({ id: '0009001' }).sourceProductId).toBe('0009001')
  })

  it('keeps current price for a promo and stores the valid old price', () => {
    const parsed = product({ pricePrevious: 1139, priceSpecial: 899 })
    expect(parsed).toMatchObject({ price: 969, oldPrice: 1139, rawPayload: { priceSpecial: 899 } })
    expect(product({ priceSpecial: null }).price).toBe(969)
  })

  it.each([undefined, null, 0, 969, 968, -1, 969.49, '1139', maxPrice + 1, Infinity, NaN])(
    'omits an absent or invalid old price (%s)',
    (pricePrevious) => expect(product({ pricePrevious }).oldPrice).toBeNull(),
  )

  it.each([undefined, null, '969', 0, -1, 0.49, NaN, Infinity, maxPrice + 0.5, maxPrice + 1])(
    'rejects an invalid current price (%s)',
    (priceActual) => expect(() => product({ priceActual, priceSpecial: 969 })).toThrow(/invalid priceActual/),
  )

  it('accepts the shared upper price boundary', () => {
    expect(product({ priceActual: maxPrice }).price).toBe(maxPrice)
    expect(product({ pricePrevious: maxPrice }).oldPrice).toBe(maxPrice)
  })

  it.each([undefined, null, '', '  ', [], {}, true, 0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid ID (%s)',
    (id) => expect(() => product({ id })).toThrow(/invalid id/),
  )

  it.each([undefined, null, '  ', 1, []])(
    'rejects an invalid name (%s)',
    (name) => expect(() => product({ name })).toThrow(/invalid name/),
  )

  it.each([undefined, null, '  '])(
    'exports a missing or empty brand as null (%s)',
    (brandName) => expect(product({ brandName }).brand).toBeNull(),
  )

  it('rejects a non-string brand', () => {
    expect(() => product({ brandName: { value: 'invalid' } })).toThrow(/invalid brandName/)
  })

  it('returns the unavailable ID without requiring name or price', () => {
    expect(parseArbuzProduct({ id: 9001, isAvailable: false }, path)).toEqual({
      kind: 'unavailable', sourceProductId: '9001',
    })
    expect(() => parseArbuzProduct({ isAvailable: false }, path)).toThrow(/invalid id/)
  })

  it.each([undefined, null, 'false', 0, 1])(
    'rejects a missing or malformed availability flag (%s)',
    (isAvailable) => expect(() => product({ isAvailable })).toThrow(/invalid isAvailable/),
  )

  it('gives the primary image priority and leaves the product URL null', () => {
    expect(product({ image: primary, images: [{ url: fallback }], uri: '/guess' }))
      .toMatchObject({ imageUrl: primary, sourceUrl: null })
  })

  it.each([undefined, '', 'http://images.example.test/a', '//images.example.test/a', '/a',
    'not a URL', 'https:/images.example.test/a', 'https://guest:demo@images.example.test/a',
    'https://@images.example.test/a'])(
    'uses a valid fallback when the primary image is missing or unusable (%s)',
    (image) => expect(product({ image, images: [null, { url: '/relative' }, { url: fallback }] }).imageUrl)
      .toBe(fallback),
  )

  it.each([undefined, [], [{ url: 'http://images.example.test/a' }], 'not a list'])(
    'returns null when the image list has no valid candidate (%s)',
    (images: unknown) => expect(product({ images }).imageUrl).toBeNull(),
  )

  it('keeps 859 tenge per kg even when the minimum purchase weight is 1.3 kg', () => {
    expect(product({ isWeighted: true, measure: 'кг', priceActual: 859, weightMin: 1.3 }))
      .toMatchObject({ price: 859, rawPayload: { isWeighted: true, measure: 'кг', priceUnit: 'kg', weightMin: 1.3 } })
  })

  it('keeps piece pricing even if the product name and minimum weight mention kg', () => {
    expect(product({ name: 'Упаковка 1 кг', weightMin: 1.3 }))
      .toMatchObject({ price: 969, rawPayload: { isWeighted: false, measure: 'шт', priceUnit: null } })
  })

  it('keeps the observed price per piece for the quantity-weighted piece', () => {
    expect(product({ isWeighted: true, measure: 'шт', weightMin: 1,
      priceActual: 1122, pricePrevious: 0, priceSpecial: null })).toMatchObject({
      price: 1122, oldPrice: null, rawPayload: { isWeighted: true, measure: 'шт', priceUnit: null, weightMin: 1 },
    })
  })

  it('retains the current price and legitimate discount on the same piece basis', () => {
    expect(product({ isWeighted: true, measure: 'шт', weightMin: 2,
      priceActual: 1122, pricePrevious: 1500, priceSpecial: 890 })).toMatchObject({
      price: 1122, oldPrice: 1500,
      rawPayload: { isWeighted: true, measure: 'шт', priceUnit: null, weightMin: 2, priceSpecial: 890 },
    })
  })

  it('rounds the observed available piece price 948.6 to 949 tenge', () => {
    expect(product({ isWeighted: true, measure: 'шт', weightMin: 1,
      priceActual: 948.6, pricePrevious: 0, priceSpecial: null })).toMatchObject({
      price: 949, oldPrice: null, rawPayload: { measure: 'шт', isWeighted: true, priceUnit: null, weightMin: 1 },
    })
  })

  it.each([[100.49, 100], [100.5, 101], [100.51, 101], [0.5, 1], [maxPrice + 0.49, maxPrice]])(
    'rounds the unit price %s to %s without rescaling by weight',
    (priceActual, price) => {
      expect(product({ isWeighted: true, measure: 'кг', weightMin: 0.25, priceActual }))
        .toMatchObject({ price, rawPayload: { priceUnit: 'kg', weightMin: 0.25 } })
    },
  )

  it('rounds old and special prices on the same basis and suppresses a rounded-away discount', () => {
    expect(product({ priceActual: 948.49, pricePrevious: 948.5, priceSpecial: 940.5 }))
      .toMatchObject({ price: 948, oldPrice: 949, rawPayload: { priceSpecial: 941 } })
    expect(product({ priceActual: 948.5, pricePrevious: 949.49 }).oldPrice).toBeNull()
    expect(product({ priceActual: 948.5, priceSpecial: 0.49 }).rawPayload).not.toHaveProperty('priceSpecial')
  })

  it.each([undefined, null, 'true', 1])(
    'rejects a missing or malformed weight flag (%s)',
    (isWeighted) => expect(() => product({ isWeighted })).toThrow(/invalid isWeighted/),
  )

  it.each([[false, 'кг'], [true, 'г'], [true, 'л'], [true, undefined], [false, null], [false, 'л']])(
    'rejects an unconfirmed price basis (%s, %s)',
    (isWeighted, measure) => expect(() => product({ isWeighted, measure })).toThrow(/invalid measure/),
  )

  it('allowlists scalar diagnostics, keeps barcode zeros, and retains the caller path', () => {
    const parsed = product({
      catalogId: 19986, parentCatalogId: '007', barcode: '0012345678901', priceSpecial: 899,
      session: 'synthetic-private-marker', cookie: 'synthetic-private-marker', token: 'synthetic-private-marker',
      customer: { address: 'synthetic-private-marker' }, images: [{ url: primary, secret: 'synthetic-private-marker' }],
    })
    expect(parsed.rawPayload).toEqual({
      isAvailable: true, isWeighted: false, measure: 'шт', priceUnit: null,
      catalogId: '19986', parentCatalogId: '007', barcode: '0012345678901', priceSpecial: 899,
    })
    expect(parsed.sourceCategoryPath).toEqual(path)
    expect(parsed.sourceCategoryPath).not.toBe(path)
    expect(JSON.stringify(parsed)).not.toContain('synthetic-private-marker')
  })

  it.each([undefined, null, Number.MAX_SAFE_INTEGER + 1, 1234, { value: '0123' }, ''])(
    'omits a malformed or absent barcode (%s)',
    (barcode) => expect(product({ barcode }).rawPayload).not.toHaveProperty('barcode'),
  )

  it('omits invalid optional diagnostics', () => {
    expect(product({ weightMin: Infinity, catalogId: [], priceSpecial: '969' }).rawPayload)
      .toEqual({ isAvailable: true, isWeighted: false, measure: 'шт', priceUnit: null })
  })
})

describe('parseArbuzCatalogPage', () => {
  it('preserves row order, availability, category metadata and confirmed page fields', () => {
    const data = { id: '19986', products: {
      data: [item(), { id: '9002', isAvailable: false }],
      page: { current: 2, last: 7, count: 255, limit: 40, next: 3 },
    } }
    const parsed = parseArbuzCatalogPage({ data }, path)
    expect(parsed).toEqual({
      categoryId: '19986', page: { current: 2, last: 7, count: 255, limit: 40, next: 3 },
      rows: [{ kind: 'product', product: product() }, { kind: 'unavailable', sourceProductId: '9002' }],
    })
  })

  it('accepts a well-formed empty page with no metadata', () => {
    expect(parseArbuzCatalogPage({ data: { products: { data: [] } } }, path)).toEqual({ rows: [] })
  })

  it.each([null, [], {}, { data: [] }, { data: {} }, { data: { products: [] } },
    { data: { products: {} } }, { data: { products: { data: {} } } }])(
    'rejects a malformed envelope (%j)',
    (input) => expect(() => parseArbuzCatalogPage(input, path)).toThrow(ArbuzParseError),
  )

  it('rejects malformed confirmed metadata when present', () => {
    expect(() => parseArbuzCatalogPage({ data: { id: {}, products: { data: [] } } }, path)).toThrow(/invalid data.id/)
    expect(() => parseArbuzCatalogPage({ data: { products: { data: [], page: { count: '0' } } } }, path))
      .toThrow(/invalid data.products.page/)
  })

  it('reports the failing field and row without including private input', () => {
    const privateValue = 'synthetic-private-marker'
    const invalid = item({ id: privateValue, priceActual: privateValue, session: privateValue, token: privateValue })
    expect(() => parseArbuzProduct(invalid, path)).toThrow(/^Arbuz: invalid priceActual$/)
    const input = { data: { id: privateValue, products: { data: [item(), invalid] } } }
    expect(() => parseArbuzCatalogPage(input, path)).toThrow(/^Arbuz: invalid priceActual at product row 2$/)
  })

  it('keeps the public unit diagnostics with the actual failing row after rows are reordered', () => {
    const wrong = item({ id: 1234, measure: 'л', isWeighted: true })
    const rows = [item(), wrong, item()]
    const input = { data: { products: { data: rows } } }
    expect(() => parseArbuzCatalogPage(input, path))
      .toThrow('Arbuz: invalid measure at product row 2 (id=1234, measure="л", isWeighted=true)')
    rows.reverse().shift()
    expect(() => parseArbuzCatalogPage(input, path))
      .toThrow('Arbuz: invalid measure at product row 1 (id=1234, measure="л", isWeighted=true)')
  })

  it('redacts invalid IDs, unit labels and flags in diagnostic messages', () => {
    const secret = 'synthetic-private-marker'
    const invalid = item({ id: secret, measure: secret + '\n', isWeighted: secret })
    expect(() => parseArbuzProduct(invalid, path))
      .toThrow('Arbuz: invalid isWeighted (id=[redacted], measure=[redacted], isWeighted=[invalid])')
  })

  it('is deterministic, does not mutate its input, and performs no network I/O', () => {
    const images = Object.freeze([Object.freeze({ url: fallback })])
    const rows = Object.freeze([Object.freeze(item({ images }))])
    const input = Object.freeze({ data: Object.freeze({ products: Object.freeze({ data: rows }) }) })
    const before = structuredClone(input)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network call'))
    try {
      expect(parseArbuzCatalogPage(input, path)).toEqual(parseArbuzCatalogPage(input, path))
      expect(input).toEqual(before)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
