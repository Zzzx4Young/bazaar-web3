import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { partitionDatabaseTestSuites } from './ci-test-groups.mjs'

const requested = process.argv[2] ?? 'auto'
const files = (await readdir(new URL('../tests/', import.meta.url)))
  .filter((f) => f.endsWith('.integration.mjs'))
  .sort()
const suites = partitionDatabaseTestSuites(files)

let port = null
if (process.env.TEST_DATABASE_URL) {
  try {
    port = Number(new URL(process.env.TEST_DATABASE_URL).port || 5432)
  } catch {
    port = null
  }
}

let mode = requested
if (mode === 'auto') {
  mode = port === 55432 ? 'shared-db' : 'all-db'
}

let selected
let deferred
if (mode === 'shared-db') {
  selected = suites['shared-db']
  deferred = [
    {
      suite: 'web3-db',
      count: suites['web3-db'].length,
      reason: 'requires dedicated Web3 test DB port via scripts/with-web3-test-db.mjs (refuses 55432)'
    },
    {
      suite: 'private-files',
      count: suites['private-files'].length,
      reason: 'requires isolated Garage and scanner images via scripts/with-private-file-test.mjs'
    }
  ]
} else if (mode === 'web3-db') {
  selected = suites['web3-db']
  deferred = [
    {
      suite: 'shared-db',
      count: suites['shared-db'].length,
      reason: 'not selected (run via npm run test:db:shared or all-db)'
    },
    {
      suite: 'private-files',
      count: suites['private-files'].length,
      reason: 'requires isolated Garage and scanner images via scripts/with-private-file-test.mjs'
    }
  ]
} else if (mode === 'all-db') {
  selected = [...suites['shared-db'], ...suites['web3-db']].sort()
  deferred = [
    {
      suite: 'private-files',
      count: suites['private-files'].length,
      reason: 'requires isolated Garage and scanner images via scripts/with-private-file-test.mjs'
    }
  ]
} else {
  throw new Error(`Unsupported database test suite: ${mode} (expected auto, shared-db, web3-db, or all-db)`)
}

console.error(
  JSON.stringify({
    event: 'db_test_suite_selection',
    requested,
    resolvedMode: mode,
    databasePort: port,
    selectedCount: selected.length,
    totalIntegrationFiles: files.length,
    deferred
  })
)

const child = spawn(
  process.execPath,
  ['--test', '--test-concurrency=1', ...selected.map((f) => 'tests/' + f)],
  { env: process.env, stdio: 'inherit' }
)
const code = await new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('exit', (exitCode) => resolve(exitCode ?? 1))
})
process.exitCode = code
