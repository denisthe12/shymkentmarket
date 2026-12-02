export type Size = { volumeMl?: number; weightGrams?: number; packageCount?: number }

export const normalizeText = (s: string) =>
  s.toLowerCase().replace(/ё/g, 'е').replace(/["'«»„“”]/g, ' ').replace(/(\d),(\d)/g, '$1.$2').replace(/\s+/g, ' ').trim()

const num = (v: string) => parseFloat(v.replace(',', '.'))

// JS \b не считает кириллицу «словом», поэтому конец единицы проверяем явным lookahead (?![а-яa-z])
export function extractSize(name: string): Size {
  const t = normalizeText(name)
  const size: Size = {}
  const multi = t.match(/(\d+)\s*[xх×*]\s*(\d+(?:\.\d+)?)\s*(л|мл|кг|г)(?![а-яa-z])/)
  if (multi) size.packageCount = parseInt(multi[1]!, 10)
  const l = t.match(/(\d+(?:\.\d+)?)\s*(?:л|l|литр\w*)(?![а-яa-z])/)
  const ml = t.match(/(\d+(?:\.\d+)?)\s*(?:мл|ml)(?![а-яa-z])/)
  const kg = t.match(/(\d+(?:\.\d+)?)\s*(?:кг|kg)(?![а-яa-z])/)
  const g = t.match(/(\d+(?:\.\d+)?)\s*(?:г|гр|g)(?![а-яa-z])/)
  // «N*M гр K гр»: если K ≈ N*M, K — явный общий вес мультипака
  const mt = t.match(/(\d+)\s*[xх×*]\s*(\d+(?:\.\d+)?)\s*(?:г|гр|g)(?![а-яa-z])\s*(\d+(?:\.\d+)?)\s*(?:г|гр|g)(?![а-яa-z])/)
  const multiTotal = mt && Math.abs(num(mt[3]!) - parseInt(mt[1]!, 10) * num(mt[2]!)) <= Math.max(0.02 * parseInt(mt[1]!, 10) * num(mt[2]!), 1) ? num(mt[3]!) : undefined
  const pcs = t.match(/(\d+)\s*(?:шт|штук)/)
  if (ml) size.volumeMl = Math.round(num(ml[1]!))
  else if (l && num(l[1]!) > 0 && num(l[1]!) < 50) size.volumeMl = Math.round(num(l[1]!) * 1000)
  if (kg && num(kg[1]!) > 0 && num(kg[1]!) < 50) size.weightGrams = Math.round(num(kg[1]!) * 1000)
  else if (g && !size.volumeMl) size.weightGrams = Math.round(multiTotal ?? num(g[1]!))
  if (pcs && !size.packageCount) size.packageCount = parseInt(pcs[1]!, 10)
  // после целочисленной нормализации размер <= 0 (напр. 0.3 г → 0) не публикуем
  for (const k of ['volumeMl', 'weightGrams', 'packageCount'] as const) if (size[k] !== undefined && !(size[k]! > 0)) delete size[k]
  return size
}

// Проценты состава («10% мяса 90% кости», «70% какао») — не жирность
const NOT_FAT = /^\s*(?:мяс|кост|какао)/

export function extractFat(name: string): number | null {
  const t = normalizeText(name)
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*%/g)) {
    if (NOT_FAT.test(t.slice(m.index + m[0].length))) continue
    const v = num(m[1]!)
    return v >= 0.1 && v < 100 ? v : null
  }
  return null
}
