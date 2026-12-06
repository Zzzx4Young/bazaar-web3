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
