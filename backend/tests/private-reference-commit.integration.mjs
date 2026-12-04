import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { retentionFixture } from './helpers/retention.mjs'
import { EvidenceService } from '../dist/evidence/evidence.service.js'
import { DownloadService } from '../dist/delivery-files/download.service.js'
import { RetentionService } from '../dist/delivery-files/retention.service.js'

async function setup() {
  const t = await retentionFixture()
  t.downloads = new DownloadService(
    t.db.client,
    t.config,
    t.store,
    'http://localhost:9999',
    Buffer.alloc(32, 8),
    undefined,
    t.p.ledger
  )
  t.evidence = new EvidenceService(t.db.client, t.config, t.downloads, t.p.ledger)
  await t.db.client.account.update({ where: { id: t.f.other }, data: { role: 'admin' } })
  await t.db.client.reviewAuthorization.create({
    data: { orderId: t.orderId, accountId: t.f.other, expiresAt: new Date(Date.now() + 3600000) }
  })
  return t
}
function failCommit(t, code) {
  const original = t.db.client.$transaction.bind(t.db.client)
  let once = true
  t.db.client.$transaction = (work, options) =>
    original(async (tx) => {
      const out = await work(tx)
      if (once) {
        once = false
        throw Object.assign(new Error('injected commit rollback'), { code })
      }
      return out
    }, options)
  return () => {
    t.db.client.$transaction = original
  }
}
for (const action of ['submit', 'append', 'close', 'reopen'])
  test(`W02 rollback: ${action} leaves no independent phantom`, async () => {
    const t = await setup()
    let restore
    try {
      let parent
      if (action === 'append')
        parent = await t.evidence.submitEvidence(
          t.orderId,
          t.f.seller,
          { text: 'parent', consent: true },
          randomUUID()
        )
      if (action === 'reopen') await t.evidence.closeReview(t.orderId, t.f.other, randomUUID())
      const before = (await t.p.ledger.records()).length
      restore = failCommit(t)
      const key = randomUUID()
      const call = () =>
        action === 'submit'
          ? t.evidence.submitEvidence(t.orderId, t.f.seller, { text: 'child', consent: true }, key)
          : action === 'append'
            ? t.evidence.appendEvidence(
                t.orderId,
                t.f.seller,
                parent.id,
                { text: 'child', consent: true },
                key
              )
            : t.evidence[action + 'Review'](t.orderId, t.f.other, key)
      await assert.rejects(call(), /injected commit rollback/)
      restore()
      assert.equal(
        (await t.p.ledger.records()).length,
        before,
        'rolled back callback must not publish independent reference'
      )
      const result = await call()
      assert.ok(
        await t.p.ledger.find(
          ['close', 'reopen'].includes(action) ? 'review' : 'evidence',
          result.id
        )
      )
    } finally {
      restore?.()
      await t.close()
    }
  })
for (const code of ['40P01', '55P03'])
  test(`W02 transaction retry ${code} persists only final evidence`, async () => {
    const t = await setup()
    let restore
    try {
      restore = failCommit(t, code)
      const out = await t.evidence.submitEvidence(
        t.orderId,
        t.f.seller,
        { text: 'retry', consent: true },
        randomUUID()
      )
      restore()
      assert.deepEqual(
        (await t.p.ledger.records('evidence')).map((r) => r.key),
        [out.id]
      )
    } finally {
      restore?.()
      await t.close()
    }
  })
test('W02 pending: committed evidence blocks reads, capabilities and deletion until idempotent retry', async () => {
  const t = await setup(),
    append = t.p.ledger.append.bind(t.p.ledger)
  try {
    const v = await t.version('evidence'),
      key = randomUUID(),
      body = { text: 'pending', versionId: v.id, consent: true }
    const grant = await t.db.client.$transaction((tx) =>
      t.downloads.grant(tx, t.orderId, v.id, t.f.buyer, 'evidence', {})
    )
    t.p.ledger.append = async (kind, ...args) => {
      if (kind === 'evidence') throw new Error('ledger offline')
      return append(kind, ...args)
    }
    await assert.rejects(t.evidence.submitEvidence(t.orderId, t.f.seller, body, key))
    assert.equal(
      await t.db.client.evidenceRecord.count(),
      1,
      'business commit must survive ledger outage'
    )
    await assert.rejects(t.evidence.readEvidence(t.orderId, t.f.buyer), /FILE_UNAVAILABLE/)
    await assert.rejects(t.downloads.readCapability(grant.id, grant.token), /FILE_UNAVAILABLE/)
    const pending = await t.db.client.evidenceRecord.findFirstOrThrow()
    await assert.rejects(
      t.evidence.authorizeEvidenceAttachment(t.orderId, pending.id, t.f.buyer),
      /FILE_UNAVAILABLE/
    )
    await assert.rejects(t.downloads.readDelivery(t.orderId, t.f.buyer), /FILE_UNAVAILABLE/)
    await assert.rejects(
      t.downloads.authorizeDownload(t.orderId, v.id, t.f.buyer),
      /FILE_UNAVAILABLE/
    )
    await assert.rejects(
      t.db.client.$transaction((tx) =>
        t.downloads.grant(tx, t.orderId, v.id, t.f.buyer, 'evidence', {})
      ),
      /FILE_UNAVAILABLE/
    )
    const { PrivateBackupService } = await import('../dist/delivery-files/private-backup.js')
    const { mkdtemp, rm } = await import('node:fs/promises')
    const root = await mkdtemp('/tmp/w02-pending-backup-')
    try {
      await assert.rejects(
        new PrivateBackupService(
          t.db.client,
          t.db.url,
          t.store,
          t.p.ledger,
          Buffer.alloc(32, 7),
          root
        ).create(),
        /FILE_UNAVAILABLE/
      )
      assert.equal((await t.p.ledger.records('backup')).length, 0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
    await assert.rejects(
      new RetentionService(t.db.client, t.config, t.store, t.p.ledger).claimDeletion(v.id)
    )
    t.p.ledger.append = append
    const row = await t.evidence.submitEvidence(t.orderId, t.f.seller, body, key)
    assert.deepEqual(await t.evidence.submitEvidence(t.orderId, t.f.seller, body, key), row)
    assert.equal((await t.p.ledger.records('evidence')).length, 1)
    assert.equal((await t.evidence.readEvidence(t.orderId, t.f.buyer)).evidence[0].id, row.id)
  } finally {
    t.p.ledger.append = append
    await t.close()
  }
})
test('W02 claim rollback: independent pending claim rejects new text evidence and review before commit', async () => {
  const t = await setup()
  try {
    const v = await t.version()
    await t.p.ledger.append('claim', v.id, { orderId: t.orderId, claimId: randomUUID() })
    await assert.rejects(
      t.evidence.submitEvidence(
        t.orderId,
        t.f.seller,
        { text: 'blocked', consent: true },
        randomUUID()
      )
    )
    await assert.rejects(t.evidence.closeReview(t.orderId, t.f.other, randomUUID()))
    assert.equal(await t.db.client.evidenceRecord.count(), 0)
    assert.equal(await t.db.client.reviewEvent.count(), 0)
  } finally {
    await t.close()
  }
})

import { referenceDeliveryFixture } from './helpers/reference-delivery.mjs'
for (const kind of ['delivery', 'publication'])
  test(`W02 rollback: ${kind} final transaction cannot publish a phantom`, async () => {
    const t = await referenceDeliveryFixture()
    let restore
    try {
      let call
      if (kind === 'delivery') {
        const v = await t.version(),
          key = randomUUID()
        call = () => t.permits.issueDeliveryPermit(t.orderId, v.id, t.f.seller, key)
        // Mapping reservation is committed separately; fail only the signature tx.
        const original = t.db.client.$transaction.bind(t.db.client)
        let n = 0
        t.db.client.$transaction = (work, options) =>
          original(async (tx) => {
            const out = await work(tx)
            if (++n === 2) throw new Error('injected commit rollback')
            return out
          }, options)
        restore = () => {
          t.db.client.$transaction = original
        }
      } else {
        await t.first()
        const v = await t.version(),
          c = await t.publication.createChallenge(t.orderId, v.id, t.f.seller, randomUUID())
        const signature = await t.w.signTypedData(c.typedData)
        call = () => t.publication.publishSupplement(t.orderId, v.id, c.id, signature, t.f.seller)
        restore = failCommit(t)
      }
      const before = (await t.p.ledger.records(kind)).length
      await assert.rejects(call(), /injected commit rollback/)
      restore()
      assert.equal((await t.p.ledger.records(kind)).length, before)
      assert.equal(
        kind === 'delivery'
          ? await t.db.client.deliverySignature.count()
          : await t.db.client.supplementPublication.count(),
        0
      )
      const out = await call()
      assert.deepEqual(await call(), out)
      assert.equal((await t.p.ledger.records(kind)).length, before + 1)
    } finally {
      restore?.()
      await t.close()
    }
  })

test('W02 review ordering: inverse drains persist close/reopen/close in business order and reject non-prefix history', async () => {
  const t = await setup(),
    append = t.p.ledger.append.bind(t.p.ledger)
  try {
    t.p.ledger.append = async () => {
      throw new Error('offline')
    }
    for (const action of ['close', 'reopen', 'close'])
      await assert.rejects(t.evidence[action + 'Review'](t.orderId, t.f.other, randomUUID()))
    t.p.ledger.append = append
    const { reconcileOrderReferences } =
      await import('../dist/delivery-files/lifecycle-references.js')
    await Promise.all([
      reconcileOrderReferences(t.db.client, t.config, t.p.ledger, t.orderId),
      reconcileOrderReferences(t.db.client, t.config, t.p.ledger, t.orderId)
    ])
    assert.deepEqual(
      (await t.p.ledger.records('review')).map((r) => r.payload.action),
      ['close', 'reopen', 'close']
    )
    assert.equal((await t.evidence.readEvidence(t.orderId, t.f.buyer)).reviewState, 'closed')
    // A separately committed older event with no ledger history is not a tail.
    await t.db.client.reviewEvent.create({
      data: {
        orderId: t.orderId,
        actorId: t.f.other,
        key: randomUUID(),
        action: 'reopen',
        createdAt: new Date(0),
        details: {}
      }
    })
    await assert.rejects(
      reconcileOrderReferences(t.db.client, t.config, t.p.ledger, t.orderId),
      /FILE_UNAVAILABLE/
    )
    await assert.rejects(t.evidence.readEvidence(t.orderId, t.f.buyer), /FILE_UNAVAILABLE/)
  } finally {
    t.p.ledger.append = append
    await t.close()
  }
})

test('W02 process restart: persistent business rows drain without the producer or its requester', async () => {
  const t = await setup(),
    append = t.p.ledger.append.bind(t.p.ledger)
  try {
    t.p.ledger.append = async () => {
      throw new Error('offline')
    }
    const key = randomUUID()
    await assert.rejects(
      t.evidence.submitEvidence(t.orderId, t.f.seller, { text: 'restart', consent: true }, key)
    )
    await assert.rejects(t.evidence.closeReview(t.orderId, t.f.other, randomUUID()))
    const before = await t.db.client.evidenceRecord.findFirstOrThrow()
    t.p.ledger.append = append
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['tests/helpers/reference-restart.mjs'], {
      env: {
        ...process.env,
        REFERENCE_BUSINESS_URL: t.db.url.toString(),
        REFERENCE_LEDGER_URL: t.p.url.toString(),
        REFERENCE_LEDGER_ID: t.p.id,
        REFERENCE_WITNESS: t.p.root,
        REFERENCE_CONFIG: JSON.stringify(t.config)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (b) => {
      output += b
    })
    child.stderr.on('data', (b) => {
      output += b
    })
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('exit', resolve)
    })
    assert.equal(code, 0, output)
    assert.equal((await t.p.ledger.records('evidence')).length, 1)
    assert.equal((await t.p.ledger.records('review')).length, 1)
    assert.deepEqual(await t.db.client.evidenceRecord.findFirstOrThrow(), before)
    assert.equal((await t.evidence.readEvidence(t.orderId, t.f.buyer)).evidence[0].text, 'restart')
  } finally {
    t.p.ledger.append = append
    await t.close()
  }
})

test('W02 historical rollback: independent evidence cannot be excused by missing business rows', async () => {
  const t = await setup()
  try {
    const row = await t.evidence.submitEvidence(
      t.orderId,
      t.f.seller,
      { text: 'durable', consent: true },
      randomUUID()
    )
    await t.db.client.evidenceRecord.delete({ where: { id: row.id } })
    const { reconcileOrderReferences } =
      await import('../dist/delivery-files/lifecycle-references.js')
    await assert.rejects(
      reconcileOrderReferences(t.db.client, t.config, t.p.ledger, t.orderId),
      /FILE_UNAVAILABLE/
    )
    await assert.rejects(t.evidence.readEvidence(t.orderId, t.f.buyer), /FILE_UNAVAILABLE/)
    assert.ok(await t.p.ledger.find('evidence', row.id))
  } finally {
    await t.close()
  }
})

async function childProcess(t, script, extra = {}) {
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['tests/helpers/' + script], {
    env: {
      ...process.env,
      REFERENCE_BUSINESS_URL: t.db.url.toString(),
      REFERENCE_LEDGER_URL: t.p.url.toString(),
      REFERENCE_LEDGER_ID: t.p.id,
      REFERENCE_WITNESS: t.p.root,
      REFERENCE_CONFIG: JSON.stringify(t.config),
      REFERENCE_STORE: t.root,
      ...extra
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (b) => {
    output += b
  })
  child.stderr.on('data', (b) => {
    output += b
  })
  const timer = setTimeout(() => child.kill('SIGTERM'), 30000)
  try {
    return await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('exit', (code, signal) => resolve({ code, signal, output }))
    })
  } finally {
    clearTimeout(timer)
  }
}
for (const kind of ['evidence', 'delivery', 'publication', 'review'])
  test(`W02 SIGKILL ${kind}: new process drains committed facts exactly once`, async () => {
    const t = ['delivery', 'publication'].includes(kind)
      ? await referenceDeliveryFixture()
      : await setup()
    try {
      const input = {
        kind,
        orderId: t.orderId,
        actorId: kind === 'review' ? t.f.other : t.f.seller,
        key: randomUUID(),
        action: 'close'
      }
      if (kind === 'delivery') input.versionId = (await t.version()).id
      if (kind === 'publication') {
        await t.first()
        input.versionId = (await t.version()).id
        const c = await t.publication.createChallenge(
          t.orderId,
          input.versionId,
          t.f.seller,
          randomUUID()
        )
        input.authorizationId = c.id
        input.signature = await t.w.signTypedData(c.typedData)
      }
      const initial = (await t.p.ledger.records(kind)).length
      const out = await childProcess(t, 'reference-crash.mjs', {
        REFERENCE_INPUT: JSON.stringify(input)
      })
      assert.equal(out.signal, 'SIGKILL', out.output)
      assert.match(out.output, /committed reference/)
      const rows = async () => ({
        e: await t.db.client.evidenceRecord.findMany(),
        r: await t.db.client.reviewEvent.findMany(),
        m: await t.db.client.deliveryMapping.findMany(),
        s: await t.db.client.deliverySignature.findMany(),
        p: await t.db.client.supplementPublication.findMany()
      })
      const before = await rows()
      assert.equal((await t.p.ledger.records(kind)).length, initial)
      const restarted = await childProcess(t, 'reference-restart.mjs')
      assert.equal(restarted.code, 0, restarted.output)
      assert.equal((await t.p.ledger.records(kind)).length, initial + 1)
      assert.deepEqual(
        await rows(),
        before,
        'recovery must preserve all IDs, timestamps, permits and signatures'
      )
      assert.equal((await childProcess(t, 'reference-restart.mjs')).code, 0)
      assert.equal((await t.p.ledger.records(kind)).length, initial + 1)
    } finally {
      await t.close()
    }
  })

test('W02 scan: multiple keyset pages progress past conflicts and exclude reserved mappings', async () => {
  const t = await setup()
  try {
    const ids = []
    for (let i = 0; i < 5; i++) {
      const o = await t.db.client.order.create({
        data: {
          listingId: t.f.listing.id,
          sellerId: t.f.seller,
          buyerId: t.f.buyer,
          settlementMode: 'testnet_escrow'
        }
      })
      const e = await t.db.client.evidenceRecord.create({
        data: {
          id: randomUUID(),
          orderId: o.id,
          submitterId: t.f.seller,
          key: randomUUID(),
          text: 'page ' + i
        }
      })
      ids.push(e)
    }
    await t.p.ledger.append('evidence', ids[0].id, {
      id: ids[0].id,
      orderId: ids[0].orderId,
      bodyHash: 'conflict'
    })
    const { reconcilePrivateReferences } =
      await import('../dist/delivery-files/lifecycle-references.js')
    const result = await reconcilePrivateReferences(t.db.client, t.config, t.p.ledger, 2)
    assert.equal(result.orders, 6)
    assert.deepEqual(result.conflicts, [ids[0].orderId])
    for (const e of ids.slice(1)) assert.ok(await t.p.ledger.find('evidence', e.id))
    assert.equal(
      (await reconcilePrivateReferences(t.db.client, t.config, t.p.ledger, 2)).conflicts.length,
      1
    )
  } finally {
    await t.close()
  }
})
