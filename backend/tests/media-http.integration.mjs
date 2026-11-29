import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createApp } from '../dist/app.js'
import { readConfig } from '../dist/config.js'
import { provisionAccounts } from '../dist/accounts/provision-accounts.js'
import { ArchiveService } from '../dist/media/archive.service.js'
import { exampleCommitment } from '../scripts/example-commitment.mjs'
import { sandbox, shipping } from './helpers/database.mjs'

function createMemoryMediaStore() {
  const hot = new Map()
  const cold = new Map()
  return {
    hot,
    cold,
    async createUploadUrl(key) {
      return `http://127.0.0.1:0/memory-upload/${encodeURIComponent(key)}`
    },
    async headHot(key) {
      const entry = hot.get(key)
      if (!entry) throw Object.assign(new Error('NoSuchKey'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
      return { contentLength: entry.bytes.length, contentType: entry.contentType }
    },
    async readHot(key, maxBytes) {
      const entry = hot.get(key)
      if (!entry) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } })
      return {
        bytes: maxBytes ? entry.bytes.subarray(0, maxBytes) : entry.bytes,
        contentType: entry.contentType
      }
    },
    async readCold(key, maxBytes) {
      const entry = cold.get(key)
      if (!entry) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } })
      return {
        bytes: maxBytes ? entry.bytes.subarray(0, maxBytes) : entry.bytes,
        contentType: entry.contentType
      }
    },
    async putHot(key, bytes, contentType) {
      hot.set(key, { bytes: Buffer.from(bytes), contentType, lastModified: new Date() })
    },
    async putCold(key, bytes, contentType) {
      cold.set(key, { bytes: Buffer.from(bytes), contentType, lastModified: new Date() })
    },
    async deleteHot(key) {
      hot.delete(key)
    },
    async deleteCold(key) {
      cold.delete(key)
    },
    async listHot(prefix) {
      return {
        objects: [...hot.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, lastModified: value.lastModified })),
        nextToken: undefined
      }
    },
    async listCold(prefix) {
      return {
        objects: [...cold.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, lastModified: value.lastModified })),
        nextToken: undefined
      }
    }
  }
}

test('Media HTTP upload/read security and cold archival run cleanly in CI without external Garage', async () => {
  const db = await sandbox()
  const store = createMemoryMediaStore()
  let app
  try {
    const origin = 'http://localhost:3000'
    const password = 'Media-HTTP-CI-Password'
    await provisionAccounts(
      db.client,
      ['seller', 'buyer', 'outsider'].map((loginName) => ({
        loginName,
        displayName: loginName,
        password
      }))
    )
    app = await createApp(readConfig({ DATABASE_URL: db.url.toString(), APP_ORIGIN: origin }), false, {
      mediaStore: store
    })
    const post = (url, headers, payload = {}) =>
      app.inject({ method: 'POST', url: `/api${url}`, headers, payload })
    const login = async (loginName) => {
      const response = await post('/auth/login', { origin }, { loginName, password })
      assert.equal(response.statusCode, 200, response.body)
      return {
        origin,
        cookie: response.headers['set-cookie'].split(';')[0],
        'x-csrf-token': response.json().csrfToken
      }
    }
    const seller = await login('seller')
    const buyer = await login('buyer')
    const outsider = await login('outsider')
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex')

    // Validation: disallowed MIME and oversize
    assert.equal(
      (await post('/media/upload-intents', seller, { contentType: 'text/html', byteSize: 10 })).statusCode,
      400
    )
    assert.equal(
      (await post('/media/upload-intents', seller, { contentType: 'image/png', byteSize: 5 * 1024 * 1024 + 1 })).statusCode,
      400
    )

    // Missing uploaded bytes cannot complete
    const incomplete = await post('/media/upload-intents', seller, {
      contentType: 'image/png',
      byteSize: pngBytes.length
    })
    assert.equal(incomplete.statusCode, 201, incomplete.body)
    assert.equal((await post(`/media/${incomplete.json().assetId}/complete`, seller)).statusCode, 400)

    // Forged MIME bytes (PNG magic bytes declared as JPEG) rejected
    const forged = await post('/media/upload-intents', seller, {
      contentType: 'image/jpeg',
      byteSize: pngBytes.length
    })
    assert.equal(forged.statusCode, 201, forged.body)
    const forgedRow = await db.client.mediaAsset.findUniqueOrThrow({ where: { id: forged.json().assetId } })
    await store.putHot(forgedRow.uploadKey, pngBytes, 'image/jpeg')
    assert.equal((await post(`/media/${forged.json().assetId}/complete`, seller)).statusCode, 400)

    // Valid upload + cross-account completion blocked + idempotent seller completion
    const intent = await post('/media/upload-intents', seller, {
      contentType: 'image/png',
      byteSize: pngBytes.length
    })
    assert.equal(intent.statusCode, 201, intent.body)
    const assetRow = await db.client.mediaAsset.findUniqueOrThrow({ where: { id: intent.json().assetId } })
    await store.putHot(assetRow.uploadKey, pngBytes, 'image/png')
    assert.equal((await post(`/media/${assetRow.id}/complete`, buyer)).statusCode, 403)
    const done = await post(`/media/${assetRow.id}/complete`, seller)
    assert.equal(done.statusCode, 200, done.body)
    assert.equal(done.json().status, 'ready')
    assert.equal((await post(`/media/${assetRow.id}/complete`, seller)).json().sha256, done.json().sha256)

    // Cross-seller attachment blocked
    const listingPayload = {
      type: 'physical',
      saleMode: 'one_off',
      title: 'Verified media item',
      description: 'Physical item with verified PNG media',
      category: 'electronics',
      price: { amount: '10', currency: 'USD' },
      mediaIds: [assetRow.id],
      commitment: exampleCommitment('physical')
    }
    assert.equal((await post('/listings', buyer, listingPayload)).statusCode, 403)
    const listingRes = await post('/listings', seller, listingPayload)
    assert.equal(listingRes.statusCode, 201, listingRes.body)
    const listingId = listingRes.json().id

    // Public listing media read succeeds
    const publicRead = await app.inject({ method: 'GET', url: `/api/listings/${listingId}/media/${assetRow.id}` })
    assert.equal(publicRead.statusCode, 200)
    assert.equal(publicRead.headers['content-type'], 'image/png')
    assert.deepEqual(publicRead.rawPayload, pngBytes)

    // Order media snapshot privacy + cold archival read
    const orderRes = await post(
      '/orders',
      { ...buyer, 'idempotency-key': randomUUID() },
      { listingId, version: 1, shipping }
    )
    assert.equal(orderRes.statusCode, 200, orderRes.body)
    const orderId = orderRes.json().orderId
    assert.equal((await app.inject({ method: 'GET', url: `/api/orders/${orderId}/media/${assetRow.id}` })).statusCode, 401)
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/media/${assetRow.id}`, headers: { cookie: outsider.cookie } })).statusCode,
      404
    )
    const buyerRead = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/media/${assetRow.id}`,
      headers: { cookie: buyer.cookie }
    })
    assert.equal(buyerRead.statusCode, 200)
    assert.deepEqual(buyerRead.rawPayload, pngBytes)

    // Complete order, backdate completedAt, archive to cold tier, and verify cold read succeeds
    assert.equal(
      (await post(`/orders/${orderId}/actions/pay`, { ...buyer, 'idempotency-key': randomUUID() })).statusCode,
      200
    )
    assert.equal(
      (
        await post(
          `/orders/${orderId}/actions/deliver`,
          { ...seller, 'idempotency-key': randomUUID() },
          { carrier: 'Carrier', trackingNumber: 'MEDIA-ARCHIVE-1' }
        )
      ).statusCode,
      200
    )
    assert.equal(
      (await post(`/orders/${orderId}/actions/accept`, { ...buyer, 'idempotency-key': randomUUID() }, { confirmed: true })).statusCode,
      200
    )
    await db.client.order.update({
      where: { id: orderId },
      data: { completedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) }
    })
    const failures = []
    const archiver = new ArchiveService(db.client, store, 30, (_item, err) => failures.push(err))
    const archived = await archiver.runOnce()
    assert.deepEqual(failures, [])
    assert.equal(archived.archived, 1)
    const coldRead = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/media/${assetRow.id}`,
      headers: { cookie: buyer.cookie }
    })
    assert.equal(coldRead.statusCode, 200)
    assert.deepEqual(coldRead.rawPayload, pngBytes)
  } finally {
    await app?.close()
    await db.close()
  }
})
