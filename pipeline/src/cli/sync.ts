import 'dotenv/config'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { qualityReport } from '../agent/bundle.js'
import { readDictionary } from '../mapping/dictionary.js'
import { publishCategories } from '../mapping/scope.js'
import { mappingDir, sourcesDir, syncOutDir } from '../paths.js'
import { readSourceFile } from '../source-file.js'
import { ArbuzSkipLimitError, assertFresh, buildSyncBundle } from '../sync/sync.js'
import { STORE_CODES, type StoreCode } from '../types.js'

// Обязательные сети; список меняется через env без правки кода
const required = (process.env.SYNC_STORES ?? 'MAGNUM,GRAMAD,FMART').split(',').map((s) => s.trim()) as StoreCode[]
if (!required.every((s) => STORE_CODES.includes(s))) throw new Error(`SYNC_STORES invalid: ${required.join(',')}`)
const maxAge = Number(process.env.SYNC_MAX_SOURCE_AGE_HOURS ?? 36)

const files = required.map((s) => readSourceFile(resolve(sourcesDir(), `${s.toLowerCase()}.json`)))
assertFresh(files, required, new Date(), maxAge)
const dict = readDictionary(resolve(mappingDir(), 'dictionary.json'))
const outDir = syncOutDir()
mkdirSync(outDir, { recursive: true })
let built: ReturnType<typeof buildSyncBundle>
try {
  built = buildSyncBundle(files, dict, new Date().toISOString(), publishCategories())
} catch (error) {
  // Порог пропуска превышен: публикации нет, но список нужен для PR со словарём, а счётчик попадёт в файл прогона
  if (error instanceof ArbuzSkipLimitError) {
    writeFileSync(resolve(outDir, 'unmapped.json'), JSON.stringify(error.unmapped, null, 2), 'utf8')
    writeFileSync(resolve(outDir, 'skipped-unmapped.json'), JSON.stringify(error.skippedUnmapped), 'utf8')
  }
  throw error
}
const { bundle, unmapped, skippedUnmapped } = built
writeFileSync(resolve(outDir, 'bundle.json'), JSON.stringify(bundle), 'utf8')
writeFileSync(resolve(outDir, 'unmapped.json'), JSON.stringify(unmapped, null, 2), 'utf8')
writeFileSync(resolve(outDir, 'skipped-unmapped.json'), JSON.stringify(skippedUnmapped), 'utf8')
console.log(qualityReport(bundle))
console.log(`[sync] unmapped: ${unmapped.length} → ${resolve(outDir, 'unmapped.json')}`)
if (required.includes('ARBUZ')) console.log(`[sync] arbuz skipped unmapped: ${skippedUnmapped.ARBUZ ?? 0}`)
