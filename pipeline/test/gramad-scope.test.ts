import { describe, expect, it } from 'vitest'
import { DEFAULT_PUBLISH_CATEGORIES } from '../src/mapping/scope.js'
import { GRAMAD_SCOPE } from '../src/scrape/stores/gramad/scope.js'

// Slugs the point has no own leaf for: salt shares the «Соль и сахар» leaf, which is mapped to 'sugar'.
const NO_OWN_LEAF = ['salt']

describe('GRAMAD_SCOPE', () => {
  it('has unique numeric section ids', () => {
    const ids = GRAMAD_SCOPE.map(c => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^\d+$/)
  })

  it('uses only published slugs', () => {
    for (const c of GRAMAD_SCOPE) expect(DEFAULT_PUBLISH_CATEGORIES).toContain(c.slug)
  })

  it('covers every published slug except those without an own leaf', () => {
    const slugs = new Set(GRAMAD_SCOPE.map(c => c.slug))
    for (const s of DEFAULT_PUBLISH_CATEGORIES) expect(slugs.has(s), s).toBe(!NO_OWN_LEAF.includes(s))
  })

  it('keeps out the sections the source removed on 2026-12-09 (HTTP 400 "Section not found" stops the whole run)', () => {
    for (const id of ['45857871', '45857931']) expect(GRAMAD_SCOPE.some(c => c.id === id), id).toBe(false)
    // their slugs stay covered by the remaining leaves
    expect(GRAMAD_SCOPE.filter(c => c.slug === 'bread').map(c => c.id)).toEqual(['45857682', '45857736'])
    expect(GRAMAD_SCOPE.filter(c => c.slug === 'meat').map(c => c.id)).toEqual(['45857947'])
  })

  it('maps the shared salt and sugar leaf to sugar', () => {
    expect(GRAMAD_SCOPE.find(c => c.id === '45857917')?.slug).toBe('sugar')
  })

  it('has clean three-level paths', () => {
    for (const c of GRAMAD_SCOPE) {
      expect(c.path).toHaveLength(3)
      for (const part of c.path) {
        expect(part).toBe(part.trim())
        expect(part).not.toMatch(/\s{2}|\.$/)
      }
    }
  })
})
