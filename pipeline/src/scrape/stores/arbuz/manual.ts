import { lstatSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { REPO_ROOT } from '../../../paths.js'
import { acceptScrape } from '../../accept.js'
import type { RunOptions } from '../../core/store.js'
import { ARBUZ_LIMITS, runArbuz } from './index.js'
import { ARBUZ_FULL_SCOPE } from './scope.inventory.js'
import { assertArbuzCoverage, checkedArbuzFullScope } from './scope.js'

export function manualArbuzBudgets(args: string[]) {
  const ceilings = [2_000, 200, 120]
  const floors = [ARBUZ_FULL_SCOPE.length, 1, 1]
  const names = ['request budget', 'pages per category', 'wall minutes']
  if (args.length !== names.length) throw new Error('Arbuz: expected request budget, pages per category and wall minutes')
  const [maxRequests, maxPages, minutes] = args.map((raw, i) => {
    const value = Number(raw)
    if (!/^[1-9]\d*$/.test(raw) || value < floors[i]! || value > ceilings[i]!) {
      throw new Error(`Arbuz: invalid ${names[i]} (${floors[i]}..${ceilings[i]})`)
    }
    return value
  }) as [number, number, number]
  return { maxRequests, maxPages, minutes }
}

export function manualArbuzOutput(raw: string | undefined): string {
  if (!raw || !isAbsolute(raw) || !/^arbuz-full-run-[A-Za-z0-9.-]+$/.test(basename(raw))) {
    throw new Error('Arbuz: SOURCES_DIR must be an absolute isolated arbuz-full-run-* directory')
  }
  const folder = realpathSync(raw)
  const info = lstatSync(folder)
  const repoRelative = relative(realpathSync(REPO_ROOT), folder)
  if (folder !== raw || (!repoRelative.startsWith('../') && !isAbsolute(repoRelative)) ||
      !info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
    throw new Error('Arbuz: SOURCES_DIR must be a private real directory outside the checkout')
  }
  const path = join(folder, 'arbuz.json')
  for (const file of [path, path + '.tmp']) {
    const present = lstatSync(file, { throwIfNoEntry: false })
    if (present && (!present.isFile() || present.nlink !== 1 || present.uid !== info.uid || file.endsWith('.tmp'))) {
      throw new Error('Arbuz: unsafe output or existing temporary file')
    }
  }
  return path
}

export async function collectManualArbuz(
  create: Parameters<typeof runArbuz>[0], directory: string | undefined,
  budgets: ReturnType<typeof manualArbuzBudgets>, signal: AbortSignal, log: (message: string) => void,
  clock?: RunOptions['clock'],
) {
  const out = manualArbuzOutput(directory)
  const started = performance.now()
  let completed = 0
  let errors = 'unknown'
  let products = 0
  try {
    const file = await runArbuz(create, checkedArbuzFullScope, {
      ...budgets, limits: ARBUZ_LIMITS,
      onCategory(phase, scope, position, total) {
        if (phase === 'end') completed++
        log(`[${position}/${total}] ${phase} ${scope.id} ${JSON.stringify(scope.path.join(' / '))}`)
      },
      onPage(page) {
        log(`[${page.category}] page ${page.page}/${page.last} next=${page.next ?? 'none'} total=${page.count} ` +
          `rows=${page.seen} available=${page.available} unique=${page.unique} requests=${page.requests} elapsedMs=${page.elapsedMs}`)
      },
    }, { signal, env: {}, log, clock })
    errors = String(file.errorCount)
    products = file.products.length
    signal.throwIfAborted()
    acceptScrape(out, file, candidate => assertArbuzCoverage(candidate, ARBUZ_FULL_SCOPE, true))
    log(`PASS categories=${completed} products=${products} errors=0 elapsedMs=${Math.round(performance.now() - started)} output=${out}`)
  } catch (error) {
    log(`FAIL categories=${completed} products=${products} errors=${errors} elapsedMs=${Math.round(performance.now() - started)} output=${out}`)
    throw error
  }
}
