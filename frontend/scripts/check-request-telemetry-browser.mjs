// Database-free browser -> actual Next route -> Fastify telemetry regression.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as pause } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import Fastify from '../../backend/node_modules/fastify/fastify.js'
import { RequestTelemetry } from '../../backend/dist/common/request-telemetry.js'
import { readConfig } from '../../backend/dist/config.js'

const frontend = new URL('../', import.meta.url)
const reservation = createServer()
reservation.listen(0, '127.0.0.1')
await once(reservation, 'listening')
const port = reservation.address().port
await new Promise(resolve => reservation.close(resolve))
const origin = `http://127.0.0.1:${port}`
// Same explicit trust configuration as start.sh and Alpha/V2 launchers.
const config = readConfig({ DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
  TRUSTED_PROXY_CIDRS: '127.0.0.1/32' })
const app = Fastify({ trustProxy: config.trustedProxyCidrs, requestIdHeader: false })
const telemetry = new RequestTelemetry(), applicationLogs = [], proxyLogs = []
app.addHook('onRequest', async (request, reply) => telemetry.start(request, reply))
app.addHook('onResponse', async (request, reply) => telemetry.finish(request, reply,
  entry => applicationLogs.push(entry)))
app.get('/api/trace', async () => ({ ready: true }))
app.post('/api/trace', async request => ({ requestId: request.id,
  commandKey: request.headers['idempotency-key'], forwardedForPresent: !!request.headers['x-forwarded-for'], clientIp: request.ip }))
let next, browser
try {
  const backend = await app.listen({ host: '127.0.0.1', port: 0 })
  next = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: frontend, env: { ...process.env, BACKEND_ORIGIN: backend }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  next.stdout.on('data', chunk => {
    output = (output + chunk).slice(-8000)
    for (const line of String(chunk).split('\n')) {
      try { const entry = JSON.parse(line); if (entry.event === 'proxy_request') proxyLogs.push(entry) } catch {}
    }
  })
  next.stderr.on('data', chunk => { output = (output + chunk).slice(-8000) })
  let ready = false
  for (let attempt = 0; attempt < 150; attempt++) {
    if (next.exitCode !== null) throw new Error('Next exited before ready: ' + output)
    try { if ((await fetch(origin + '/api/trace')).ok) { ready = true; break } } catch {}
    await pause(200)
  }
  assert.ok(ready, 'Next route readiness')
  browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) })
  const page = await browser.newPage()
  await page.goto(origin + '/api/trace')
  const key = '12345678-1234-4234-8234-123456789abc'
  const attempts = await page.evaluate(async key => {
    const results = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch('/api/trace', { method: 'POST', headers: {
        'Idempotency-Key': key, 'X-Request-Id': key, 'X-Proxy-Request-Id': key,
        'X-Forwarded-For': '198.51.100.1' }, body: '{}' })
      results.push({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.json() })
    }
    return results
  }, key)
  for (const attempt of attempts) {
    const appId = attempt.headers['x-application-request-id'], proxyId = attempt.headers['x-proxy-request-id']
    assert.equal(attempt.status, 200)
    assert.equal(attempt.headers['x-status-source'], 'application')
    assert.equal(attempt.headers['x-request-id'], appId)
    assert.equal(attempt.body.requestId, appId)
    assert.equal(attempt.body.commandKey, key)
    assert.equal(attempt.body.forwardedForPresent, true)
    assert.equal(attempt.body.clientIp, '127.0.0.1')
    for (const id of [appId, proxyId]) {
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
      assert.notEqual(id, key)
    }
    assert.notEqual(appId, proxyId)
    assert.ok(applicationLogs.some(log => log.applicationRequestId === appId && log.proxyRequestId === proxyId))
    for (let i = 0; i < 50 && !proxyLogs.some(log => log.proxyRequestId === proxyId); i++) await pause(20)
    assert.ok(proxyLogs.some(log => log.applicationRequestId === appId && log.proxyRequestId === proxyId))
  }
  assert.notEqual(attempts[0].headers['x-application-request-id'], attempts[1].headers['x-application-request-id'])
  assert.notEqual(attempts[0].headers['x-proxy-request-id'], attempts[1].headers['x-proxy-request-id'])
  console.log(JSON.stringify({ browser: browser.version(), trustProxy: config.trustedProxyCidrs,
    attempts, applicationLogs: applicationLogs.filter(e => e.method === 'POST'),
    proxyLogs: proxyLogs.filter(e => e.method === 'POST'), databaseUsed: false }, null, 2))
} finally {
  await browser?.close()
  if (next && next.exitCode === null) {
    next.kill('SIGTERM')
    await once(next, 'exit')
  }
  await app.close()
}
