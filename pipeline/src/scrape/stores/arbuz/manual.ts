import { lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { REPO_ROOT } from '../../../paths.js'
import { readSourceFile } from '../../../source-file.js'
import { acceptScrape } from '../../accept.js'
import type { RunOptions } from '../../core/store.js'
import { openArbuzSzptBaseline } from './baseline.js'
import { openArbuzCheckpoint } from './checkpoint.js'
import { ARBUZ_LIMITS, isArbuzAccessFailure, runArbuz } from './index.js'
import { ARBUZ_FULL_SCOPE } from './scope.inventory.js'
import { assertArbuzCoverage, checkedArbuzFullScope } from './scope.js'
import { ARBUZ_SZPT_IDENTITY, ARBUZ_SZPT_SCOPE, assertArbuzSzptCoverage, checkedArbuzSzptScope } from './szpt.js'

// Сбои, которые при повторе повторятся: отказ источника и отклонение результата защитами приёмки (падение числа товаров более
// чем на 10%, покрытие, дрейф каталога). Повтор только тратит запросы к источнику: нужен человек (код 3).
const NO_RETRY = /source access refusal|Retry-After is still active|candidate rejected|drop above 10%|storefront scope drift|selected leaf missing|incomplete (catalogue|category) coverage|unexpected category or page metadata|unknownLeafProducts|SZPT leaf below minimum|inconsistent SZPT|incompatible SZPT|unexpected price origin|unverified/

/**
 * Код выхода сбоя сбора: 3 — отказ источника (challenge, 401/403/429, отказ посреди сбора, незакрытый отказ в checkpoint,
 * активный `Retry-After`) или отклонение кандидата защитами приёмки: повторять нельзя, нужен человек; 1 — остальное,
 * повтор допустим. Код 2 (конфигурация) задаётся CLI отдельно.
 */
export function arbuzManualExitCode(error: unknown): 1 | 3 {
  if (isArbuzAccessFailure(error)) return 3
  return error instanceof Error && NO_RETRY.test(error.message) ? 3 : 1
}

export function manualArbuzBudgets(args: string[], resume = false, szpt = false) {
  const ceilings = szpt ? [150, 30, 20] : [2_000, 200, 120]
  const floors = [resume ? 1 : (szpt ? ARBUZ_SZPT_SCOPE : ARBUZ_FULL_SCOPE).length, 1, 1]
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

export function manualArbuzOutput(raw: string | undefined, resume = false, szpt = false): string {
  const name = szpt ? /^arbuz-szpt-run-[A-Za-z0-9.-]+$/ : /^arbuz-full-run-[A-Za-z0-9.-]+$/
  if (!raw || !isAbsolute(raw) || !name.test(basename(raw))) {
    throw new Error('Arbuz: SOURCES_DIR must be an absolute isolated run directory for this scope')
  }
  const folder = realpathSync(raw)
  const info = lstatSync(folder)
  const repoRelative = relative(realpathSync(REPO_ROOT), folder)
  if (folder !== raw || (!repoRelative.startsWith('../') && !isAbsolute(repoRelative)) ||
      !info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
    throw new Error('Arbuz: SOURCES_DIR must be a private real directory outside the checkout')
  }
  const path = join(folder, szpt ? 'arbuz.szpt.candidate.json' : 'arbuz.json')
  for (const file of [path, path + '.tmp']) {
    const present = lstatSync(file, { throwIfNoEntry: false })
    if (present && (!present.isFile() || present.nlink !== 1 || present.uid !== info.uid ||
        (file.endsWith('.tmp') && (!resume || (present.mode & 0o077) !== 0)))) {
      throw new Error('Arbuz: unsafe output or existing temporary file')
    }
  }
  return path
}

export async function collectManualArbuz(
  create: Parameters<typeof runArbuz>[0], directory: string | undefined,
  budgets: ReturnType<typeof manualArbuzBudgets>, signal: AbortSignal, log: (message: string) => void,
  clock?: RunOptions['clock'], options?: { head: string; resume: boolean; szpt?: boolean; baselineDir?: string },
) {
  if (!options || !/^[0-9a-f]{40}$/.test(options.head)) throw new Error('Arbuz: exact HEAD is required')
  const scope = options.szpt ? ARBUZ_SZPT_SCOPE : ARBUZ_FULL_SCOPE
  const out = manualArbuzOutput(directory, options.resume, options.szpt)
  const checkpoint = openArbuzCheckpoint(directory!, scope, options.head, options.resume,
    options.szpt ? ARBUZ_SZPT_IDENTITY : undefined)
  const started = performance.now()
  const pending = checkpoint.unfinished()
  const report = (status: 'PASS' | 'FAIL', products: number) => log(
    `${status} categories=${checkpoint.status().completed.length}/${scope.length} ` +
    `products=${products} elapsedMs=${Math.round(performance.now() - started)} output=${out}`,
  )
  try {
    if (checkpoint.blocked) throw new Error('Arbuz: checkpoint has an unresolved source access refusal; resume stopped before network')
    if (checkpoint.retryAt > (clock?.now() ?? Date.now())) throw new Error('Arbuz: source Retry-After is still active')
    if (options.resume && lstatSync(out + '.tmp', { throwIfNoEntry: false })) unlinkSync(out + '.tmp')
    if (options.szpt && lstatSync(out, { throwIfNoEntry: false })) {
      assertArbuzSzptCoverage(readSourceFile(out), checkpoint.scopeSha256)
    }
    const acceptSzpt = options.szpt
      ? openArbuzSzptBaseline(options.baselineDir, directory!, checkpoint.scopeSha256)
      : undefined
    if (pending.length > budgets.maxRequests) throw new Error('Arbuz: request budget cannot cover pending category seeds')
    if (pending.length) {
      const file = await runArbuz(create, tree => {
        if (!options.szpt) checkedArbuzFullScope(tree)
        return pending
      }, {
        ...budgets, limits: ARBUZ_LIMITS, szpt: options.szpt ? checkedArbuzSzptScope : undefined,
        manual: { complete: checkpoint.complete, failure: checkpoint.failure, log },
        onCategory(phase, entry) {
          const position = scope.findIndex(({ id }) => entry.id === id) + 1
          log(`[${position}/${scope.length}] ${phase} ${entry.id} ${JSON.stringify(entry.path.join(' / '))}`)
        },
        onPage(page) {
          log(`[${page.category}] page ${page.page}/${page.last} next=${page.next ?? 'none'} total=${page.count} ` +
            `rows=${page.seen} available=${page.available} runUnique=${page.unique} requests=${page.requests} elapsedMs=${page.elapsedMs}`)
        },
      }, { signal, env: {}, log, clock })
      if (file.errorCount) {
        // Задачи, упавшие из-за отказа источника, runArbuz лишь считает; для кода выхода это отказ источника, а не обычный сбой
        if (checkpoint.blocked || checkpoint.retryAt > (clock?.now() ?? Date.now())) {
          throw new Error('Arbuz: source access refusal during the scrape; scrape stopped')
        }
        throw new Error('Arbuz: scrape stopped with a failed task')
      }
    }
    signal.throwIfAborted()
    const file = checkpoint.assemble()
    if (acceptSzpt) {
      try { acceptSzpt(out, file) } catch (error) {
        throw new Error(`Arbuz: candidate rejected: ${error instanceof Error ? error.message : 'acceptance failed'}`, { cause: error })
      }
    }
    else acceptScrape(out, file, accepted => assertArbuzCoverage(accepted, scope, true, true))
    checkpoint.removePartial()
    report('PASS', file.products.length)
  } catch (error) {
    if (isArbuzAccessFailure(error)) checkpoint.stopAccess()
    checkpoint.writePartial()
    report('FAIL', checkpoint.assemble().products.length)
    throw error
  }
}
