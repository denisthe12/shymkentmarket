import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { SourceProductSchema, type SourceFile } from '../../../types.js'
import type { ArbuzCategoryFailure, ArbuzCompletedCategory } from './index.js'
import { SzptCategoryLedger } from './szpt.js'
import type { ArbuzScopeEntry } from './scope.js'

const VERSION = 1
// FIX_02 used the same normalization, ordered scope and v1 record format.
const COMPATIBLE_V1_ORIGIN = 'a3792f7bfbf593f1eb954049a6a441d667315f3e'
const integer = z.number().int().nonnegative()
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const Failure = z.strictObject({
  id: z.string(), page: integer.min(1), kind: z.enum(['local', 'access', 'global']),
  status: integer.min(100).max(599).optional(), retryAt: integer.optional(), at: z.string().datetime(),
})
const Completed = z.strictObject({
  id: z.string(), seen: integer, total: integer, pages: integer.min(1).max(200),
  attempts: integer.min(1).max(2000), szpt: SzptCategoryLedger.optional(), products: z.array(SourceProductSchema), capturedAt: z.string().datetime(),
})
const Manifest = z.strictObject({
  version: z.literal(VERSION), identity: z.string().optional(), head: z.string().regex(/^[a-f0-9]{40}$/), scopeSha256: sha,
  scope: z.array(z.strictObject({ id: z.string(), path: z.array(z.string()) })), createdAt: z.string().datetime(),
})

function sync(path: string): void {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function ensurePrivate(path: string, directory: boolean) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))) {
    throw new Error('Arbuz: unsafe checkpoint path')
  }
  return stat
}

function atomicJson(folder: string, name: string, data: unknown): void {
  const path = join(folder, name)
  ensurePrivate(path, false)
  const temp = join(folder, `.writing-${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
    sync(temp)
    renameSync(temp, path)
    sync(folder)
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp)
  }
}

function read<T>(folder: string, name: string, schema: z.ZodType<T>): T | undefined {
  const path = join(folder, name)
  const stat = ensurePrivate(path, false)
  if (!stat) return
  try {
    if (stat.size > 64 * 1024 * 1024) throw new Error('oversize')
    return schema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    throw new Error(`Arbuz: corrupt checkpoint entry ${name}`)
  }
}

export function openArbuzCheckpoint(
  runDir: string, scope: readonly ArbuzScopeEntry[], head: string, resume: boolean, identity?: string,
) {
  const folder = join(runDir, 'checkpoint')
  const previous = ensurePrivate(folder, true)
  if (resume !== Boolean(previous)) {
    throw new Error(resume ? 'Arbuz: this run has no resumable checkpoint' : 'Arbuz: checkpoint already exists; use resume')
  }
  if (!previous) {
    mkdirSync(folder, { mode: 0o700 })
    sync(runDir)
  }
  const plan = scope.map(({ id, path }) => ({ id, path: [...path] }))
  const scopeSha256 = digest(JSON.stringify(identity === undefined ? plan : [plan, identity]))
  const manifest = previous ? read(folder, 'manifest.json', Manifest) : Manifest.parse({
    version: VERSION, head, identity, scope: plan, scopeSha256, createdAt: new Date().toISOString(),
  })
  if (!manifest || manifest.identity !== identity ||
      (manifest.head !== head && !(identity === undefined && manifest.head === COMPATIBLE_V1_ORIGIN)) ||
      manifest.scopeSha256 !== scopeSha256 ||
      digest(JSON.stringify(identity === undefined ? manifest.scope : [manifest.scope, identity])) !== scopeSha256) {
    throw new Error('Arbuz: checkpoint HEAD or ordered scope mismatch')
  }
  if (!previous) atomicJson(folder, 'manifest.json', manifest)

  const originHead = manifest.head
  const record = z.strictObject({
    version: z.literal(VERSION), scopeSha256: z.literal(scopeSha256), head: z.literal(originHead),
    status: z.literal('complete'), sha256: sha, category: Completed,
  })
  const completed = new Map<string, z.infer<typeof Completed>>()
  const failures = new Map<string, z.infer<typeof Failure>>()
  const categoryName = (id: string) => `category-${id}.json`
  const failureName = (id: string) => `failure-${id}.json`
  const accessStop = z.strictObject({ at: z.string().datetime() })
  let blocked = Boolean(read(folder, 'access-stop.json', accessStop))

  const sum = (items: Record<string, number>) => Object.values(items).reduce((a,b) => a + b, 0)
  function validate(entry: ArbuzScopeEntry, cat: z.infer<typeof Completed>): void {
    const ledger = cat.szpt
    if (Boolean(ledger) !== (identity !== undefined) ||
        (ledger && (cat.products.length + ledger.unavailable + ledger.excluded + ledger.invalidKg + sum(ledger.unknown) !== cat.seen ||
          cat.products.some(product => product.rawPayload.categoryId !== entry.id)))) {
      throw new Error(`Arbuz: invalid SZPT ledger for category ${entry.id}`)
    }
    if (cat.id !== entry.id || cat.seen !== cat.total || cat.attempts < cat.pages ||
        cat.pages !== Math.max(1, Math.ceil(cat.total / 40)) || cat.products.length > cat.seen ||
        new Set(cat.products.map(product => product.sourceProductId)).size !== cat.products.length ||
        cat.products.some(product => !entry.path.every((part, i) => product.sourceCategoryPath[i] === part))) {
      throw new Error(`Arbuz: invalid completed checkpoint for category ${entry.id}`)
    }
  }

  for (const entry of scope) {
    const saved = read(folder, categoryName(entry.id), record)
    if (saved) {
      if (digest(JSON.stringify(saved.category)) !== saved.sha256) {
        throw new Error(`Arbuz: checkpoint SHA256 mismatch for category ${entry.id}`)
      }
      validate(entry, saved.category)
      completed.set(entry.id, saved.category)
      continue
    }
    const failure = read(folder, failureName(entry.id), Failure)
    if (failure) {
      if (failure.id !== entry.id) throw new Error('Arbuz: checkpoint failure ID mismatch')
      failures.set(entry.id, failure)
      if (failure.kind === 'access') blocked = true
    }
  }

  function status() {
    return {
      completed: scope.filter(({ id }) => completed.has(id)).map(({ id }) => id),
      failed: scope.flatMap(({ id }) => {
        const failure = failures.get(id)
        return failure ? [failure] : []
      }),
      pending: scope.filter(({ id }) => !completed.has(id) && !failures.has(id)).map(({ id }) => id),
      accessStop: blocked,
    }
  }

  const persistStatus = () => atomicJson(folder, 'status.json', status())
  persistStatus()

  function assemble(): SourceFile {
    const products = new Map<string, SourceFile['products'][number]>()
    const stats: SourceFile['sourceStats'] = { scoped: true, engine: 'arbuz-checkpoint-1', concurrency: 1, rps: 0.45,
      categories: completed.size, recounted: 0, skipped: 0, aborted: completed.size !== scope.length }
    let available = 0
    let pages = 0
    let requests = 0
    const timestamps: string[] = []
    const drift = new Set<string>()
    const unknown = new Map<string, number>()
    let invalidKg = 0, excluded = 0, unavailable = 0, unknownCount = 0
    for (const { id } of scope) {
      const cat = completed.get(id)
      if (!cat) continue
      timestamps.push(cat.capturedAt)
      pages += cat.pages
      requests += cat.attempts
      available += cat.products.length
      stats[`cat.${id}.seen`] = cat.seen
      stats[`cat.${id}.total`] = cat.total
      stats[`cat.${id}.available`] = cat.products.length
      stats[`cat.${id}.unavailable`] = cat.seen - cat.products.length
      stats[`cat.${id}.pages`] = cat.pages
      if (cat.szpt) {
        const ledger = cat.szpt
        const unseen = sum(ledger.unknown)
        for (const id of ledger.drift) drift.add(id)
        for (const [leaf, count] of Object.entries(ledger.unknown)) unknown.set(leaf, (unknown.get(leaf) ?? 0) + count)
        invalidKg += ledger.invalidKg
        excluded += ledger.excluded
        unknownCount += unseen
        unavailable += ledger.unavailable
        stats[`cat.${id}.unavailable`] = ledger.unavailable
        stats[`cat.${id}.filtered`] = ledger.invalidKg + ledger.excluded + unseen
        stats[`cat.${id}.invalidKg`] = ledger.invalidKg
        stats[`cat.${id}.excluded`] = ledger.excluded
        stats[`cat.${id}.unknownLeafProducts`] = unseen
      }
      for (const product of cat.products) {
        if (!products.has(product.sourceProductId)) products.set(product.sourceProductId, product)
      }
    }
    if (identity !== undefined) Object.assign(stats, { scopeMode: 'arbuz-szpt', invalidKg, excluded, unavailable,
      unknownLeafProducts: unknownCount, unknownLeaves: [...drift].sort().join(','),
      unknown_count_unavailable: [...drift].filter(id => !unknown.get(id)).sort().join(','),
      availableBeforeFilter: available + invalidKg + excluded + unknownCount })
    timestamps.sort()
    Object.assign(stats, { requests, retries: requests - pages, tasks: pages, available,
      duplicates: available - products.size, scopeSha256, checkpointOriginHead: originHead, captureStartedAt: timestamps[0] ?? manifest!.createdAt })
    return { storeCode: 'ARBUZ', city: 'Almaty', capturedAt: timestamps.at(-1) ?? manifest!.createdAt,
      errorCount: scope.length - completed.size, sourceStats: stats, products: [...products.values()] }
  }

  return {
    scopeSha256,
    get blocked() { return blocked },
    get retryAt() { return Math.max(0, ...[...failures.values()].map(failure => failure.retryAt ?? 0)) },
    unfinished: () => scope.filter(({ id }) => !completed.has(id)),
    status,
    assemble,
    stopAccess() {
      atomicJson(folder, 'access-stop.json', { at: new Date().toISOString() })
      blocked = true
      persistStatus()
    },
    complete(category: ArbuzCompletedCategory) {
      const entry = scope.find(({ id }) => id === category.id)
      if (!entry || completed.has(category.id)) throw new Error('Arbuz: unexpected checkpoint completion')
      const data = Completed.parse({ ...category, capturedAt: new Date().toISOString() })
      validate(entry, data)
      atomicJson(folder, categoryName(entry.id), { version: VERSION, head: originHead, scopeSha256,
        status: 'complete', category: data, sha256: digest(JSON.stringify(data)) })
      completed.set(entry.id, data)
      failures.delete(entry.id)
      persistStatus()
    },
    failure(failure: ArbuzCategoryFailure) {
      const data = Failure.parse({ ...failure, at: new Date().toISOString() })
      atomicJson(folder, failureName(failure.id), data)
      failures.set(failure.id, data)
      if (failure.kind === 'access') blocked = true
      persistStatus()
    },
    writePartial() {
      const { products, capturedAt } = assemble()
      atomicJson(runDir, 'arbuz.partial.json', {
        kind: 'arbuz-partial', version: VERSION, head, scopeSha256, capturedAt, ...status(), products,
      })
    },
    removePartial() {
      const path = join(runDir, 'arbuz.partial.json')
      if (ensurePrivate(path, false)) unlinkSync(path)
    },
  }
}
