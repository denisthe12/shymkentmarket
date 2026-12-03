import { z } from 'zod'

export type ArbuzCategory = { id: string; path: readonly string[]; parentId: string | null }

const NodeSchema = z.object({
  id: z.union([z.number().int().positive().transform(String), z.string().regex(/^[1-9]\d*$/)]),
  name: z.string().trim().min(1),
  uri: z.string().min(1),
  children: z.array(z.unknown()).optional(),
})
const marker = /\bwindow\.siteCatalogTree\s*=\s*Object\.values\(\s*(?=\[)/g

function treeArray(html: string): unknown[] {
  if (html.length > 4_000_000) throw new Error('Arbuz: storefront HTML exceeds limit')
  const assignments = [...html.matchAll(marker)]
  const assignment = assignments[0]
  if (assignments.length !== 1 || !assignment) throw new Error('Arbuz: expected one catalogue tree')
  const start = assignment.index + assignment[0].length
  let depth = 0
  let quoted = false
  let escaped = false
  for (let i = start; i < html.length; i++) {
    const c = html[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') quoted = false
      continue
    }
    if (c === '"') quoted = true
    else if (c === '[' || c === '{') {
      if (++depth > 40) break
    } else if (c === ']' || c === '}') {
      if (--depth !== 0) continue
      if (!/^\s*\)/.test(html.slice(i + 1))) break
      try {
        return z.array(z.unknown()).parse(JSON.parse(html.slice(start, i + 1)))
      } catch {
        break
      }
    }
  }
  throw new Error('Arbuz: malformed or oversized catalogue tree')
}

export function parseArbuzTree(html: string): ArbuzCategory[] {
  const categories: ArbuzCategory[] = []
  function visit(rows: readonly unknown[], path: readonly string[], parentId: string | null): void {
    if (path.length >= 16 && rows.length) throw new Error('Arbuz: catalogue tree exceeds depth limit')
    for (const row of rows) {
      if (categories.length >= 5000) throw new Error('Arbuz: catalogue tree exceeds node limit')
      const parsed = NodeSchema.safeParse(row)
      if (!parsed.success || !Number.isSafeInteger(Number(parsed.data.id))) throw new Error('Arbuz: invalid category node')
      const { id, name, children } = parsed.data
      const nextPath = [...path, name]
      categories.push({ id, path: nextPath, parentId })
      if (children) visit(children, nextPath, id)
    }
  }
  visit(treeArray(html), [], null)
  if (!categories.length) throw new Error('Arbuz: empty catalogue tree')
  return categories
}
