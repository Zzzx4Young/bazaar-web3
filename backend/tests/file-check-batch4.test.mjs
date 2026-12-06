import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrivateFileService } from '../dist/delivery-files/upload.service.js'
import { localPrivateBudget } from '../dist/delivery-files/quota.service.js'
import { GaragePrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { processIdentity } from '../dist/delivery-files/process-identity.js'
import { readCapacityResources } from '../scripts/read-capacity-resources.mjs'

const checkerDir = fileURLToPath(new URL('../file-checker', import.meta.url))
const secret = Buffer.alloc(32, 7)

function createMockDb(initialRow) {
  const state = {
    row: { ...initialRow },
    global: {
      singleton: true,
      policyHash: null,
      reservedBytes: BigInt(initialRow.declaredBytes),
      usedBytes: 0n,
      activeUploads: 1,
      queued: 0,
      checking: initialRow.status === 'checking' ? 1 : 0,
      maintenance: false
    },
    quota: {
      accountId: initialRow.accountId,
      reservedBytes: BigInt(initialRow.declaredBytes),
      usedBytes: 0n,
      activeUploads: 1
    },
    audits: [],
    checks: [],
    inTransaction: false,
    txCount: 0
  }

  const tx = {
    $queryRaw: async () => [],
    privateFileGlobal: {
      upsert: async ({ create }) => {
        if (!state.global.policyHash) state.global.policyHash = create.policyHash
        return state.global
      },
      update: async ({ data }) => {
        if (data.reservedBytes?.decrement)
          state.global.reservedBytes -= BigInt(data.reservedBytes.decrement)
        if (data.activeUploads?.decrement) state.global.activeUploads -= data.activeUploads.decrement
        if (data.checking?.decrement) state.global.checking -= data.checking.decrement
        if (data.queued?.increment) state.global.queued += data.queued.increment
        if (data.queued?.decrement) state.global.queued -= data.queued.decrement
        return state.global
      }
    },
    privateFileQuota: {
      update: async ({ data }) => {
        if (data.reservedBytes?.decrement)
          state.quota.reservedBytes -= BigInt(data.reservedBytes.decrement)
        if (data.activeUploads?.decrement) state.quota.activeUploads -= data.activeUploads.decrement
        return state.quota
      }
    },
    privateFileVersion: {
      count: async () => 0
    },
    privateFileCheck: {
      create: async ({ data }) => {
        state.checks.push(data)
        return data
      }
    },
    privateFileAudit: {
      create: async ({ data }) => {
        state.audits.push(data)
        return data
      }
    },
    privateUpload: {
      findUnique: async () => ({ ...state.row }),
      findUniqueOrThrow: async () => ({ ...state.row }),
      findFirst: async () => (state.row.status === 'quarantined' && state.row.queuedAt ? { ...state.row } : null),
      findMany: async () => [state.row],
      update: async ({ data }) => {
        Object.assign(state.row, data)
        return { ...state.row }
      },
      updateMany: async ({ data }) => {
        Object.assign(state.row, data)
        return { count: 1 }
      }
    }
  }

  const client = {
    $transaction: async (fn) => {
      state.inTransaction = true
      state.txCount++
      try {
        return await fn(tx)
      } finally {
        state.inTransaction = false
      }
    },
    privateUpload: tx.privateUpload
  }
  return { client, state }
}

test('M02 cleanupUpload executes deleteAndConfirm outside advisory-lock transaction and only releases quota after confirmation', async () => {
  const uploadId = '11111111-1111-1111-1111-111111111111'
  const { client, state } = createMockDb({
    id: uploadId,
    accountId: '22222222-2222-2222-2222-222222222222',
    orderId: '33333333-3333-3333-3333-333333333333',
    objectKey: `objects/${uploadId}/44444444-4444-4444-4444-444444444444`,
    declaredBytes: 4096,
    status: 'cleanup_pending',
    failureReason: 'UPLOAD_FAILED',
    receiveStopped: true,
    receiveOwnerScope: null,
    receiveOwnerPid: null,
    receiveOwnerStart: null,
    expiresAt: new Date('2026-12-04T00:00:00.000Z')
  })

  let deleteSawTransaction = null
  let failDelete = true
  const store = {
    deleteAndConfirm: async () => {
      deleteSawTransaction = state.inTransaction
      assert.equal(state.row.status, 'deleting', 'must mark deleting before releasing lock')
      if (failDelete) throw new Error('Garage timeout')
    }
  }

  const service = new PrivateFileService(
    client,
    store,
    localPrivateBudget,
    secret,
    () => new Date('2026-12-04T00:05:00.000Z')
  )

  await assert.rejects(service.cleanupUpload(uploadId), /Garage timeout/)
  assert.equal(deleteSawTransaction, false, 'deleteAndConfirm must run outside DB transaction')
  assert.equal(state.row.status, 'deleting')
  assert.equal(state.quota.activeUploads, 1, 'quota must not be released on failed delete')

  failDelete = false
  await service.cleanupUpload(uploadId)
  assert.equal(deleteSawTransaction, false)
  assert.equal(state.row.status, 'cleaned')
  assert.equal(state.quota.activeUploads, 0)
  assert.equal(state.quota.reservedBytes, 0n)
  assert.equal(state.global.activeUploads, 0)
})

test('M02 GaragePrivateObjectStore.deleteAndConfirm attaches AbortSignal timeout to all S3 requests', async () => {
  const store = new GaragePrivateObjectStore({
    endpoint: 'http://127.0.0.1:1',
    bucket: 'test-bucket',
    accessKeyId: 'key',
    secretAccessKey: 'secret'
  })
  const signals = []
  store.client.send = async (cmd, options) => {
    signals.push({ name: cmd.constructor.name, hasSignal: Boolean(options?.abortSignal) })
    if (cmd.constructor.name === 'ListMultipartUploadsCommand')
      return { IsTruncated: false, Uploads: [] }
    if (cmd.constructor.name === 'HeadObjectCommand')
      throw { $metadata: { httpStatusCode: 404 } }
    return {}
  }
  await store.deleteAndConfirm(
    'objects/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222'
  )
  assert.equal(signals.length, 4)
  for (const s of signals) assert.equal(s.hasSignal, true, `${s.name} must pass abortSignal`)
})

test('W08 reapChecks reaps expired foreign-scope lease after grace period without breaking local live owner protection', async () => {
  const uploadId = '11111111-1111-1111-1111-111111111112'
  const checkId = '55555555-5555-5555-5555-555555555555'
  const deadline = new Date('2026-12-04T00:00:00.000Z')
  const { client, state } = createMockDb({
    id: uploadId,
    accountId: '22222222-2222-2222-2222-222222222222',
    orderId: '33333333-3333-3333-3333-333333333333',
    objectKey: `objects/${uploadId}/44444444-4444-4444-4444-444444444444`,
    declaredBytes: 4096,
    status: 'checking',
    checkId,
    checkDeadlineAt: deadline,
    checkCancelRequested: false,
    checkOwnerStopped: false,
    checkOwnerScope: 'foreign-rebooted-scope-' + '0'.repeat(41),
    checkOwnerPid: 999999,
    checkOwnerStart: '12345',
    expiresAt: new Date('2026-12-04T00:10:00.000Z')
  })

  let now = new Date('2026-12-04T00:00:05.000Z')
  const service = new PrivateFileService(client, {}, localPrivateBudget, secret, () => now)
  const checker = { terminate: async () => true }

  // Within grace period: foreign scope is not reaped yet.
  assert.equal(await service.reapChecks(checker, tmpdir()), 0)
  assert.equal(state.row.status, 'checking')
  assert.equal(state.row.checkCancelRequested, true)

  // Past grace period (30s): foreign scope lease is reaped safely after terminate() confirmation.
  now = new Date('2026-12-04T00:00:35.000Z')
  assert.equal(await service.reapChecks(checker, tmpdir()), 1)
  assert.equal(state.row.status, 'check_timeout')
  assert.equal(state.row.failureReason, 'WORKER_LOST')
  assert.equal(state.global.checking, 0)

  // Same-scope live process (current PID) is still NOT reaped even past grace.
  const self = processIdentity()
  state.row.status = 'checking'
  state.row.checkOwnerScope = self.scope
  state.row.checkOwnerPid = self.pid
  state.row.checkOwnerStart = self.start
  state.row.checkOwnerStopped = false
  state.global.checking = 1
  assert.equal(await service.reapChecks(checker, tmpdir()), 0)
  assert.equal(state.row.status, 'checking')
})

test('W09 checkNext fails closed on stale ClamAV DB and preserves quarantined uploads on MALWARE_DATABASE_STALE', async () => {
  const uploadId = '11111111-1111-1111-1111-111111111113'
  const { client, state } = createMockDb({
    id: uploadId,
    accountId: '22222222-2222-2222-2222-222222222222',
    orderId: '33333333-3333-3333-3333-333333333333',
    objectKey: `objects/${uploadId}/44444444-4444-4444-4444-444444444444`,
    declaredBytes: 12,
    actualBytes: 12,
    sha256: 'a'.repeat(64),
    contentType: 'application/zip',
    status: 'quarantined',
    queuedAt: new Date('2026-12-04T00:00:00.000Z'),
    expiresAt: new Date('2026-12-04T00:10:00.000Z')
  })
  state.global.queued = 1

  const service = new PrivateFileService(
    client,
    {},
    localPrivateBudget,
    secret,
    () => new Date('2026-12-04T00:01:00.000Z')
  )
  const staleChecker = {
    checkSignatureFreshness: async () => ({ fresh: false, reason: 'MALWARE_DATABASE_STALE' }),
    check: async () => {
      throw new Error('must not execute scan when stale')
    },
    terminate: async () => true
  }
  const claimed = await service.checkNext(staleChecker, tmpdir())
  assert.equal(claimed, null)
  assert.equal(state.row.status, 'quarantined', 'quarantined object must remain preserved')
  assert.equal(state.txCount, 0, 'admission gate must fail closed before DB claim')

  // Verify in-flight MALWARE_DATABASE_STALE restores quarantined state rather than rejecting.
  state.row.status = 'checking'
  state.row.checkId = '66666666-6666-6666-6666-666666666666'
  state.row.checkDeadlineAt = new Date('2026-12-04T00:05:00.000Z')
  state.global.queued = 0
  state.global.checking = 1
  const deferred = await service.finishCheck(state.row, {
    status: 'rejected',
    reason: 'MALWARE_DATABASE_STALE',
    processStopped: true
  })
  assert.equal(deferred.status, 'quarantined')
  assert.equal(state.row.status, 'quarantined')
  assert.equal(state.row.failureReason, null)
  assert.equal(state.global.checking, 0)
  assert.equal(state.global.queued, 1)
  assert.equal(state.audits.at(-1)?.action, 'check_deferred')
})

test('M01 & L06 file_checker aligns ClamAV --max-files above MAX_ENTRIES and installs SIGALRM handler', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bazaar-m01-'))
  try {
    const program = `
import sys, datetime, os, zipfile, signal
sys.path.insert(0, sys.argv[1])
import file_checker as c

assert c.CLAMAV_MAX_FILES > c.MAX_ENTRIES, (c.CLAMAV_MAX_FILES, c.MAX_ENTRIES)
calls = []
version = ('ClamAV 1.4.6/28194/' + datetime.datetime.now(datetime.timezone.utc).strftime('%a %b %d %H:%M:%S %Y')).encode()
def run(args):
    calls.append(args)
    return (0, version) if '--version' in args else (0, b'OK')
c.run_limited = run
c.malware('/input/object', zip_archive=True)
assert f'--max-files={c.CLAMAV_MAX_FILES}' in calls[-1], calls[-1]

# Valid 10,000-entry ZIP passes structural check_zip
zpath = os.path.join(sys.argv[2], 'ten-k.zip')
with zipfile.ZipFile(zpath, 'w', compression=zipfile.ZIP_STORED) as z:
    for i in range(10000):
        z.writestr(f'f{i}.txt', b'')
cov = c.check_zip(zpath)
assert cov['entries'] == 10000, cov

# SIGALRM handler is explicitly installed (not SIG_DFL) and exits 124
c.install_timeout_handler(60)
assert signal.getsignal(signal.SIGALRM) is c._handle_timeout
signal.alarm(0)
try:
    c._handle_timeout(signal.SIGALRM, None)
    assert False, 'expected SystemExit'
except SystemExit as exc:
    assert exc.code == 124
`
    const result = spawnSync('python3', ['-c', program, checkerDir, dir], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M03 readCapacityResources handles cgroup v2 subtree_control ENOENT gracefully and supports cgroupPath', async () => {
  const files = {
    '/proc/meminfo': 'MemTotal: 31250000 kB\nMemAvailable: 19531250 kB\n',
    '/proc/self/cgroup': '0::/user.slice/session-1.scope\n',
    '/proc/self/mountinfo': '30 1 0:1 / /cg rw - cgroup2 cgroup rw\n',
    '/cg/cgroup.subtree_control': 'memory\n',
    '/cg/docker/cgroup.subtree_control': '',
    '/cg/docker/memory.max': '16000000000',
    '/cg/docker/memory.current': '1000000000',
    '/cg/docker/container-1/cgroup.controllers': ''
  }
  const result = await readCapacityResources({
    cgroupPath: '/docker/container-1',
    readFile: async (path) => {
      if (!(path in files)) throw Object.assign(new Error(`missing ${path}`), { code: 'ENOENT' })
      return files[path]
    },
    readlink: async () => 'cgroup:[4026531835]',
    availableParallelism: () => 4
  })
  // Leaf memory.max / cpu.max missing because /cg/docker/cgroup.subtree_control is empty,
  // while ancestor /cg/docker/memory.max = 16GB - 1GB = 15GB is still enforced!
  assert.equal(result.availableBytes, 15_000_000_000)
  assert.equal(result.availableCpus, 4)
  assert.equal(result.memory[0].reason, 'v2 controller not enabled in subtree_control')
  assert.equal(result.cpu[0].reason, 'v2 controller not enabled in subtree_control')
})
