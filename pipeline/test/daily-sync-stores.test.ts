import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const storesLine = (script: string) => script.match(/^STORES=\((.*)\)$/m)?.[1]?.split(/\s+/)

describe('store lists', () => {
  it('daily sync scrapes Magnum, Gramad and F-Mart', () => {
    expect(storesLine(read('../scripts/daily-sync.sh'))).toEqual(['magnum', 'gramad', 'fmart'])
  })
  it('sync defaults and the ops env example require Magnum, Gramad and F-Mart', () => {
    expect(read('../src/cli/sync.ts')).toContain("'MAGNUM,GRAMAD,FMART'")
    expect(read('../../ops/sync/aktau-sync.env.example')).toMatch(/^SYNC_STORES=MAGNUM,GRAMAD,FMART$/m)
  })
  it('pipeline env example has no Gemini keys', () => {
    expect(read('../.env.example')).not.toMatch(/GEMINI/)
  })
})
