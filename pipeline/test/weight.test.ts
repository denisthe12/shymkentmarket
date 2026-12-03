import { describe, expect, it } from 'vitest'
import { isVariableWeight } from '../src/mapping/weight.js'
import type { StoreCode } from '../src/types.js'

describe('isVariableWeight', () => {
  it('MAGNUM is weighted only by the isWeighted payload flag', () => {
    expect(isVariableWeight('MAGNUM', { name: 'Картофель', rawPayload: { isWeighted: true, priceUnit: 'kg' } })).toBe(true)
    expect(isVariableWeight('MAGNUM', { name: 'Картофель', rawPayload: { isWeighted: false } })).toBe(false)
    expect(isVariableWeight('MAGNUM', { name: 'Картофель', rawPayload: {} })).toBe(false)
  })
  it('does not guess from the name or the price unit alone', () => {
    expect(isVariableWeight('MAGNUM', { name: 'Сыр вес', rawPayload: {} })).toBe(false)
    expect(isVariableWeight('MAGNUM', { name: 'Сыр', rawPayload: { priceUnit: 'kg' } })).toBe(false)
  })
  it('GRAMAD is weighted only by the isWeighted payload flag', () => {
    expect(isVariableWeight('GRAMAD', { name: 'Картофель', rawPayload: { isWeighted: true, priceUnit: 'kg' } })).toBe(true)
    expect(isVariableWeight('GRAMAD', { name: 'Картофель', rawPayload: {} })).toBe(false)
    expect(isVariableWeight('GRAMAD', { name: 'Картофель', rawPayload: { priceUnit: 'kg' } })).toBe(false)
    expect(isVariableWeight('GRAMAD', { name: 'КАРТОФЕЛЬ КГ', rawPayload: {} })).toBe(false)
  })
  it('FMART is weighted only by the isWeighted payload flag', () => {
    expect(isVariableWeight('FMART', { name: 'Картофель', rawPayload: { isWeighted: true, priceUnit: 'kg' } })).toBe(true)
    expect(isVariableWeight('FMART', { name: 'Картофель', rawPayload: {} })).toBe(false)
    expect(isVariableWeight('FMART', { name: 'Картофель', rawPayload: { priceUnit: 'kg' } })).toBe(false)
    expect(isVariableWeight('FMART', { name: 'Картофель', rawPayload: { priceUnit: 'kg', weightSource: 'fresh500' } })).toBe(false)
  })
  it.each([
    [{ isWeighted: true, priceUnit: 'kg' }, true],
    [{ isWeighted: true, priceUnit: null }, false],
    [{ isWeighted: true }, false],
    [{ isWeighted: true, priceUnit: 'piece' }, false],
    [{ isWeighted: false, priceUnit: 'kg' }, false],
    [{ isWeighted: 'true', priceUnit: 'kg' }, false],
    [{ isWeighted: null, priceUnit: 'kg' }, false],
    [{ priceUnit: 'kg' }, false],
    [{ isWeighted: 1, priceUnit: 'kg' }, false],
    [{ isWeighted: true, priceUnit: 'KG' }, false],
    [{ isWeighted: true, priceUnit: '' }, false],
  ] as const)('ARBUZ applies the strict kilogram rule for %o', (rawPayload, weighted) => {
    expect(isVariableWeight('ARBUZ', { name: 'Тестовый товар', rawPayload })).toBe(weighted)
  })
  it('other chains are never weighted, even with the flag', () => {
    expect(isVariableWeight('STORE_A' as StoreCode, { name: 'Картофель', rawPayload: { isWeighted: true, priceUnit: 'kg' } })).toBe(false)
  })
})
