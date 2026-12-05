import test from 'node:test'
import assert from 'node:assert/strict'
import { fixtureMarkers, privateMarkers } from './analytics-privacy-probe.mjs'

test('finds plain, escaped, nested and encoded data without returning payloads', () => {
  const [query, hash, referer] = fixtureMarkers
  const base64 = Buffer.from(JSON.stringify({ location: 'https://example.invalid/#' + hash })).toString('base64url')
  const nested = encodeURIComponent(JSON.stringify({ next: encodeURIComponent('https://example.invalid/?q=' + query) }))
  const input = ['en=page_view&payload=' + nested, 'en=event&value=' + base64,
    JSON.stringify({ referrer: referer.replaceAll('-', '\\u002d') })].join('\n')
  assert.deepEqual(privateMarkers(input), [hash, query, referer])
  assert.deepEqual(privateMarkers('en=page_view&dl=https%3A%2F%2Fshymkent.market%2Fru%2Fcatalog'), [])
})
