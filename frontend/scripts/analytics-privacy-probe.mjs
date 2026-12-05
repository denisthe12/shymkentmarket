// In-memory detection only. The caller records the field location, never its value.
export const fixtureMarkers = ['fixture-private-query', 'fixture-private-hash', 'fixture-private-referrer']

export function privateMarkers(input) {
  const found = new Set()
  const queue = [{ value: String(input ?? ''), depth: 0 }]
  const visited = new Set()
  while (queue.length) {
    const { value, depth } = queue.pop()
    if (!value || value.length > 128_000 || visited.has(value)) continue
    visited.add(value)
    for (const marker of fixtureMarkers) {
      if (value.toLowerCase().includes(marker)) found.add(marker)
    }
    if (depth === 4 || visited.size >= 4000) continue
    const append = value => queue.push({ value, depth: depth + 1 })
    append(value.replace(/\\+u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16))))
    try { append(decodeURIComponent(value.replaceAll('+', ' '))) } catch { /* Malformed encoding */ }
    if (/["{[]/.test(value)) {
      try { append(JSON.stringify(JSON.parse(value))) } catch { /* May be a batch or form */ }
    }
    for (const segment of value.matchAll(/[A-Za-z0-9+/_-]{24,}={0,2}/g)) {
      append(Buffer.from(segment[0], 'base64url').toString('utf8'))
    }
  }
  return [...found].sort()
}
