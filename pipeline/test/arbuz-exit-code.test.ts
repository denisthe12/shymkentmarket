import { describe, expect, it } from 'vitest'
import { HttpError } from '../src/scrape/core/http.js'
import { arbuzManualExitCode } from '../src/scrape/stores/arbuz/manual.js'
import { ArbuzAccessError } from '../src/scrape/stores/arbuz/transport.js'

describe('arbuzManualExitCode', () => {
  it.each([
    ['challenge', new ArbuzAccessError('challenge')],
    ['authorization 403', new ArbuzAccessError('authorization', 403)],
    ['rate limit 429', new ArbuzAccessError('rate-limit', 429)],
    ['unresolved refusal in the checkpoint', new Error('Arbuz: checkpoint has an unresolved source access refusal; resume stopped before network')],
    ['Retry-After still active', new Error('Arbuz: source Retry-After is still active')],
    ['refusal in the middle of the scrape', new Error('Arbuz: source access refusal during the scrape; scrape stopped')],
    ['candidate rejected by the 10% drop guard', new Error('Arbuz: candidate rejected: Arbuz: 800 products, accepted SZPT baseline has 1000 (drop above 10%), keeping previous file')],
    ['catalogue drift', new Error('Arbuz: storefront scope drift (added, missing, changed or repeated category path)')],
    ['unexpected page metadata', new Error('Arbuz: unexpected category or page metadata')],
  ])('returns 3 (no retry) for %s', (_name, error) => {
    expect(arbuzManualExitCode(error)).toBe(3)
  })
  it.each([
    ['transport failure', new Error('Arbuz transport failed')],
    ['wall time exhausted', new Error('Arbuz: wall time exhausted')],
    ['a non-error value', 'boom'],
  ])('returns 1 (retryable) for %s', (_name, error) => {
    expect(arbuzManualExitCode(error)).toBe(1)
  })
  it('returns 3 for plain HTTP 401/403/429 and 1 for HTTP 500', () => {
    for (const status of [401, 403, 429]) expect(arbuzManualExitCode(new HttpError('x', 'https://x.invalid/', status, 1))).toBe(3)
    expect(arbuzManualExitCode(new HttpError('x', 'https://x.invalid/', 500, 1))).toBe(1)
  })
})
