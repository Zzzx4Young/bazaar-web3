#!/usr/bin/env node
// This command never opens the restored service. Full probes and explicit owner
// opening are a separate step; no --force or arbitrary existing target.
import { readPrivateFileConfig } from '../dist/delivery-files/config.js'
import { GaragePrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { PrivateBackupService } from '../dist/delivery-files/private-backup.js'
import { PrivateRecoveryService } from '../dist/delivery-files/private-recovery.js'
import { requireLedgerWitness } from '../dist/auth/ledger-witness.js'
import { assertStoredRecoveryProfile } from '../dist/auth/recovery-profile.js'
import { DatabaseService } from '../dist/database/database.service.js'
import { DualChainObserver } from '../dist/web3/chain-observer.js'
import { protectedText } from '../dist/delivery-files/lifecycle-config.js'
import { lifecycleRuntime, backupKey } from './private-lifecycle-runtime.mjs'
if (
  process.argv.length !== 4 ||
  !['--confirm-isolated-restore', '--reconcile-references'].includes(process.argv[2]) ||
  !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(process.argv[3]) ||
  !process.env.PRIVATE_RESTORE_DATABASE_URL_FILE ||
  !process.env.PRIVATE_RESTORE_FILE_CONFIG_FILE ||
  !process.env.WEB3_SECURITY_LEDGER_OWNER_URL_FILE ||
  !process.env.PRIVATE_BACKUP_DIRECTORY
)
  throw new Error(
    'Explicit restore backupID or reference-reconciliation runID, restore DB, isolated file store, owner ledger credentials and backup directory required'
  )
const r = await lifecycleRuntime({ connectSource: false }),
  targetUrl = new URL(protectedText(process.env.PRIVATE_RESTORE_DATABASE_URL_FILE)),
  target = new DatabaseService(targetUrl.toString()),
  security = new DatabaseService(protectedText(process.env.WEB3_SECURITY_LEDGER_OWNER_URL_FILE))
try {
  await target.onModuleInit()
  await security.onModuleInit()
  const fileConfig = readPrivateFileConfig(
    { ...process.env, PRIVATE_FILE_CONFIG_FILE: process.env.PRIVATE_RESTORE_FILE_CONFIG_FILE },
    r.config.appOrigin
  )
  if (!fileConfig) throw new Error('Isolated restore file configuration required')
  if (
    fileConfig.store.endpoint === r.config.privateFiles.store.endpoint &&
    fileConfig.store.bucket === r.config.privateFiles.store.bucket
  )
    throw new Error('Restore must use a separate private bucket')
  const backup = new PrivateBackupService(
    r.source.client,
    r.sourceUrl,
    r.store,
    r.ledger,
    backupKey(),
    process.env.PRIVATE_BACKUP_DIRECTORY
  )
  const witness = requireLedgerWitness(security.client, r.config.web3)
  const recovery = new PrivateRecoveryService(
    backup,
    witness,
    r.config.web3,
    new DualChainObserver(r.config.web3, r.config.web3.chainDeployment)
  )
  if (process.argv[2] === '--reconcile-references') {
    if (
      !/^\/bazaar_web3_restore_[a-f0-9]{16,40}$/.test(targetUrl.pathname) ||
      targetUrl.pathname === r.sourceUrl.pathname
    )
      throw new Error('Explicit isolated restore database required')
    const gate = await target.client.privateRecoveryState.findUniqueOrThrow({
      where: { singleton: true }
    })
    if (!['isolated', 'verified'].includes(gate.status))
      throw new Error('Isolated recovery required')
    if (gate.runId !== process.argv[3] || gate.checks?.database !== targetUrl.pathname)
      throw new Error('Recovery run or target database mismatch')
    const manifest = await backup.read(gate.backupId)
    if (targetUrl.searchParams.get('schema') !== manifest.schema)
      throw new Error('Recovery target schema mismatch')
    await assertStoredRecoveryProfile(target.client, r.config)
    await witness.verify()
    // Owner-requested recovery action only. Never automatically excuse an old
    // independent fact missing from the restored business database.
    const result = await recovery.reconcileReferences(target.client)
    console.log(JSON.stringify({
      runId: gate.runId,
      status: 'references-reconciled',
      ...result,
      applicationOpened: false
    }))
  } else {
    const result = await recovery.restoreIsolated(
      process.argv[3],
      target.client,
      targetUrl,
      new GaragePrivateObjectStore(fileConfig.store)
    )
    console.log(
      JSON.stringify({
        runId: result.runId,
        backupId: result.manifest.id,
        status: 'isolated',
        missing: result.missing
      })
    )
  }
} finally {
  await target.onModuleDestroy()
  await security.onModuleDestroy()
  await r.close()
}
