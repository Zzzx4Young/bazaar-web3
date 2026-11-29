import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { retentionFixture } from './helpers/retention.mjs'
import { PrivateBackupService } from '../dist/delivery-files/private-backup.js'
import { PrivateRecoveryService } from '../dist/delivery-files/private-recovery.js'
import { LocalPrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { DatabaseService } from '../dist/database/database.service.js'
import { createOwnedDatabase, withTestCleanup } from './helpers/owned-database.mjs'

const h = (n) => '0x' + n.toString(16).padStart(64, '0')
// Use real wallet/payment basis and real validate, with a deterministic finalized
// chain observer. A funded-then-unregistered-refund has no delivery mapping.
async function recoveryFixture() {
  const witnessRoot = await mkdtemp(join(tmpdir(), 'w02-wallet-witness-'))
  const t = await retentionFixture(
    {
      state: 'Refunded',
      deliveredAt: '0',
      credentialId: h(0),
      deliveryVersion: h(0),
      manifestCommitment: h(0)
    },
    { witnessDirectory: witnessRoot }
  )
  const state = t.state
  const intent = await t.db.client.paymentIntent.findFirstOrThrow({ where: { orderId: t.orderId } })
  const terms = await t.db.client.paymentOrderTerms.findUniqueOrThrow({
    where: { orderId: t.orderId }
  })
  await t.security.witness.run(async (tx) => {
    await tx.$executeRaw`INSERT INTO "PaymentLedgerIntent" ("id","orderId","listingId","stockId","scope","digest","termsHash","recoveryEpoch","permit")
      VALUES (${intent.id}::uuid,${t.orderId}::uuid,${terms.listingId}::uuid,${terms.stockId},${t.scope},${intent.digest},${terms.termsHash},${terms.recoveryEpoch}::uuid,${JSON.stringify(intent.permit)}::jsonb)`
    await tx.$executeRaw`INSERT INTO "PaymentLedgerHead" ("scope","listingId","stockId","intentId") VALUES (${t.scope},${terms.listingId}::uuid,${terms.stockId},${intent.id}::uuid)`
  })
  const r = new PrivateRecoveryService(
    { ledger: t.p.ledger, store: t.store },
    t.security.witness,
    t.config,
    {
      deployment: t.config.chainDeployment,
      readVerifiedSnapshot: async () => ({ height: '10', hash: h(13) }),
      verifyDeployment: async () => {},
      readOrder: async () => state
    }
  )
  const runId = randomUUID()
  await t.db.client.privateRecoveryState.create({
    data: {
      singleton: true,
      runId,
      backupId: randomUUID(),
      downloadEpoch: randomUUID(),
      status: 'isolated',
      checks: { database: t.db.url.pathname }
    }
  })
  await t.db.client.scanCheckpoint.updateMany({ data: { status: 'recovering' } })
  await t.db.client.session.updateMany({ data: { revokedAt: new Date() } })
  return {
    ...t,
    r,
    runId,
    async close() {
      await t.close()
      await rm(witnessRoot, { recursive: true, force: true })
    }
  }
}

test('M05 native restore preserves controlledRecovery true when runtime config is false', async () => {
  const t = await retentionFixture(),
    root = await mkdtemp(join(tmpdir(), 'w02-ratchet-'))
  let owned, target, restoreDatabaseUrl
  await withTestCleanup(async () => {
    await t.db.client.privateRecoveryState.create({
      data: {
        singleton: true,
        runId: randomUUID(),
        backupId: randomUUID(),
        downloadEpoch: randomUUID(),
        status: 'active',
        checks: { controlledRecovery: true, staleVerified: 'must disappear' }
      }
    })
    const b = new PrivateBackupService(
      t.db.client,
      t.db.url,
      t.store,
      t.p.ledger,
      randomBytes(32),
      root
    )
    const m = await b.create(),
      name = 'bazaar_web3_restore_' + randomUUID().replaceAll('-', '')
    owned = await createOwnedDatabase(t.db, name)
    const url = new URL(t.db.url)
    url.pathname = '/' + name
    restoreDatabaseUrl = url.toString()
    target = new DatabaseService(url.toString())
    await target.onModuleInit()
    await mkdir(join(root, 'objects'), { mode: 0o700 })
    const wallet = {
      client: t.security.client,
      ledgerId: t.security.id,
      verify: async () => {},
      run: (work) => t.security.client.$transaction(work)
    }
    const r = new PrivateRecoveryService(b, wallet, { ...t.config, controlledRecovery: false }, {})
    await r.restoreIsolated(
      m.id,
      target.client,
      url,
      new LocalPrivateObjectStore(join(root, 'objects'))
    )
    const gate = await target.client.privateRecoveryState.findUniqueOrThrow({
      where: { singleton: true }
    })
    assert.equal(gate.checks.controlledRecovery, true)
    assert.equal(gate.checks.staleVerified, undefined)
    const { assertStoredRecoveryProfile } = await import('../dist/auth/recovery-profile.js')
    await assert.rejects(
      assertStoredRecoveryProfile(target.client, { web3: { controlledRecovery: false } }),
      /CONTROLLED_CHECKPOINT_CONFIG_REQUIRED/
    )
  }, [
    ['restore client', async () => target?.onModuleDestroy()],
    [
      'owned restore database',
      async () => {
        if (!owned) return
        // The existing owner-safe cleanup refuses even transient autovacuum
        // sessions. Wait for our own restored DB to become idle; never terminate.
        for (let i = 0; i < 40; i++) {
          const rows = await t.db.client
            .$queryRaw`SELECT 1 FROM pg_stat_activity WHERE datname=${new URL(restoreDatabaseUrl).pathname.slice(1)}`
          if (!rows.length) break
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        await owned.drop()
      }
    ],
    ['source fixtures', () => t.close()],
    ['backup files', () => rm(root, { recursive: true, force: true })]
  ])
})

test('M06 actual reconcileRetention and validate clear only confirmed dynamic deletion blocks', async () => {
  const t = await recoveryFixture()
  try {
    const v = await t.version(),
      unknown = 'unconfirmed deletion:unknown'
    await t.db.client.privateRecoveryState.update({
      where: { singleton: true },
      data: {
        checks: { database: t.db.url.pathname, missing: ['unconfirmed deletion:' + v.id, unknown] }
      }
    })
    await t.r.reconcileRetention(t.db.client, t.store)
    const checked = await t.r.validate(t.db.client, t.store)
    assert.equal(checked.missing.includes('unconfirmed deletion:' + v.id), false)
    assert.equal(checked.missing.includes(unknown), true)
    assert.equal(
      (await t.db.client.privateFileGlobal.findUniqueOrThrow({ where: { singleton: true } }))
        .usedBytes,
      0n
    )
    await t.r.reconcileRetention(t.db.client, t.store)
    assert.equal(
      (await t.db.client.privateFileGlobal.findUniqueOrThrow({ where: { singleton: true } }))
        .usedBytes,
      0n
    )
  } finally {
    await t.close()
  }
})

test('M06 current-run deletion confirmation permits actual validate and open; quota releases once', async () => {
  const t = await recoveryFixture()
  try {
    const v = await t.version()
    await t.db.client.privateRecoveryState.update({
      where: { singleton: true },
      data: {
        checks: {
          database: t.db.url.pathname,
          missing: ['unconfirmed deletion:' + v.id],
          controlledRecovery: true
        }
      }
    })
    const opened = await t.r.open(t.db.client, t.store)
    assert.deepEqual(opened.missing, [])
    assert.equal(opened.controlledRecovery, true)
    assert.equal(
      (await t.db.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } }))
        .status,
      'active'
    )
    assert.equal(
      (await t.db.client.privateFileGlobal.findUniqueOrThrow({ where: { singleton: true } }))
        .usedBytes,
      0n
    )
    await t.r.open(t.db.client, t.store)
    assert.equal(
      (await t.db.client.privateFileGlobal.findUniqueOrThrow({ where: { singleton: true } }))
        .usedBytes,
      0n
    )
  } finally {
    await t.close()
  }
})

test('M06 copy failure remains isolated and retry confirms both stores without double accounting', async () => {
  const t = await recoveryFixture(),
    remove = t.store.deleteAndConfirm.bind(t.store)
  try {
    const v = await t.version()
    await t.db.client.privateRecoveryState.update({
      where: { singleton: true },
      data: {
        checks: {
          database: t.db.url.pathname,
          missing: [
            'unconfirmed deletion:' + v.id,
            'unconfirmed deletion:malformed',
            'unknown restore failure'
          ]
        }
      }
    })
    const copies = {
      ...t.store,
      read: t.store.read.bind(t.store),
      putOnce: t.store.putOnce.bind(t.store),
      assertRetentionSafety: t.store.assertRetentionSafety.bind(t.store),
      deleteAndConfirm: async () => {
        throw new Error('copy unavailable')
      }
    }
    await assert.rejects(t.r.reconcileRetention(t.db.client, copies), /copy unavailable/)
    const blocked = await t.r.validate(t.db.client, t.store)
    assert.ok(blocked.missing.includes('unconfirmed deletion:' + v.id))
    assert.equal(
      (await t.db.client.privateFileGlobal.findUniqueOrThrow({ where: { singleton: true } }))
        .usedBytes,
      BigInt(v.byteSize)
    )
    copies.deleteAndConfirm = remove
    await t.r.reconcileRetention(t.db.client, copies)
    const checked = await t.r.validate(t.db.client, t.store)
    assert.equal(checked.missing.includes('unconfirmed deletion:' + v.id), false)
    assert.ok(checked.missing.includes('unconfirmed deletion:malformed'))
    assert.ok(checked.missing.includes('unknown restore failure'))
    assert.equal(
      (await t.db.client.privateFileGlobal.findUniqueOrThrow({ where: { singleton: true } }))
        .usedBytes,
      0n
    )
  } finally {
    await t.close()
  }
})

test('W02 recovery: pending business facts fail validate, explicit drain repairs, and open rechecks business fence', async () => {
  const t = await recoveryFixture()
  try {
    const row = await t.db.client.evidenceRecord.create({
      data: {
        id: randomUUID(),
        orderId: t.orderId,
        submitterId: t.f.seller,
        key: randomUUID(),
        text: 'pending recovery'
      }
    })
    const first = await t.r.validate(t.db.client, t.store)
    assert.ok(first.missing.includes('pending private reference:evidence:' + row.id))
    await t.r.reconcileReferences(t.db.client)
    assert.deepEqual((await t.r.validate(t.db.client, t.store)).missing, [])
    const original = t.r.validate.bind(t.r)
    t.r.validate = async (...args) => {
      const checked = await original(...args)
      await t.db.client.evidenceRecord.create({
        data: {
          id: randomUUID(),
          orderId: t.orderId,
          submitterId: t.f.seller,
          key: randomUUID(),
          text: 'after validate'
        }
      })
      return checked
    }
    await assert.rejects(t.r.open(t.db.client, t.store), /FILE_UNAVAILABLE/)
    assert.notEqual(
      (await t.db.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } }))
        .status,
      'active'
    )
    t.r.validate = original
    await t.r.reconcileReferences(t.db.client)
    assert.deepEqual((await t.r.open(t.db.client, t.store)).missing, [])
  } finally {
    await t.close()
  }
})

test('W02 recovery: true missing historical evidence remains blocked through drain, validate and open', async () => {
  const t = await recoveryFixture()
  try {
    const row = await t.db.client.evidenceRecord.create({
      data: {
        id: randomUUID(),
        orderId: t.orderId,
        submitterId: t.f.seller,
        key: randomUUID(),
        text: 'lost'
      }
    })
    await t.r.reconcileReferences(t.db.client)
    await t.db.client.evidenceRecord.delete({ where: { id: row.id } })
    await assert.rejects(t.r.reconcileReferences(t.db.client), /conflict/)
    assert.ok((await t.r.validate(t.db.client, t.store)).missing.some((s) => s.includes(row.id)))
    await assert.rejects(t.r.open(t.db.client, t.store), /incomplete/)
    await t.db.client.evidenceRecord.create({ data: row })
    assert.deepEqual((await t.r.validate(t.db.client, t.store)).missing, [])
    await t.r.open(t.db.client, t.store)
  } finally {
    await t.close()
  }
})

test('M05 validate preserves concurrent true upgrade and never upgrades ordinary config=false', async () => {
  const t = await recoveryFixture()
  try {
    assert.equal((await t.r.validate(t.db.client, t.store)).controlledRecovery, false)
    const read = t.r.observer.readOrder
    t.r.observer.readOrder = async (...args) => {
      const gate = await t.db.client.privateRecoveryState.findUniqueOrThrow({
        where: { singleton: true }
      })
      await t.db.client.privateRecoveryState.update({
        where: { singleton: true },
        data: { checks: { ...gate.checks, controlledRecovery: true } }
      })
      return read(...args)
    }
    assert.equal((await t.r.validate(t.db.client, t.store)).controlledRecovery, true)
    t.r.observer.readOrder = read
    assert.equal((await t.r.validate(t.db.client, t.store)).controlledRecovery, true)
  } finally {
    await t.close()
  }
})

test('M06 missing or conflicting deletion tuple cannot clear a stored dynamic block', async () => {
  const t = await recoveryFixture()
  try {
    const v = await t.version()
    await t.db.client.privateRecoveryState.update({
      where: { singleton: true },
      data: { checks: { database: t.db.url.pathname, missing: ['unconfirmed deletion:' + v.id] } }
    })
    await t.r.reconcileRetention(t.db.client, t.store)
    await t.db.client.privateFileDisposition.update({
      where: { versionId: v.id },
      data: { claimId: randomUUID() }
    })
    assert.ok(
      (await t.r.validate(t.db.client, t.store)).missing.includes('unconfirmed deletion:' + v.id)
    )
    await assert.rejects(t.r.reconcileRetention(t.db.client, t.store), /FILE_UNAVAILABLE/)
    assert.equal(
      (await t.db.client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } }))
        .status,
      'isolated'
    )
  } finally {
    await t.close()
  }
})

test('M06 partial copies: only fully confirmed versions leave the dynamic missing list', async () => {
  const t = await recoveryFixture()
  try {
    const a = await t.version(),
      b = await t.version()
    await t.db.client.privateRecoveryState.update({
      where: { singleton: true },
      data: {
        checks: {
          database: t.db.url.pathname,
          missing: ['unconfirmed deletion:' + a.id, 'unconfirmed deletion:' + b.id]
        }
      }
    })
    // Enumeration is deliberate: no destructive action can claim success for b.
    const remove = t.store.deleteAndConfirm.bind(t.store)
    const broken = {
      read: t.store.read.bind(t.store),
      putOnce: t.store.putOnce.bind(t.store),
      assertRetentionSafety: t.store.assertRetentionSafety.bind(t.store),
      deleteAndConfirm: async (key) => {
        if (key === b.objectKey) throw new Error('second copy unavailable')
        await remove(key)
      }
    }
    // Order the owning fixture's list without changing production ordering.
    const original = t.db.client.privateFileVersion.findMany.bind(t.db.client.privateFileVersion)
    t.db.client.privateFileVersion.findMany = async (args) => {
      const rows = await original(args)
      return rows.sort((x, y) => (x.id === a.id ? -1 : y.id === a.id ? 1 : 0))
    }
    await assert.rejects(t.r.reconcileRetention(t.db.client, broken), /second copy unavailable/)
    t.db.client.privateFileVersion.findMany = original
    const checked = await t.r.validate(t.db.client, t.store)
    assert.equal(checked.missing.includes('unconfirmed deletion:' + a.id), false)
    assert.equal(checked.missing.includes('unconfirmed deletion:' + b.id), true)
    assert.equal(
      (await t.db.client.privateFileGlobal.findUniqueOrThrow({ where: { singleton: true } }))
        .usedBytes,
      BigInt(b.byteSize)
    )
    await t.r.reconcileRetention(t.db.client, t.store)
    assert.deepEqual((await t.r.validate(t.db.client, t.store)).missing, [])
  } finally {
    await t.close()
  }
})
