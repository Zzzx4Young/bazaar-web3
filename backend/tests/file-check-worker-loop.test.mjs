import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../dist/common/domain-error.js'

const load = () => import('../scripts/file-check-worker-loop.mjs')

function dependencies() {
  const calls = []
  const service = {
    reapChecks: async () => {
      calls.push('reap')
    },
    expireUploads: async () => {
      calls.push('expire')
      return []
    },
    cleanupUpload: async (id) => {
      calls.push('cleanup:' + id)
    },
    checkNext: async () => {
      calls.push('checkNext')
      return null
    }
  }
  const client = { privateUpload: { findMany: async () => [] } }
  return { calls, service, client }
}

test('M04 transient iteration failure is visible and retries through reap and original admission', async () => {
  const { runFileCheckWorker } = await load()
  const deps = dependencies(),
    errors = []
  let attempts = 0,
    stopped = false
  deps.service.reapChecks = async () => {
    deps.calls.push('reap')
    if (++attempts === 1) throw new Error('transient failure')
  }
  await runFileCheckWorker({
    ...deps,
    checker: {},
    scratchRoot: '/unused',
    isStopped: () => stopped,
    onError: (error) => errors.push(error.message),
    pause: async () => {
      deps.calls.push('pause')
      if (attempts === 2) stopped = true
    }
  })
  assert.deepEqual(errors, ['transient failure'])
  assert.deepEqual(deps.calls, ['reap', 'pause', 'reap', 'expire', 'checkNext', 'pause'])
})

test('M04 --once propagates failure for operators instead of reporting success', async () => {
  const { runFileCheckWorker } = await load()
  const deps = dependencies()
  deps.service.checkNext = async () => {
    throw new Error('termination not confirmed')
  }
  await assert.rejects(
    runFileCheckWorker({ ...deps, once: true, isStopped: () => false }),
    /termination not confirmed/
  )
})

test('M04 cleanup failure keeps other maintenance and admission reachable, then backs off', async () => {
  const { runFileCheckWorker } = await load()
  const deps = dependencies(),
    errors = []
  let stopped = false
  deps.client.privateUpload.findMany = async () => [
    { id: 'broken' },
    { id: 'live' },
    { id: 'other' }
  ]
  deps.service.cleanupUpload = async (id) => {
    deps.calls.push('cleanup:' + id)
    if (id === 'broken') throw new Error('store unavailable')
    if (id === 'live') throw new DomainError('STATE_CONFLICT')
  }
  await runFileCheckWorker({
    ...deps,
    isStopped: () => stopped,
    onError: (error) => errors.push(error.message),
    pause: async () => {
      stopped = true
    }
  })
  assert.deepEqual(errors, ['store unavailable'])
  assert.deepEqual(deps.calls, [
    'reap',
    'expire',
    'cleanup:broken',
    'cleanup:live',
    'cleanup:other',
    'checkNext'
  ])
})

test('M04 stop during maintenance does not claim another job', async () => {
  const { runFileCheckWorker } = await load()
  const deps = dependencies()
  let stopped = false
  deps.service.reapChecks = async () => {
    stopped = true
  }
  await runFileCheckWorker({ ...deps, isStopped: () => stopped })
  assert.ok(!deps.calls.includes('checkNext'))
})

test('W08 cleanup pagination does not starve behind 20 STATE_CONFLICT rows', async () => {
  const { runFileCheckWorker } = await load()
  const deps = dependencies()
  const allRows = Array.from({ length: 22 }, (_, i) => ({
    id: `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`
  }))
  const cleaned = []
  deps.client.privateUpload.findMany = async ({ where, take }) => {
    const gt = where?.id?.gt
    return allRows.filter((r) => !gt || r.id > gt).slice(0, take)
  }
  deps.service.cleanupUpload = async (id) => {
    if (Number(id.slice(-12)) <= 20) throw new DomainError('STATE_CONFLICT')
    cleaned.push(id)
  }
  await runFileCheckWorker({
    ...deps,
    once: true,
    isStopped: () => false
  })
  assert.deepEqual(cleaned, [
    '00000000-0000-0000-0000-000000000021',
    '00000000-0000-0000-0000-000000000022'
  ])
})

test('W09 stale ClamAV signatures pause checkNext admission while preserving quarantined uploads', async () => {
  const { runFileCheckWorker } = await load()
  const deps = dependencies(),
    errors = []
  let stopped = false
  const checker = {
    checkSignatureFreshness: async () => ({ fresh: false, reason: 'MALWARE_DATABASE_STALE' })
  }
  await runFileCheckWorker({
    ...deps,
    checker,
    isStopped: () => stopped,
    onError: (error) => errors.push(error.message),
    pause: async () => {
      stopped = true
    }
  })
  assert.ok(!deps.calls.includes('checkNext'), 'must not claim jobs when ClamAV DB is stale')
  assert.equal(errors.length, 1)
  assert.match(errors[0], /MALWARE_DATABASE_STALE/)
})

test('W09 worker forwards pre-checked freshness to checkNext without duplicate probes', async () => {
  const { runFileCheckWorker } = await load()
  const deps = dependencies()
  let probes = 0
  let receivedOptions = null
  const checker = {
    checkSignatureFreshness: async () => {
      probes += 1
      return { fresh: true, reason: 'FRESH', signatureDate: '2026-12-06T00:00:00.000Z' }
    }
  }
  deps.service.checkNext = async (_c, _s, options) => {
    deps.calls.push('checkNext')
    receivedOptions = options
    return null
  }
  await runFileCheckWorker({
    ...deps,
    checker,
    once: true,
    isStopped: () => false
  })
  assert.equal(probes, 1)
  assert.deepEqual(receivedOptions, {
    freshness: { fresh: true, reason: 'FRESH', signatureDate: '2026-12-06T00:00:00.000Z' }
  })
})

test('W09 DockerFileChecker caches signature freshness for 30s and still enforces exact 7d cutoff', async () => {
  const { DockerFileChecker, MAX_SIGNATURE_AGE_SECONDS, SIGNATURE_FRESHNESS_CACHE_MS } =
    await import('../dist/delivery-files/check-worker.js')
  const checker = new DockerFileChecker({
    image: 'sha256:' + 'a'.repeat(64),
    memoryBytes: 4_000_000_000,
    cpus: 1,
    pids: 32,
    tmpBytes: 2_200_000_000,
    wallSeconds: 120
  })
  let dockerCalls = 0
  checker.docker = async () => {
    dockerCalls += 1
    return { code: 0, output: 'ClamAV 1.4.6/28194/Mon Dec  1 00:00:00 2026\n' }
  }
  const baseMs = Date.parse('2026-12-07T23:59:50.000Z')
  const first = await checker.checkSignatureFreshness(MAX_SIGNATURE_AGE_SECONDS, () => new Date(baseMs))
  assert.equal(first.fresh, true)
  assert.equal(dockerCalls, 1)

  // Within 30s TTL and still within 7 days -> cache hit, no extra docker run
  const second = await checker.checkSignatureFreshness(
    MAX_SIGNATURE_AGE_SECONDS,
    () => new Date(baseMs + 5_000)
  )
  assert.equal(second.fresh, true)
  assert.equal(dockerCalls, 1)

  // Within 30s TTL but signatureDate just crossed the 7-day boundary -> immediately stale
  const crossed = await checker.checkSignatureFreshness(
    MAX_SIGNATURE_AGE_SECONDS,
    () => new Date(baseMs + 15_000)
  )
  assert.equal(crossed.fresh, false)
  assert.equal(crossed.reason, 'MALWARE_DATABASE_STALE')
  assert.equal(dockerCalls, 1)

  // After 30s TTL expires -> re-probes docker
  await checker.checkSignatureFreshness(
    MAX_SIGNATURE_AGE_SECONDS,
    () => new Date(baseMs + 15_000 + SIGNATURE_FRESHNESS_CACHE_MS)
  )
  assert.equal(dockerCalls, 2)
})
