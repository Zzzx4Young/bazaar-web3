import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID, createHmac, createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture } from './helpers/database.mjs'
import { authorizedCliFixture } from './helpers/authorized-cli.mjs'
import { privateCliFixture } from './helpers/private-cli.mjs'

async function rejectStartup(f, override, pattern) {
  const proc = f.start('run-private-upload-gateway.mjs', [], override)
  const timer = setTimeout(() => proc.child.kill('SIGTERM'), 1000)
  let result
  try { result = await proc.done } finally { clearTimeout(timer) }
  assert.doesNotMatch(result.output, /gateway ready/, 'unsafe configuration must never bind')
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, pattern)
}

test('W03 actual gateway refuses missing independent lifecycle ledger', async (t) => {
  const f = await privateCliFixture(t)
  await rejectStartup(f, { PRIVATE_LIFECYCLE_CONFIG_FILE: undefined }, /independent private lifecycle/i)
})

test('W03 actual gateway refuses shared ledger database and isolated restore database', async (t) => {
  const f = await privateCliFixture(t)
  await f.put('lifecycle.json', { ...f.lifecycleInput, urlFile: f.env.DATABASE_URL_FILE })
  await rejectStartup(f, {}, /independent|share.*business/i)
  await f.put('lifecycle.json', f.lifecycleInput)
  const b = await f.backup.create()
  const restored = await f.restore(b.id)
  assert.equal(restored.code, 0, restored.output)
  await rejectStartup(f, { DATABASE_URL_FILE: await f.put('isolated-url', restored.url.toString()) }, /remains isolated/)
})

test('W03 actual gateway serves intact capability then rejects independent tombstone with stale business state', async (t) => {
  const f = await privateCliFixture(t)
  const market = await fixture(f.db)
  const orderId = await f.db.market.create(market.buyer, randomUUID(), market.input)
  const uploadId = randomUUID(), checkId = randomUUID(), versionId = randomUUID()
  await f.db.client.privateUpload.create({ data: { id: uploadId, accountId: market.seller, orderId, purpose: 'delivery', key: randomUUID(), requestHash: 'a'.repeat(64), tokenHash: 'b'.repeat(64), filename: 'fixture.pdf', contentType: 'application/pdf', declaredBytes: f.bytes.length, actualBytes: f.bytes.length, sha256: createHash('sha256').update(f.bytes).digest('hex'), objectKey: 'objects/' + market.seller + '/' + uploadId, status: 'ready', createdAt: new Date(), expiresAt: new Date(Date.now() + 60000), checkId } })
  await f.db.client.privateFileCheck.create({ data: { id: checkId, uploadId, report: { status: 'clean' } } })
  await f.db.client.privateFileVersion.create({ data: { id: versionId, uploadId, orderId, ownerId: market.seller, purpose: 'delivery', objectKey: 'objects/' + market.seller + '/' + uploadId, objectVersion: uploadId, sha256: createHash('sha256').update(f.bytes).digest('hex'), byteSize: f.bytes.length, contentType: 'application/pdf', filename: 'fixture.pdf', checkId } })
  const id = randomUUID(), expiresAt = new Date(Date.now() + 300000)
  const token = createHmac('sha256', f.key).update(JSON.stringify(['private-download-v1', id, versionId, expiresAt.toISOString()])).digest('base64url')
  await f.db.client.downloadGrant.create({ data: { id, orderId, versionId, actorId: market.buyer, purpose: 'delivery', issuedAt: new Date(expiresAt.getTime() - 300000), tokenHash: createHash('sha256').update(token).digest('hex'), expiresAt, basis: {} } })
  const proc = await f.gateway()
  const url = `${f.origin}/downloads/${id}?token=${token}`
  const before = await fetch(url)
  assert.equal(before.status, 200)
  assert.equal(await before.text(), f.bytes.toString())
  const count = f.objectReads()
  await f.p.ledger.append('claim', versionId, { claimId: randomUUID(), versionId })
  assert.equal(await f.db.client.privateFileDisposition.count(), 0, 'business DB intentionally predates deletion')
  const after = await fetch(url)
  assert.equal(after.status, 503, await after.text())
  assert.equal(f.objectReads(), count, 'tombstone denies before object transport')
  assert.equal((await f.db.client.privateUpload.findUniqueOrThrow({ where: { id: uploadId } })).status, 'ready')
  await proc.stop()
})

test('W03 actual gateway respects stored controlled profile and publication opening', async (t) => {
  const f = await privateCliFixture(t)
  await f.db.client.privateRecoveryState.create({ data: { singleton: true, runId: randomUUID(), backupId: randomUUID(), downloadEpoch: randomUUID(), status: 'active', checks: { controlledRecovery: true } } })
  await rejectStartup(f, {}, /CONTROLLED_CHECKPOINT_CONFIG_REQUIRED/)
  await f.db.client.privateRecoveryState.deleteMany()
  const pins = await f.checkpoints({ publication: true })
  const proc = await f.gateway()
  await proc.stop()
  // Only custodian changes the trusted declaration; runtime must fail closed.
  const { execFileSync } = await import('node:child_process')
  execFileSync('sudo', ['-n', 'rm', join(pins.trust, 'opening.json')])
  await rejectStartup(f, {}, /WALLET_UNAVAILABLE/)
})

test('W04 actual restore validates real signed wallet checkpoint before modifying target', async (t) => {
  const f = await authorizedCliFixture(t)
  const backup = f.backup, pins = f.pins
  assert.equal((await f.prepare()).code, 0)
  await f.signGrant()
  const good = { ...(await f.complete()), target: f.restored.target }
  assert.equal(good.code, 0, good.output)
  assert.equal((await good.target.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } })).status, 'isolated')
  await new f.LedgerWitness(f.wallet.client, f.wallet.id, f.env.WEB3_SECURITY_WITNESS_DIR).verify()
  const before = await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8')
  const { execFileSync } = await import('node:child_process')
  // Corrupt the actual custodian document signature, never substitute a guard.
  execFileSync('sudo', ['-n', 'sh', '-c', 'printf "%s" "$1" > "$2"', 'sh', JSON.stringify({ ...pins.walletPin.document, signature: 'A'.repeat(88) }), pins.walletPin.options.checkpointFile])
  const rejected = await f.restore(backup.id)
  assert.equal(rejected.code, 1, rejected.output)
  assert.match(rejected.output, /AUTHORIZED_RESTORE_REQUIRED_USE_PREPARE_COMPLETE/)
  const [tables] = await rejected.target.client.$queryRaw`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=${f.db.schema}`
  assert.equal(tables.n, 0)
  assert.equal(await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8'), before)
})

test('W04 actual restore rejects a corrupt wallet checkpoint before touching the fresh target', async (t) => {
  const f = await authorizedCliFixture(t)
  const pins = f.pins
  const before = await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8')
  const [epoch] = await f.wallet.client.$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta"`
  const { execFileSync } = await import('node:child_process')
  const signature = Buffer.from(pins.walletPin.document.signature, 'base64')
  signature[0] ^= 1
  execFileSync('sudo', ['-n', 'sh', '-c', 'printf "%s" "$1" > "$2"', 'sh', JSON.stringify({
    ...pins.walletPin.document, signature: signature.toString('base64')
  }), pins.walletPin.options.checkpointFile])
  const rejected = { ...(await f.prepare()), target: f.restored.target }
  assert.equal(rejected.code, 1, rejected.output)
  assert.match(rejected.output, /INVALID_RECOVERY_SIGNATURE/)
  const [tables] = await rejected.target.client.$queryRaw`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=${f.db.schema}`
  assert.equal(tables.n, 0, 'invalid wallet authority must fail before pg_restore')
  assert.equal(await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8'), before)
  const [after] = await f.wallet.client.$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta"`
  assert.equal(after.recoveryEpoch, epoch.recoveryEpoch)
})

test('W04 actual restore supports enrolled publication ledger and keeps writes witnessed', async (t) => {
  const f = await authorizedCliFixture(t, { publication: true })
  const before = JSON.parse(await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8'))
  assert.equal((await f.prepare()).code, 0)
  await f.signGrant()
  const restored = { ...(await f.complete()), target: f.restored.target }
  assert.equal(restored.code, 0, restored.output)
  const after = JSON.parse(await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8'))
  assert.ok(after.sequence > before.sequence)
  await new f.LedgerWitness(f.wallet.client, f.wallet.id, f.env.WEB3_SECURITY_WITNESS_DIR, 'wallet', undefined, { environmentId: after.publicationEnvironmentId }).verify()
  const [rows] = await f.wallet.client.$queryRaw`SELECT count(*)::int AS n FROM "LedgerPublicationOutbox" WHERE "sequence"=${after.sequence}::bigint`
  assert.equal(rows.n, 1)
  assert.equal((await restored.target.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } })).status, 'isolated')
})
