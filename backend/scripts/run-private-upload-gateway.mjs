#!/usr/bin/env node
import { DownloadService } from '../dist/delivery-files/download.service.js'
import { readConfig } from '../dist/config.js'
import { DatabaseService } from '../dist/database/database.service.js'
import { PrivateFileService } from '../dist/delivery-files/upload.service.js'
import { GaragePrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { createPrivateUploadGateway } from '../dist/delivery-files/upload-gateway.js'
import { PrivateLifecycleLedger } from '../dist/delivery-files/deletion-ledger.js'
import { assertPrivateLedgerGrants } from '../dist/delivery-files/private-ledger-grants.js'
import { createWitnessCheckpointGuard } from '../dist/auth/recovery-authority.js'
import { assertStoredRecoveryProfile } from '../dist/auth/recovery-profile.js'
import {
  readPublicationOpening,
  runtimePublicationOptions
} from '../dist/auth/publication-runtime.js'

const config = readConfig(process.env),
  files = config.privateFiles,
  lifecycle = config.privateLifecycle
if (!files) throw new Error('Explicit private upload configuration required')
if (!config.web3 || !lifecycle)
  throw new Error('Explicit independent private lifecycle ledger required')
const address = new URL(files.uploadOrigin)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname))
  throw new Error('Gateway binds loopback only; configure TLS through a separate ingress')
const businessUrl = new URL(config.databaseUrl),
  ledgerUrl = new URL(lifecycle.url)
if (businessUrl.host === ledgerUrl.host && businessUrl.pathname === ledgerUrl.pathname)
  throw new Error('Private lifecycle ledger must not share the business database')
const db = new DatabaseService(config.databaseUrl, config.databasePool),
  ledgerDb = new DatabaseService(lifecycle.url, { ...config.databasePool, max: 2 })
let server
let closing = false
const close = async () => {
  if (closing) return
  closing = true
  if (server?.listening) {
    server.closeIdleConnections()
    await new Promise((done) => server.close(done))
  }
  await Promise.all([db.onModuleDestroy(), ledgerDb.onModuleDestroy()])
}
try {
  await db.onModuleInit()
  await assertStoredRecoveryProfile(db.client, config)
  if (config.web3.publication) await readPublicationOpening(config.web3.publication)
  const isRestoreDatabase = businessUrl.pathname.startsWith('/bazaar_web3_restore_')
  const gate = await db.client.privateRecoveryState.findUnique({ where: { singleton: true } })
  const gateDb = gate?.checks?.database
  if (
    (isRestoreDatabase && (!gate || gate.status !== 'active' || gateDb !== businessUrl.pathname)) ||
    (gate && (gate.status !== 'active' || (typeof gateDb === 'string' && gateDb !== businessUrl.pathname)))
  )
    throw new Error('Recovery database remains isolated')
  await ledgerDb.onModuleInit()
  await assertPrivateLedgerGrants(ledgerDb.client, Boolean(lifecycle.publication))
  const ledger = new PrivateLifecycleLedger(
    ledgerDb.client,
    lifecycle.ledgerId,
    lifecycle.witnessDirectory,
    undefined,
    lifecycle.checkpoint ? createWitnessCheckpointGuard(lifecycle.checkpoint) : undefined,
    runtimePublicationOptions(lifecycle.publication, 'private-files', lifecycle.ledgerId)
  )
  await ledger.verify()
  const store = new GaragePrivateObjectStore(files.store)
  server = createPrivateUploadGateway(
    new PrivateFileService(
      db.client,
      store,
      files.budget,
      files.uploadKey,
      undefined,
      config.web3.publication
    ),
    config.appOrigin,
    new DownloadService(
      db.client,
      config.web3,
      store,
      files.uploadOrigin,
      files.uploadKey,
      undefined,
      ledger
    )
  )
  await new Promise((done, reject) => {
    server.once('error', reject)
    server.listen(Number(address.port || 80), '127.0.0.1', done)
  })
  process.stdout.write('Private upload gateway ready on configured loopback origin\n')
  process.on('SIGTERM', () => { void close() })
  process.on('SIGINT', () => { void close() })
} catch (error) {
  await close()
  throw error
}
