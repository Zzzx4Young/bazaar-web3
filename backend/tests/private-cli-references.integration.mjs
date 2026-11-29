import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture } from './helpers/database.mjs'
import { privateCliFixture } from './helpers/private-cli.mjs'

// Real owner-requested CLI action; no implicit reference repair or recovery opening.
async function runReferenceCli(f, restored, runId) {
  const proc = f.start('restore-web3-state.mjs', ['--reconcile-references', runId], restored.recoveryEnv)
  const timer = setTimeout(() => proc.child.kill('SIGTERM'), 45000)
  try { return await proc.done } finally { clearTimeout(timer) }
}

test('W04 explicit reference CLI drains committed tail once and keeps recovery isolated', async (t) => {
  const f = await privateCliFixture(t)
  const market = await fixture(f.db)
  const orderId = await f.db.market.create(market.buyer, randomUUID(), market.input)
  await f.db.client.order.update({ where: { id: orderId }, data: { settlementMode: 'testnet_escrow' } })
  const backup = await f.backup.create()
  const restored = await f.restore(backup.id)
  assert.equal(restored.code, 0, restored.output)
  const gate = await restored.target.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } })
  const id = randomUUID()
  // Owner-seeded durable recovery row models a producer commit with ledger append
  // pending. The CLI must call the real W02 reconciler, never recreate the row.
  await restored.target.client.evidenceRecord.create({ data: {
    id, orderId, submitterId: market.buyer, key: randomUUID(), text: 'committed recovery tail'
  } })
  assert.equal(await f.p.ledger.find('evidence', id), null)
  const wrongRun = await runReferenceCli(f, restored, randomUUID())
  assert.equal(wrongRun.code, 1, wrongRun.output)
  assert.match(wrongRun.output, /Recovery run or target database mismatch/)
  assert.equal(await f.p.ledger.find('evidence', id), null)
  await restored.target.client.privateRecoveryState.update({ where: { singleton: true }, data: {
    checks: { ...gate.checks, database: '/wrong-restored-target' }
  } })
  const wrongTarget = await runReferenceCli(f, restored, gate.runId)
  assert.equal(wrongTarget.code, 1, wrongTarget.output)
  assert.match(wrongTarget.output, /Recovery run or target database mismatch/)
  await restored.target.client.privateRecoveryState.update({ where: { singleton: true }, data: { checks: gate.checks } })
  const result = await runReferenceCli(f, restored, gate.runId)
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /references-reconciled/)
  assert.equal((await f.p.ledger.find('evidence', id)).payload.orderId, orderId)
  const before = (await f.p.ledger.records('evidence')).length
  const again = await runReferenceCli(f, restored, gate.runId)
  assert.equal(again.code, 0, again.output)
  assert.equal((await f.p.ledger.records('evidence')).length, before)
  assert.equal((await restored.target.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } })).status, 'isolated')
})

test('W04 explicit reference CLI rejects real historical loss and an active target', async (t) => {
  const f = await privateCliFixture(t)
  const backup = await f.backup.create()
  const restored = await f.restore(backup.id)
  assert.equal(restored.code, 0, restored.output)
  const gate = await restored.target.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } })
  const id = randomUUID()
  await f.p.ledger.append('evidence', id, {
    id, orderId: randomUUID(), versionId: null, deliveryReferenceId: null, bodyHash: 'a'.repeat(64)
  })
  const rejected = await runReferenceCli(f, restored, gate.runId)
  assert.equal(rejected.code, 1, rejected.output)
  assert.match(rejected.output, /Independent references conflict/)
  assert.equal(await restored.target.client.evidenceRecord.count(), 0)
  assert.equal((await f.p.ledger.records('evidence')).length, 1)
  await restored.target.client.privateRecoveryState.update({ where: { singleton: true }, data: {
    checks: { ...gate.checks, controlledRecovery: true }
  } })
  const downgrade = await runReferenceCli(f, restored, gate.runId)
  assert.equal(downgrade.code, 1, downgrade.output)
  assert.match(downgrade.output, /CONTROLLED_CHECKPOINT_CONFIG_REQUIRED/)
  assert.equal((await f.p.ledger.records('evidence')).length, 1)
  await restored.target.client.privateRecoveryState.update({ where: { singleton: true }, data: { status: 'active' } })
  const active = await runReferenceCli(f, restored, gate.runId)
  assert.equal(active.code, 1, active.output)
  assert.match(active.output, /Isolated recovery required/)
})
