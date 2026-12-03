import type { SourceProduct, StoreCode } from '../types.js'

/**
 * Цена за кг (весовой товар) против цены за штуку/упаковку.
 * MAGNUM, GRAMAD и FMART: парсеры (scrape/stores/<сеть>/parse.ts) ставят rawPayload.isWeighted === true и priceUnit 'kg' ровно у весовых товаров,
 * цена приведена к кг. Название и единицу измерения не угадываем — только флаг.
 * ARBUZ: только строгий флаг true вместе с priceUnit 'kg'.
 * Остальные сети: признака нет → false.
 */
// Правило продублировано в SQL: последняя миграция, определяющая view offer_price_basis (сейчас миграция 20261203090000_shymkent_arbuz_store),
// и ops/postgres/szpt/offer_price_basis_check.sql. Изменение правила = новая миграция, пересоздающая view (существующие миграции не правятся).
export function isVariableWeight(storeCode: StoreCode, product: Pick<SourceProduct, 'name' | 'rawPayload'>): boolean {
  if (storeCode === 'ARBUZ') return product.rawPayload.isWeighted === true && product.rawPayload.priceUnit === 'kg'
  return (storeCode === 'MAGNUM' || storeCode === 'GRAMAD' || storeCode === 'FMART') && product.rawPayload.isWeighted === true
}
