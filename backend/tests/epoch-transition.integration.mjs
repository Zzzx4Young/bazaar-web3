import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LedgerWitness } from '../dist/auth/ledger-witness.js'
import { epochFixture as setup } from './helpers/epoch-transition.mjs'

test('epoch PG: real pinned pre/post guard, independent consumed proof, expired committed retry and later wallet work', async () => {
  const t = await setup()
  try {
    const before = await readFile(join(t.root, 'witness/head.json'), 'utf8')
    assert.equal((await t.handler().apply(t.plan)).epoch, t.plan.newEpoch)
    assert.notEqual(await readFile(join(t.root, 'witness/head.json'), 'utf8'), before)
    assert.equal((await t.journal.readReceipts()).length, 1)
    t.advance(600000)
    assert.equal((await t.handler().apply(t.plan)).epoch, t.plan.newEpoch)
    assert.equal((await t.journal.readReceipts()).length, 1)
    await t.witness.run(
      (tx) =>
        tx.$executeRaw`INSERT INTO "WalletLedgerClaim" ("chainId","address","accountId","operationId") VALUES (11155111,${'0x' + '1'.repeat(40)},${randomUUID()}::uuid,${randomUUID()}::uuid)`
    )
    await new LedgerWitness(
      t.security.client,
      t.security.id,
      join(t.root, 'witness'),
      'wallet',
      t.guard
    ).verify()
    await assert.rejects(t.handler().apply({ ...t.plan, runId: randomUUID() }))
  } finally {
    await t.close()
  }
})

test('epoch PG: post-consumption rollback burns grant; same grant cannot retry', async () => {
  const t = await setup()
  try {
    await assert.rejects(
      t
        .handler({
          checkpointHook: async (stage) => {
            if (stage === 'after-epoch-consumption') throw new Error('crash-before-effect')
          }
        })
        .apply(t.plan),
      /WALLET_UNAVAILABLE/
    )
    assert.equal(await t.security.ledger.recoveryEpoch(), t.security.epoch)
    assert.equal((await t.journal.readReceipts()).length, 1)
    await assert.rejects(t.handler().apply(t.plan), /WALLET_UNAVAILABLE/)
    assert.equal(
      (await t.security.client.$queryRaw`SELECT count(*)::int AS n FROM "WalletLedgerEvent"`)[0].n,
      0
    )
  } finally {
    await t.close()
  }
})

test('epoch PG: changed accepted head and non-epoch metadata are rejected before consumption', async () => {
  const t = await setup()
  try {
    await t.witness.run(
      (tx) =>
        tx.$executeRaw`INSERT INTO "WalletLedgerClaim" ("chainId","address","accountId","operationId") VALUES (11155111,${'0x' + '2'.repeat(40)},${randomUUID()}::uuid,${randomUUID()}::uuid)`
    )
    await assert.rejects(t.handler().apply(t.plan), /WALLET_UNAVAILABLE/)
    assert.equal((await t.journal.readReceipts()).length, 0)
    await t.signGrant({ ...t.payload, afterMeta: { ...t.payload.afterMeta, maintenance: true } })
    await assert.rejects(t.handler().apply(t.plan))
    await t.witness.verify()
  } finally {
    await t.close()
  }
})

test('epoch PG enrolled publication: normalized accepted head, exact transition and future outbox/guard continuity', async () => {
  const t = await setup(true)
  try {
    const initial = JSON.parse(await readFile(join(t.root, 'witness/head.json'), 'utf8'))
    assert.equal(initial.publicationEnvironmentId, 'epoch-local')
    assert.deepEqual(Object.keys(t.payload.acceptedHead).sort(), [
      'digest',
      'ledgerId',
      'sequence',
      'version'
    ])
    await t.handler().apply(t.plan)
    await t.witness.run(
      (tx) =>
        tx.$executeRaw`INSERT INTO "WalletLedgerClaim" ("chainId","address","accountId","operationId") VALUES (11155111,${'0x' + '3'.repeat(40)},${randomUUID()}::uuid,${randomUUID()}::uuid)`
    )
    const head = JSON.parse(await readFile(join(t.root, 'witness/head.json'), 'utf8'))
    assert.equal(head.sequence, 2)
    const [outbox] = await t.security.client
      .$queryRaw`SELECT count(*)::int AS n FROM "LedgerPublicationOutbox"`
    assert.equal(outbox.n, 3)
    await new LedgerWitness(
      t.security.client,
      t.security.id,
      join(t.root, 'witness'),
      'wallet',
      t.guard,
      t.pubOptions
    ).verify()
    t.advance(600000)
    await t.handler().apply(t.plan)
    await assert.rejects(
      t.handler({ configurationVersion: 'another-config' }).apply(t.plan),
      /WALLET_UNAVAILABLE/
    )
    await assert.rejects(
      t.handler().apply({ ...t.plan, target: { ...t.plan.target, schemaOid: '99999' } }),
      /WALLET_UNAVAILABLE/
    )
  } finally {
    await t.close()
  }
})
