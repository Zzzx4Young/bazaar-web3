import assert from 'node:assert/strict'
import test from 'node:test'
import { RequestTelemetry } from '../dist/common/request-telemetry.js'

const reply = () => ({
  statusCode: 200,
  headers: {},
  header(name, value) {
    this.headers[name.toLowerCase()] = value
    return this
  }
})

test('request IDs correlate safe success and error logs', () => {
  const telemetry = new RequestTelemetry()
  const logs = []
  const response = reply()
  const request = {
    headers: { 'x-request-id': 'test.request-123' },
    id: '',
    method: 'POST',
    routeOptions: { url: '/api/health/live' }
  }
  telemetry.start(request, response)
  telemetry.finish(request, response, (entry) => logs.push(entry))

  assert.notEqual(request.id, 'test.request-123')
  assert.match(request.id, /^[0-9a-f-]{36}$/)
  assert.equal(response.headers['x-request-id'], request.id)
  assert.equal(logs[0].requestId, request.id)
  assert.equal(logs[0].route, '/api/health/live')
  assert.equal(logs[0].status, 200)
  assert.equal(typeof logs[0].durationMs, 'number')

  const secret = 'must-not-appear'
  const invalidResponse = reply()
  invalidResponse.statusCode = 404
  const invalid = {
    headers: { 'x-request-id': 'invalid request id', cookie: secret },
    id: '',
    method: 'POST',
    routeOptions: undefined,
    url: `/api/${secret}?address=${secret}`,
    body: { accessCode: secret }
  }
  telemetry.start(invalid, invalidResponse)
  telemetry.setError(invalid, 'NOT_FOUND')
  telemetry.finish(invalid, invalidResponse, (entry) => logs.push(entry))

  assert.match(invalid.id, /^[0-9a-f-]{36}$/)
  assert.equal(invalidResponse.headers['x-request-id'], invalid.id)
  assert.equal(logs[1].route, 'unmatched')
  assert.equal(logs[1].errorCode, 'NOT_FOUND')
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('request log sink failures do not alter request handling', () => {
  const telemetry = new RequestTelemetry()
  const original = console.error
  const fallback = []
  console.error = (value) => fallback.push(value)
  try {
    const response = reply()
    const request = {
      headers: {},
      id: '',
      method: 'POST',
      routeOptions: { url: '/api/health/live' }
    }
    telemetry.start(request, response)
    telemetry.finish(request, response, () => {
      throw new Error('private sink failure')
    })
    assert.equal(response.statusCode, 200)
    assert.equal(fallback.length, 1)
    assert.equal(fallback[0].includes('private sink failure'), false)
    assert.match(fallback[0], /^\{"event":"request_log_failed","requestId":"[0-9a-f-]{36}"\}$/)
  } finally {
    console.error = original
  }
})

test('unexpected errors retain only bounded safe codes correlated with the request, never error data', () => {
  const telemetry = new RequestTelemetry(), response = reply(), logs = []
  const request = { headers: { 'x-request-id': 'r08-safe' }, id: '', method: 'POST', routeOptions: { url: '/api/example/:id' } }
  const secret = 'PRIVATE_COOKIE_SIGNATURE_URL'
  const error = Object.assign(new Error(secret), {
    code: 'P2010', meta: { code: '40P01', query: secret }, cause: { message: secret, code: '40P01' }
  })
  telemetry.start(request, response)
  response.statusCode = 500
  telemetry.setError(request, 'INTERNAL_ERROR', error)
  telemetry.finish(request, response, (entry) => logs.push(entry))
  assert.equal(logs[0].requestId, request.id)
  assert.notEqual(request.id, 'r08-safe')
  assert.deepEqual(logs[0].failure.codes, ['P2010', '40P01'])
  assert.equal(logs[0].failure.class, 'Error')
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('transaction failure diagnostics distinguish work and commit without changing failures', async () => {
  const { transact } = await import('../dist/database/transaction.js')
  const { safeFailure } = await import('../dist/common/failure-diagnostics.js')
  for (const phase of ['work', 'commit']) {
    const error = Object.assign(new Error('secret database operation'), { code: 'P2028' })
    const client = { $transaction: async (work) => {
      const tx = { $queryRaw: async () => [] }
      const result = await work(tx)
      if (phase === 'commit') throw error
      return result
    } }
    await assert.rejects(transact(client, async () => { if (phase === 'work') throw error }), (e) => e === error)
    assert.deepEqual(safeFailure(error).transaction, { phase, attempt: 1 })
    assert.equal(JSON.stringify(safeFailure(error)).includes('secret'), false)
  }
})

test('diagnostic traversal handles cycles and rejects arbitrary codes and error names', async () => {
  const { safeFailure } = await import('../dist/common/failure-diagnostics.js')
  const e = Object.assign(new Error('secret'), { name: 'secret', code: 'secret' }); e.cause = e
  assert.deepEqual(safeFailure(e), { class: 'Unknown', codes: [] })
})

test('application telemetry identifies process and correlates a validated proxy ID', () => {
  const telemetry = new RequestTelemetry(), response = reply(), logs = []
  const proxyId = '12345678-1234-4234-8234-123456789abc'
  const request = { ips: ['127.0.0.1', '192.0.2.1'], headers: { 'x-proxy-request-id': proxyId }, method: 'POST', routeOptions: { url: '/api/auth/session' } }
  telemetry.start(request, response)
  telemetry.finish(request, response, (entry) => logs.push(entry))
  assert.equal(response.headers['x-application-request-id'], request.id)
  assert.equal(logs[0].applicationRequestId, request.id)
  assert.equal(logs[0].proxyRequestId, proxyId)
  assert.equal(logs[0].statusSource, 'application')
  assert.equal(logs[0].pid, process.pid)
  assert.equal(logs[0].uid, process.getuid())
  const invalid = { ...request, headers: { 'x-proxy-request-id': 'SECRET' } }
  telemetry.start(invalid, reply())
  telemetry.finish(invalid, reply(), (entry) => logs.push(entry))
  assert.equal(logs[1].proxyRequestId, null)
  assert.equal(JSON.stringify(logs).includes('SECRET'), false)
})

// Exercise the same Fastify trustProxy option used by App without a database.
test('telemetry trusts only the socket peer admitted by configured CIDRs', async () => {
  const { default: Fastify } = await import('fastify')
  const proxyId = '12345678-1234-4234-8234-123456789abc'
  for (const trustProxy of [false, ['127.0.0.1/32', '::1/128']]) {
    const app = Fastify({ trustProxy, requestIdHeader: false })
    const telemetry = new RequestTelemetry(), logs = []
    app.addHook('onRequest', async (request, reply) => telemetry.start(request, reply))
    app.addHook('onResponse', async (request, reply) => telemetry.finish(request, reply, e => logs.push(e)))
    app.post('/api/orders', async request => ({ requestId: request.id }))
    try {
      for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.0.2.10']) {
        const ids = []
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await app.inject({ method: 'POST', url: '/api/orders', remoteAddress,
            headers: { 'x-request-id': proxyId, 'x-proxy-request-id': proxyId,
              'x-forwarded-for': '127.0.0.1, 198.51.100.5', 'idempotency-key': proxyId } })
          assert.equal(res.statusCode, 200)
          const id = res.headers['x-application-request-id']
          assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
          assert.notEqual(id, proxyId)
          assert.equal(res.headers['x-request-id'], id)
          assert.equal(res.json().requestId, id)
          assert.equal(logs.at(-1).requestId, id)
          assert.equal(logs.at(-1).proxyRequestId,
            trustProxy && remoteAddress !== '192.0.2.10' ? proxyId : null)
          ids.push(id)
        }
        assert.notEqual(ids[0], ids[1])
      }
      const res = await app.inject({ method: 'POST', url: '/api/orders',
        remoteAddress: '127.0.0.1', headers: { 'x-proxy-request-id': proxyId } })
      assert.equal(res.statusCode, 200)
      assert.equal(logs.at(-1).proxyRequestId, null) // no forwarding chain: fail closed
    } finally { await app.close() }
  }
})

for (const [trustProxy, remoteAddress] of [[false, '127.0.0.1'], [['127.0.0.1/32'], '192.0.2.10']]) {
  test(`proxy ID cannot be asserted by untrusted peer ${remoteAddress} with trust ${trustProxy}`, async () => {
    const { default: Fastify } = await import('fastify')
    const app = Fastify({ trustProxy }), telemetry = new RequestTelemetry(), logs = []
    app.addHook('onRequest', async (request, reply) => telemetry.start(request, reply))
    app.addHook('onResponse', async (request, reply) => telemetry.finish(request, reply, e => logs.push(e)))
    app.get('/', async () => ({}))
    try {
      await app.inject({ url: '/', remoteAddress, headers: {
        'x-proxy-request-id': '12345678-1234-4234-8234-123456789abc',
        'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost' } })
      assert.equal(logs[0].proxyRequestId, null)
    } finally { await app.close() }
  })
}

test('S04 availability classification preserves bounded transaction diagnostics without leaking private data', async () => {
  const { transact } = await import('../dist/database/transaction.js')
  const error = Object.assign(new Error('PRIVATE_SQL_COOKIE_SIGNATURE'), { code: 'P2028', meta: { code: '57014', query: 'PRIVATE_SQL_COOKIE_SIGNATURE' } })
  await assert.rejects(transact({ $transaction: async work => work({ $queryRaw: async () => [] }) }, async () => { throw error }), e => e === error)
  const telemetry = new RequestTelemetry(), response = reply(), logs = []
  const request = { headers: {}, method: 'POST', routeOptions: { url: '/api/orders' } }
  telemetry.start(request, response)
  response.statusCode = 503
  telemetry.setError(request, 'DATABASE_UNAVAILABLE', error)
  telemetry.finish(request, response, entry => logs.push(entry))
  assert.equal(logs[0].errorCode, 'DATABASE_UNAVAILABLE')
  assert.deepEqual(logs[0].failure?.codes, ['P2028', '57014'])
  assert.deepEqual(logs[0].failure?.transaction, { phase: 'work', attempt: 1 })
  assert.equal(JSON.stringify(logs).includes('PRIVATE_SQL_COOKIE_SIGNATURE'), false)
})
