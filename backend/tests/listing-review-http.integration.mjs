import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createApp } from '../dist/app.js'
import { readConfig } from '../dist/config.js'
import { provisionAccounts } from '../dist/accounts/provision-accounts.js'
import { exampleCommitment } from '../scripts/example-commitment.mjs'
import { grantRuntime } from '../scripts/runtime-grants.mjs'
import { connect, sandbox, shipping, testUrl } from './helpers/database.mjs'
import { fixtureMediaAsset } from './helpers/media.mjs'

test('ListingReviewController HTTP endpoints enforce auth, roles, CSRF, edit freeze, and idempotent order resolution', async () => {
  const db = await sandbox()
  const adminDb = await connect(testUrl())
  const role = `rev_${randomUUID().replaceAll('-', '')}`
  let roleCreated = false
  let app
  try {
    const origin = 'http://localhost:3000'
    const password = 'Review-HTTP-Fixture-Password'
    const names = ['seller', 'buyer', 'reporter', 'admin', 'observer']
    await provisionAccounts(
      db.client,
      names.map((loginName) => ({ loginName, displayName: loginName, password }))
    )
    for (const r of ['admin', 'observer']) {
      await db.client.account.update({ where: { loginName: r }, data: { role: r } })
    }
    const secret = randomUUID()
    await adminDb.client.$executeRawUnsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${secret}'`)
    roleCreated = true
    await grantRuntime(db.client, db.schema, role)
    const runtimeUrl = new URL(db.url)
    runtimeUrl.username = role
    runtimeUrl.password = secret
    app = await createApp(readConfig({ DATABASE_URL: runtimeUrl.toString() }), false)

    const post = (url, headers, payload = {}) =>
      app.inject({ method: 'POST', url: `/api${url}`, headers, payload })

    const accounts = {}
    for (const loginName of names) {
      const response = await post('/auth/login', { origin }, { loginName, password })
      assert.equal(response.statusCode, 200, response.body)
      accounts[loginName] = {
        origin,
        cookie: response.headers['set-cookie'].split(';')[0],
        'x-csrf-token': response.json().csrfToken
      }
    }

    const sellerRow = await db.client.account.findUniqueOrThrow({ where: { loginName: 'seller' } })
    const media = await fixtureMediaAsset(db, sellerRow.id)
    const createdListing = await post('/listings', accounts.seller, {
      type: 'physical',
      saleMode: 'one_off',
      title: 'Review HTTP item',
      description: 'Physical item for HTTP review test',
      category: 'electronics',
      price: { amount: '15.00', currency: 'USD' },
      mediaIds: [media.id],
      commitment: exampleCommitment('physical')
    })
    assert.equal(createdListing.statusCode, 201, createdListing.body)
    const listingId = createdListing.json().id

    // Unauthenticated & CSRF enforcement
    assert.equal((await post('/listings/review-queue', { origin })).statusCode, 401)
    assert.equal(
      (await post('/listings/review-queue', { origin, cookie: accounts.admin.cookie })).statusCode,
      403
    )
    // Role enforcement on queue and report
    assert.equal((await post('/listings/review-queue', accounts.buyer)).statusCode, 403)
    assert.equal((await post('/listings/review-queue', accounts.observer)).statusCode, 403)
    assert.equal(
      (
        await post(`/listings/${listingId}/report`, accounts.observer, {
          kind: 'source',
          reason: 'Observer cannot report'
        })
      ).statusCode,
      403
    )
    assert.equal(
      (
        await post(`/listings/${listingId}/report`, accounts.seller, {
          kind: 'source',
          reason: 'Seller cannot self-report'
        })
      ).statusCode,
      403
    )

    // Buyer creates and pays an order before pause
    const orderRes = await post(
      '/orders',
      { ...accounts.buyer, 'idempotency-key': randomUUID() },
      { listingId, version: 1, shipping }
    )
    assert.equal(orderRes.statusCode, 200, orderRes.body)
    const orderId = orderRes.json().orderId
    assert.equal(
      (await post(`/orders/${orderId}/actions/pay`, { ...accounts.buyer, 'idempotency-key': randomUUID() })).statusCode,
      200
    )

    // Report -> dismiss flow
    assert.equal(
      (
        await post(`/listings/${listingId}/report`, accounts.reporter, {
          kind: 'listing_rule',
          reason: 'Initial wording concern'
        })
      ).statusCode,
      200
    )
    const queue1 = await post('/listings/review-queue', accounts.admin)
    assert.equal(queue1.statusCode, 200, queue1.body)
    assert.equal(queue1.json().length, 1)
    assert.equal((await post(`/listings/${listingId}/dismiss-report`, accounts.buyer, { reason: 'No' })).statusCode, 403)
    assert.equal(
      (await post(`/listings/${listingId}/dismiss-report`, accounts.admin, { reason: 'Wording acceptable' })).statusCode,
      200
    )

    // Second report (different reporter) -> pause -> source response -> rule_violation -> resolve affected order
    assert.equal(
      (
        await post(`/listings/${listingId}/report`, accounts.buyer, {
          kind: 'source',
          reason: 'Source needs proof'
        })
      ).statusCode,
      200
    )
    assert.equal(
      (
        await post(`/listings/${listingId}/pause-review`, accounts.buyer, {
          kind: 'source',
          reason: 'Unauthorized pause'
        })
      ).statusCode,
      403
    )
    assert.equal(
      (
        await post(`/listings/${listingId}/pause-review`, accounts.admin, {
          kind: 'source',
          reason: 'Paused for source verification'
        })
      ).statusCode,
      200
    )

    // Paused listing blocks seller content edits
    assert.equal(
      (
        await post(`/listings/${listingId}/edit`, accounts.seller, {
          version: 2,
          title: 'Cannot edit while paused'
        })
      ).statusCode,
      409
    )

    // Source response role/ownership checks
    assert.equal(
      (
        await post(`/listings/${listingId}/source-response`, accounts.buyer, {
          explanation: 'Not seller',
          creationProcess: 'Forged'
        })
      ).statusCode,
      403
    )
    assert.equal(
      (
        await post(`/listings/${listingId}/source-response`, accounts.seller, {
          explanation: 'Original item',
          creationProcess: 'Purchased personally'
        })
      ).statusCode,
      200
    )

    // Review history redacts actorId for seller but exposes full events for admin; rejects outsider
    assert.equal((await post(`/listings/${listingId}/review-history`, accounts.buyer)).statusCode, 403)
    const sellerHistory = await post(`/listings/${listingId}/review-history`, accounts.seller)
    assert.equal(sellerHistory.statusCode, 200, sellerHistory.body)
    assert.equal('actorId' in sellerHistory.json()[0], false)
    const adminHistory = await post(`/listings/${listingId}/review-history`, accounts.admin)
    assert.equal(adminHistory.statusCode, 200, adminHistory.body)
    assert.ok(adminHistory.json()[0].actorId)

    // Admin rejects listing -> resolves affected paid order idempotently
    assert.equal(
      (
        await post(`/listings/${listingId}/review`, accounts.admin, {
          outcome: 'rule_violation',
          reason: 'Source proof rejected'
        })
      ).statusCode,
      200
    )
    assert.equal(
      (
        await post(
          `/listings/${listingId}/review-orders/${orderId}/resolve`,
          { ...accounts.buyer, 'idempotency-key': randomUUID() },
          { reason: 'Forbidden', returnOutcome: 'not_sent' }
        )
      ).statusCode,
      403
    )
    const resolveKey = randomUUID()
    const resolved = await post(
      `/listings/${listingId}/review-orders/${orderId}/resolve`,
      { ...accounts.admin, 'idempotency-key': resolveKey },
      { reason: 'Refund after listing rejection', returnOutcome: 'not_sent' }
    )
    assert.equal(resolved.statusCode, 200, resolved.body)
    assert.equal(resolved.json().status, 'refunded')
    // Idempotent replay with same key succeeds without double refund
    const replay = await post(
      `/listings/${listingId}/review-orders/${orderId}/resolve`,
      { ...accounts.admin, 'idempotency-key': resolveKey },
      { reason: 'Refund after listing rejection', returnOutcome: 'not_sent' }
    )
    assert.equal(replay.statusCode, 200, replay.body)
    assert.equal(replay.json().status, 'refunded')
    assert.equal(await db.client.settlementRecord.count({ where: { orderId, operation: 'refund' } }), 1)
  } finally {
    await app?.close()
    await db.close()
    if (roleCreated) await adminDb.client.$executeRawUnsafe(`DROP ROLE IF EXISTS "${role}"`)
    await adminDb.onModuleDestroy()
  }
})
