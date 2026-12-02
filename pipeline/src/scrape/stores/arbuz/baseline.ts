import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, fstatSync, lstatSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { REPO_ROOT } from '../../../paths.js'
import { readSourceFile } from '../../../source-file.js'
import type { SourceFile } from '../../../types.js'
import { assertArbuzSzptCoverage } from './szpt.js'

export function requireArbuzBaselineLock(directory: string | undefined, fd: string | undefined): string {
  if (!directory || !fd || !/^\d+$/.test(fd)) throw new Error('Arbuz: shared SZPT baseline lock required')
  const held = fstatSync(Number(fd))
  const current = lstatSync(directory)
  if (!held.isDirectory() || held.dev !== current.dev || held.ino !== current.ino) {
    throw new Error('Arbuz: shared SZPT baseline lock does not match its directory')
  }
  return directory
}

function syncPath(path: string): void {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export function openArbuzSzptBaseline(directory: string | undefined, runDir: string, identity: string) {
  if (!directory || !isAbsolute(directory) || !/^[a-f0-9]{64}$/.test(identity)) {
    throw new Error('Arbuz: private shared SZPT baseline directory and identity required')
  }
  const dir = lstatSync(directory)
  const repoRelative = relative(realpathSync(REPO_ROOT), directory)
  const runRelative = relative(runDir, directory)
  const outside = (path: string) => path === '..' || path.startsWith('../') || isAbsolute(path)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0 ||
      realpathSync(directory) !== directory || !outside(repoRelative) || !outside(runRelative)) {
    throw new Error('Arbuz: SZPT baseline directory must be private and outside the run and checkout')
  }
  const path = join(directory, `accepted-${identity}.json`)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  let previous: SourceFile | undefined
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid || (stat.mode & 0o077) !== 0 ||
        stat.size > 64 * 1024 * 1024) throw new Error('Arbuz: unsafe SZPT baseline file')
    try {
      previous = readSourceFile(path)
      assertArbuzSzptCoverage(previous, identity)
    } catch {
      throw new Error('Arbuz: corrupt or incompatible accepted SZPT baseline')
    }
  }

  // The operator holds the shared directory flock from baseline read through acceptance.
  return (out: string, candidate: SourceFile): void => {
    assertArbuzSzptCoverage(candidate, identity)
    const before = previous?.products.length
    const now = candidate.products.length
    if (before !== undefined && (before - now) * 10 > before) {
      throw new Error(`Arbuz: ${now} products, accepted SZPT baseline has ${before} (drop above 10%), keeping previous file`)
    }
    const bytes = JSON.stringify(candidate, null, 2)
    const stagedBaseline = join(directory, `.accepting-${randomUUID()}.tmp`)
    const stagedCandidate = out + '.tmp'
    try {
      writeFileSync(stagedBaseline, bytes, { flag: 'wx', mode: 0o600 })
      writeFileSync(stagedCandidate, bytes, { flag: 'wx', mode: 0o600 })
      syncPath(stagedBaseline)
      syncPath(stagedCandidate)
      // The shared snapshot is authoritative. If interrupted here, resume can
      // recreate the candidate from the completed checkpoint without requests.
      renameSync(stagedBaseline, path)
      syncPath(directory)
      renameSync(stagedCandidate, out)
      syncPath(runDir)
    } finally {
      rmSync(stagedBaseline, { force: true })
      rmSync(stagedCandidate, { force: true })
    }
  }
}
