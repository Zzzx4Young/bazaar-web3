import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { sandbox, fixture } from './helpers/database.mjs'
import { createApp } from '../dist/app.js'
import { readConfig } from '../dist/config.js'
import { hashPassword } from '../dist/auth/password.js'

const budget = { globalBytes: 8_000_000_000, globalUploads: 8, checkConcurrency: 2, checkQueue: 4 }
test('S-01: disabled app rejects stale private upload config and injected store without writes', async () => {
  const db = await sandbox(), f = await fixture(db, 'digital')
  let app, storeCalls = 0
  try {
    const orderId = await db.market.create(f.buyer, randomUUID(), f.input)
    await db.client.order.update({ where: { id: orderId }, data: { settlementMode: 'testnet_escrow' } })
    const config = readConfig({ DATABASE_URL: db.url.toString(), WEB3_ENABLED: '0' })
    config.privateFiles = { uploadOrigin: 'http://127.0.0.1:1', uploadKey: Buffer.alloc(32, 7), budget,
      store: { endpoint: 'http://127.0.0.1:1', bucket: 'disabled-fixture', accessKeyId: 'fixture', secretAccessKey: 'fixture' } }
    const store = new Proxy({}, { get: () => () => { storeCalls++; throw new Error('disabled store invoked') } })
    app = await createApp(config, false, { privateFiles: { store, budget, uploadKey: Buffer.alloc(32, 7) } })
    const account = await db.client.account.findUniqueOrThrow({ where: { id: f.seller } })
    const password = 'S01-local-fixture-password'
    await db.client.accountCredential.create({ data: { accountId: account.id, passwordHash: await hashPassword(password) } })
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: config.appOrigin }, payload: { loginName: account.loginName, password } })
    assert.equal(login.statusCode, 200)
    const headers = { origin: config.appOrigin, cookie: login.headers['set-cookie'].split(';')[0], 'x-csrf-token': login.json().csrfToken, 'idempotency-key': randomUUID() }
    assert.equal((await app.inject({ method: 'GET', url: '/api/web3/config' })).json().enabled, false)
    const snapshotCounts = async () => ({
      orders: await db.client.order.count(),
      paymentIntents: await db.client.paymentIntent.count(),
      testnetStocks: await db.client.testnetStock.count(),
      listingTestnetPrices: await db.client.listingTestnetPrice.count(),
      privateUploads: await db.client.privateUpload.count(),
      privateFileGlobal: await db.client.privateFileGlobal.count(),
      scanCheckpoints: await db.client.scanCheckpoint.count(),
      escrowProjections: await db.client.escrowProjection.count(),
      evidenceRecords: await db.client.evidenceRecord.count()
    })
    const snapshotRecords = async () => ({
      order: await db.client.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { status: true, version: true, settlementMode: true, completedAt: true, updatedAt: true }
      }),
      listing: await db.client.listing.findUniqueOrThrow({
        where: { id: f.listing.id },
        select: {
          version: true,
          priceAmount: true,
          currency: true,
          publicationStatus: true,
          updatedAt: true
        }
      })
    })
    const before = await snapshotCounts()
    const beforeRecords = await snapshotRecords()
    for (const [path, payload] of [
      ['upload-intents', { orderId, purpose: 'delivery', filename: 'example.zip', contentType: 'application/zip', byteSize: 100 }],
      [`${randomUUID()}/complete`, {}], [`${randomUUID()}/status`, {}]
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/web3/private-files/' + path, headers, payload })
      assert.equal(response.statusCode, 503, JSON.stringify({ path, status: response.statusCode, code: response.json().code }))
      assert.equal(response.json().code, 'FILE_UNAVAILABLE')
    }
    for (const [path, payload] of [
      ['web3/orders', { listingId: f.listing.id, version: 1 }],
      [`web3/listings/${f.listing.id}/price`, { version: 1, amount: '1' }]
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/' + path, headers, payload })
      assert.equal(response.statusCode, 503, JSON.stringify({ path, status: response.statusCode, code: response.json().code }))
      assert.equal(response.json().code, 'WALLET_UNAVAILABLE')
    }
    assert.deepEqual(await snapshotCounts(), before)
    assert.deepEqual(await snapshotRecords(), beforeRecords)
    assert.equal(await db.client.privateUpload.count(), 0)
    assert.equal(await db.client.privateFileGlobal.count(), 0)
    assert.equal(storeCalls, 0)
  } finally { await app?.close(); await db.close() }
})
test('S-01: disabled app never opens a stale lifecycle ledger database', async () => {
  const db = await sandbox()
  let app
  try {
    const config = readConfig({ DATABASE_URL: db.url.toString(), WEB3_ENABLED: '0' })
    config.privateLifecycle = { url: 'postgresql://fixture:fixture@127.0.0.1:1/disabled_fixture', ledgerId: randomUUID(), witnessDirectory: '/missing-disabled-witness' }
    app = await createApp(config, false)
    assert.equal((await app.inject({ method: 'GET', url: '/api/web3/config' })).json().enabled, false)
  } finally { await app?.close(); await db.close() }
})
