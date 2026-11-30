import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { testnetFixture } from './helpers/testnet.mjs'
import { fixture, sandbox } from './helpers/database.mjs'
import { ListingReviewService } from '../dist/listings/listing-review.service.js'
import { OrderCommands } from '../dist/orders/order-commands.js'
import { ListingReviewController } from '../dist/listings/listing-review.controller.js'
import { createApp } from '../dist/app.js'
import { readConfig } from '../dist/config.js'
import { hashPassword } from '../dist/auth/password.js'

const actor = (id, role = 'participant') => ({ auth: { account: { id, role } } })
const reason = 'Check listing rules'
const kind = 'listing_rule'

async function pricedOrder() {
  const t = await testnetFixture()
  await t.db.client.listing.update({ where: { id: t.f.listing.id }, data: { currency: 'USD' } })
  await t.bind()
  await t.confirm()
  await t.price('12.000001')
  const id = await t.create()
  const snapshot = await t.payout.existingOrderTerms(t.f.buyer, id)
  const price = await t.db.client.listingTestnetPrice.findUniqueOrThrow({ where: {
    listingId_listingVersion: { listingId: t.f.listing.id, listingVersion: snapshot.listingVersion }
  } })
  return { t, id, snapshot, price, review: new ListingReviewController(new ListingReviewService(t.db.client, new OrderCommands(t.db.client))) }
}

async function assertPrice(t, original) {
  const listing = await t.db.client.listing.findUniqueOrThrow({ where: { id: t.f.listing.id } })
  const price = await t.db.client.listingTestnetPrice.findUnique({ where: {
    listingId_listingVersion: { listingId: listing.id, listingVersion: listing.version }
  } })
  assert.ok(price, `version ${listing.version} must retain its BZTEST price`)
  for (const field of ['chainId', 'token', 'escrow', 'amountAtoms'])
    assert.equal(price[field], original[field])
  assert.equal(price.amountAtoms, '12000001')
  assert.notEqual(price.id, original.id)
  assert.deepEqual(await t.db.client.listingTestnetPrice.findUniqueOrThrow({ where: { id: original.id } }), original)
}

test('review pause versions the BZTEST price atomically and preserves historical order terms', async () => {
  const { t, id, snapshot, price, review } = await pricedOrder()
  try {
    await review.report(actor(t.f.other), t.f.listing.id, { kind, reason })
    await review.pause(actor(t.f.other, 'admin'), t.f.listing.id, { kind, reason })
    assert.equal((await t.db.client.listing.findUniqueOrThrow({ where: { id: t.f.listing.id } })).version, 3)
    await assertPrice(t, price)
    assert.deepEqual(await t.payout.existingOrderTerms(t.f.buyer, id), snapshot)
  } finally { await t.close() }
})

for (const outcome of ['resume', 'continue_pause', 'rule_violation']) {
  test(`review ${outcome} retains price for the new version without changing historical snapshots`, async () => {
    const { t, id, snapshot, price, review } = await pricedOrder()
    try {
      // A priced paused listing isolates review's version transition from pause's own defect.
      await t.db.client.listing.update({ where: { id: t.f.listing.id }, data: {
        reviewStatus: 'paused', reviewKind: kind
      } })
      await review.review(actor(t.f.other, 'admin'), t.f.listing.id, { outcome, reason })
      assert.equal((await t.db.client.listing.findUniqueOrThrow({ where: { id: t.f.listing.id } })).version, 3)
      await assertPrice(t, price)
      assert.deepEqual(await t.payout.existingOrderTerms(t.f.buyer, id), snapshot)
    } finally { await t.close() }
  })
}

test('HTTP listing review leaves testnet orders untouched while Alpha payment pauses and resumes', async () => {
  const { t, id, snapshot } = await pricedOrder()
  let app
  try {
    const alpha = await fixture(t.db)
    const alphaId = await t.db.market.create(alpha.buyer, randomUUID(), alpha.input)
    const alphaSnapshot = await t.db.client.orderSnapshot.findUniqueOrThrow({ where: { orderId: alphaId } })
    const password = 'S05-disposable-http-password'
    await t.db.client.account.update({ where: { id: t.f.other }, data: { role: 'admin' } })
    for (const accountId of [t.f.other, alpha.buyer]) await t.db.client.accountCredential.create({
      data: { accountId, passwordHash: await hashPassword(password) }
    })
    const origin = 'http://localhost:3000'
    const config = readConfig({ DATABASE_URL: t.db.url.toString(), APP_ORIGIN: origin })
    config.web3 = t.config
    app = await createApp(config, false, { walletLedger: t.security.ledger, walletEoaCheck: async () => {} })
    const post = (path, payload, headers = {}) => app.inject({ method: 'POST', url: '/api/' + path,
      headers: { origin, ...headers }, payload })
    const login = async accountId => {
      const account = await t.db.client.account.findUniqueOrThrow({ where: { id: accountId } })
      const response = await post('auth/login', { loginName: account.loginName, password })
      assert.equal(response.statusCode, 200, response.body)
      return { cookie: response.headers['set-cookie'].split(';')[0], 'x-csrf-token': response.json().csrfToken }
    }
    const admin = await login(t.f.other), buyer = await login(alpha.buyer)
    const before = await t.db.client.order.findUniqueOrThrow({ where: { id } })
    for (const listingId of [t.f.listing.id, alpha.listing.id]) {
      for (const action of ['report', 'pause-review']) {
        const response = await post(`listings/${listingId}/${action}`, { kind, reason }, admin)
        assert.equal(response.statusCode, 200, response.body)
      }
    }
    assert.deepEqual(await t.db.client.order.findUniqueOrThrow({ where: { id } }), before,
      'site review must not stamp a pause timestamp, review id or version on testnet orders')
    assert.equal(await t.db.client.orderEvent.count({ where: { orderId: id, operation: 'listing_review_pause' } }), 0)
    const paused = await t.db.client.order.findUniqueOrThrow({ where: { id: alphaId } })
    assert.ok(paused.transactionPausedAt)
    assert.ok(paused.pauseReviewId)
    assert.equal(paused.version, 2)
    const pay = () => post(`orders/${alphaId}/actions/pay`, {}, { ...buyer, 'idempotency-key': randomUUID() })
    assert.equal((await pay()).statusCode, 409)
    for (const listingId of [t.f.listing.id, alpha.listing.id]) {
      const response = await post(`listings/${listingId}/review`, { outcome: 'resume', reason }, admin)
      assert.equal(response.statusCode, 200, response.body)
    }
    assert.deepEqual(await t.db.client.order.findUniqueOrThrow({ where: { id } }), before)
    assert.deepEqual(await t.payout.existingOrderTerms(t.f.buyer, id), snapshot)
    assert.deepEqual(await t.db.client.orderSnapshot.findUniqueOrThrow({ where: { orderId: alphaId } }), alphaSnapshot)
    const resumed = await t.db.client.order.findUniqueOrThrow({ where: { id: alphaId } })
    assert.equal(resumed.transactionPausedAt, null)
    assert.equal(resumed.pauseReviewId, null)
    assert.equal(resumed.version, 3)
    const detail = await post(`listings/${t.f.listing.id}/detail`, {})
    assert.equal(detail.statusCode, 200, detail.body)
    assert.equal(detail.json().version, 4)
    assert.equal(detail.json().testnetPrice.amountAtoms, '12000001')
    assert.equal((await pay()).statusCode, 200)
    assert.equal(await t.db.client.orderEvent.count({ where: { orderId: alphaId,
      operation: { in: ['listing_review_pause', 'listing_review_resume'] } } }), 2)
  } finally { if (app) await app.close(); await t.close() }
})


test('review resume cannot mutate pre-existing testnet pause metadata', async () => {
  const { t, id, review } = await pricedOrder()
  try {
    await t.db.client.listing.update({ where: { id: t.f.listing.id }, data: {
      reviewStatus: 'paused', reviewKind: kind
    } })
    // Imported/legacy metadata is not permission for the simulated resume path.
    const before = await t.db.client.order.update({ where: { id }, data: {
      transactionPausedAt: new Date('2026-01-01T00:00:00Z'), pauseReviewId: randomUUID()
    } })
    await review.review(actor(t.f.other, 'admin'), t.f.listing.id, { outcome: 'resume', reason })
    assert.deepEqual(await t.db.client.order.findUniqueOrThrow({ where: { id } }), before)
    assert.equal(await t.db.client.orderEvent.count({ where: { orderId: id, operation: 'listing_review_resume' } }), 0)
  } finally { await t.close() }
})

test('review does not invent a test price for an unpriced listing', async () => {
  const db = await sandbox()
  try {
    for (const type of ['physical', 'digital']) {
      const f = await fixture(db, type), review = new ListingReviewController(new ListingReviewService(db.client, new OrderCommands(db.client)))
      await review.report(actor(f.other), f.listing.id, { kind, reason })
      await review.pause(actor(f.other, 'admin'), f.listing.id, { kind, reason })
      await review.review(actor(f.other, 'admin'), f.listing.id, { outcome: 'resume', reason })
      assert.equal((await db.client.listing.findUniqueOrThrow({ where: { id: f.listing.id } })).version, 3)
      assert.equal(await db.client.listingTestnetPrice.count({ where: { listingId: f.listing.id } }), 0)
    }
  } finally { await db.close() }
})
