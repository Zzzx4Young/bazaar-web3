// Exhaustive, disjoint partitions. Resource-dependent tests have a separate mandatory job.
const privateFiles = [
  'file-check-capacity.integration.mjs',
  'file-check-product-capacity.integration.mjs',
  'file-check-resource.integration.mjs',
  'private-file-garage.integration.mjs'
]

// Integration tests that create owned databases or run Web3 recovery/CLI fixtures and
// explicitly refuse shared port 55432 (must run via with-web3-test-db.mjs on a dedicated port).
export const web3DedicatedFiles = [
  'authorized-private-cli.integration.mjs',
  'epoch-transition-budget.integration.mjs',
  'epoch-transition-process.integration.mjs',
  'epoch-transition-tamper.integration.mjs',
  'epoch-transition.integration.mjs',
  'owned-database-checkpoint.integration.mjs',
  'owned-database-cleanup.integration.mjs',
  'payment-recovery-epoch.integration.mjs',
  'private-backup.integration.mjs',
  'private-cli-references.integration.mjs',
  'private-cli.integration.mjs',
  'private-ledger-provision.integration.mjs',
  'private-reference-commit.integration.mjs',
  'private-reference-recovery.integration.mjs',
  'publication-service-entrypoints.integration.mjs',
  'wallet-provision.integration.mjs'
]

export function partitionDatabaseTestSuites(files) {
  if (new Set(files).size !== files.length) throw new Error('Duplicate integration test name')
  for (const name of privateFiles)
    if (!files.includes(name)) throw new Error('Missing required integration test: ' + name)
  for (const name of web3DedicatedFiles)
    if (!files.includes(name)) throw new Error('Missing required Web3 dedicated integration test: ' + name)
  const privateSet = new Set(privateFiles)
  const web3Set = new Set(web3DedicatedFiles)
  for (const name of web3Set)
    if (privateSet.has(name)) throw new Error('Overlapping integration test group: ' + name)
  const shared = files.filter((f) => !privateSet.has(f) && !web3Set.has(f)).sort()
  return {
    'shared-db': shared,
    'web3-db': [...web3DedicatedFiles].sort(),
    'private-files': [...privateFiles]
  }
}

export function partitionIntegrationTests(files) {
  const suites = partitionDatabaseTestSuites(files)
  const database = [...suites['shared-db'], ...suites['web3-db']].sort()
  return {
    'database-a': database.filter((_, i) => i % 2 === 0),
    'database-b': database.filter((_, i) => i % 2 === 1),
    'private-files': [...suites['private-files']]
  }
}
export function requirePrivateChecks(env) {
  for (const key of ['PRIVATE_FILE_CHECK_IMAGE', 'PRIVATE_FILE_CONTROL_IMAGE',
    'PRIVATE_FILE_CAPACITY_SAMPLES', 'PRIVATE_GARAGE_ENDPOINT', 'PRIVATE_GARAGE_BUCKET',
    'PRIVATE_GARAGE_ACCESS_KEY_ID', 'PRIVATE_GARAGE_SECRET_KEY'])
    if (!env[key]) throw new Error('Missing required private-file check configuration: ' + key)
}
