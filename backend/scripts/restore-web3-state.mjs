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
const authorized = ['--prepare-authorized-restore', '--complete-authorized-restore'].includes(
  process.argv[2]
)
if (
  process.argv.length !== (authorized ? 6 : 4) ||
  (!authorized &&
    !['--confirm-isolated-restore', '--reconcile-references'].includes(process.argv[2])) ||
  !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(process.argv[3]) ||
  !process.env.PRIVATE_RESTORE_DATABASE_URL_FILE ||
  !process.env.PRIVATE_RESTORE_FILE_CONFIG_FILE ||
  !process.env.WEB3_SECURITY_LEDGER_OWNER_URL_FILE ||
  !process.env.PRIVATE_BACKUP_DIRECTORY
)
  throw new Error(
    'Explicit restore backupID or reference-reconciliation runID, restore DB, isolated file store, owner ledger credentials and backup directory required'
  )
function restoreTargetUrl(file) {
  try {
    return new URL(protectedText(file))
  } catch {
    throw new Error('AUTHORIZED_RESTORE_TARGET_URL')
  }
}
const r = await lifecycleRuntime({ connectSource: false }),
  targetUrl = restoreTargetUrl(process.env.PRIVATE_RESTORE_DATABASE_URL_FILE),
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
  if (process.argv[2] === '--confirm-isolated-restore' && r.config.web3.securityCheckpoint)
    throw new Error('AUTHORIZED_RESTORE_REQUIRED_USE_PREPARE_COMPLETE')
  const recovery = new PrivateRecoveryService(
    backup,
    witness,
    r.config.web3,
    new DualChainObserver(r.config.web3, r.config.web3.chainDeployment)
  )
  if (authorized) {
    try {
      const { runAuthorizedRestore } = await import('./authorized-restore-runtime.mjs')
      await runAuthorizedRestore({
        operation: process.argv[2],
        id: process.argv[3],
        planFile: process.argv[4],
        materialFile: process.argv[5],
        runtime: r,
        backup,
        recovery,
        witness,
        target,
        targetUrl,
        store: new GaragePrivateObjectStore(fileConfig.store)
      })
    } catch (error) {
      // Grant/signature/parser errors must not disclose signed documents or
      // owner credentials. Preserve only bounded protocol status codes.
      const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(error.message)
        ? error.message
        : 'AUTHORIZED_RESTORE_FAILED'
      process.stderr.write(code + '\n')
      process.exitCode = 1
    }
  } else if (process.argv[2] === '--reconcile-references') {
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
    console.log(
      JSON.stringify({
        runId: gate.runId,
        status: 'references-reconciled',
        ...result,
        applicationOpened: false
      })
    )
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
