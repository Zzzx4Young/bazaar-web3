import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ChildProcess } from 'node:child_process'
import {
  DockerFileChecker,
  parseClamAvSignatureDate
} from '../dist/delivery-files/check-worker.js'

const runtime = {
  image: 'sha256:' + 'a'.repeat(64),
  memoryBytes: 4_000_000_000,
  cpus: 1,
  pids: 32,
  tmpBytes: 2_200_000_000,
  wallSeconds: 120
}
const id = '12345678-1234-1234-1234-123456789abc'

async function fixture(t, mode) {
  const root = await mkdtemp(join(tmpdir(), 'checker-lifecycle-'))
  const original = process.env.PATH
  t.after(async () => {
    process.env.PATH = original
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(join(root, 'object'), 'small fixture')
  await writeFile(join(root, 'sudo'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 })
  await writeFile(
    join(root, 'docker'),
    `#!/usr/bin/env node
import fs from 'node:fs'
import { spawn } from 'node:child_process'
const root = ${JSON.stringify(root)}, mode = ${JSON.stringify(mode)}
const op = process.argv[2], state = root + '/running'
fs.appendFileSync(root + '/events', op + '\\n')
if (op === 'run' && process.argv.includes('--version')) {
  if (mode === 'sig-fresh') {
    console.log('ClamAV 1.4.6/28194/Fri Dec 04 10:00:00 2026')
    process.exit(0)
  }
  if (mode === 'sig-stale') {
    console.log('ClamAV 1.4.6/28100/Fri Nov 20 10:00:00 2026')
    process.exit(0)
  }
  process.exit(1)
}
if ((op === 'run' || op === 'create') && mode === 'late-daemon') {
  const late = spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(process.argv[1], "late"), 350)', root + (op === 'run' ? '/running' : '/created')], { detached: true, stdio: 'ignore' })
  late.unref()
  process.exit(124)
}
if (op === 'run' || op === 'create') {
  fs.writeFileSync(root + '/started', '')
  await new Promise(r => setTimeout(r, 300))
  fs.writeFileSync(op === 'create' ? root + '/created' : state, 'container')
} else if (op === 'start') {
  fs.writeFileSync(state, 'running')
}
if (op === 'run' || op === 'start') {
  if (mode === 'overflow') {
    for (let i = 0; i < 128; i++) process.stdout.write('x'.repeat(65536))
    await new Promise(r => setTimeout(r, 100))
  }
} else if (op === 'rm') {
  if (mode === 'control-overflow') {
    console.error('No such container' + 'x'.repeat(131072))
    process.exitCode = 1
  } else {
    if (mode === 'refuse' && (fs.existsSync(state) || fs.existsSync(root + '/created'))) { console.error('daemon refused removal'); process.exit(1) }
    fs.rmSync(state, { force: true })
    fs.rmSync(root + '/created', { force: true })
  }
} else if (op === 'inspect') {
  if (fs.existsSync(state)) console.log(JSON.stringify([{ State: { Running: true, OOMKilled: false }, HostConfig: {} }]))
  else { console.error('Error: No such container'); process.exit(1) }
}
`,
    { mode: 0o755 }
  )
  process.env.PATH = root + ':' + original
  return { root, checker: new DockerFileChecker({ ...runtime, sudo: true }) }
}

async function waitStarted(root) {
  for (let i = 0; i < 200; i++) {
    try {
      await access(join(root, 'started'))
      return
    } catch {
      await delay(5)
    }
  }
  throw new Error('runner did not start')
}

for (const trigger of ['abort', 'timeout']) {
  test(`W07 ${trigger} before registration requires final removal after run closes`, async (t) => {
    const { root, checker } = await fixture(t, 'late')
    const abort = new globalThis.AbortController()
    const checking = checker.check(join(root, 'object'), 'application/zip', id, {
      signal: abort.signal,
      wallMs: trigger === 'timeout' ? 100 : 5000
    })
    await waitStarted(root)
    if (trigger === 'abort') abort.abort()
    const report = await checking
    assert.equal(report.status, 'timeout')
    assert.equal(report.processStopped, true)
    await assert.rejects(access(join(root, 'running')), /ENOENT/)
    const events = await readFile(join(root, 'events'), 'utf8')
    assert.ok(events.split('\n').filter((op) => op === 'rm').length >= 2, events)
  })
}

test('W07 concurrent terminate cannot certify an in-flight creation as stopped', async (t) => {
  const { root, checker } = await fixture(t, 'late')
  const checking = checker.check(join(root, 'object'), 'application/zip', id)
  await waitStarted(root)
  let settled = false
  const termination = checker.terminate(id).then((value) => {
    settled = true
    return value
  })
  await delay(150)
  const premature = settled
  await checking
  assert.equal(premature, false, 'NoSuch before creation is not termination evidence')
  assert.equal(await termination, true)
  await assert.rejects(access(join(root, 'running')), /ENOENT/)
})

test('W07 final removal failure stays visible after an early NoSuch', async (t) => {
  const { root, checker } = await fixture(t, 'refuse')
  await assert.rejects(
    checker.check(join(root, 'object'), 'application/zip', id, {
      signal: new globalThis.AbortController().signal,
      wallMs: 100
    }),
    /termination not confirmed/
  )
})

test('M04 stdout overflow drains through sudo and explicitly removes container', async (t) => {
  const kill = t.mock.method(ChildProcess.prototype, 'kill', () => false)
  const { root, checker } = await fixture(t, 'overflow')
  const report = await checker.check(join(root, 'object'), 'application/zip', id)
  assert.equal(report.status, 'rejected')
  assert.equal(report.reason, 'CHECKER_FAILED')
  assert.equal(
    kill.mock.callCount(),
    0,
    'sudo lifetime must use privileged timeout/explicit removal, not unprivileged kill'
  )
  await assert.rejects(access(join(root, 'running')), /ENOENT/)
})

test('W07 daemon registration after a failed client closes cannot launch a scan', async (t) => {
  const { root, checker } = await fixture(t, 'late-daemon')
  const report = await checker.check(join(root, 'object'), 'application/zip', id)
  assert.equal(report.status, 'rejected')
  await delay(600)
  await assert.rejects(access(join(root, 'running')), /ENOENT/)
})

test('M04 truncated Docker diagnostics cannot become trustworthy NoSuch evidence', async (t) => {
  t.mock.method(ChildProcess.prototype, 'kill', () => false)
  const { checker } = await fixture(t, 'control-overflow')
  assert.equal(await checker.terminate(id), false)
})

test('W09 parseClamAvSignatureDate and checkSignatureFreshness enforce 7-day freshness', async (t) => {
  const parsed = parseClamAvSignatureDate('ClamAV 1.4.6/28194/Fri Dec 04 10:00:00 2026')
  assert.equal(parsed?.toISOString(), '2026-12-04T10:00:00.000Z')
  assert.equal(parseClamAvSignatureDate('malformed'), null)

  const fixedNow = () => new Date('2026-12-04T12:00:00.000Z')
  const fresh = await fixture(t, 'sig-fresh')
  const ok = await fresh.checker.checkSignatureFreshness(7 * 86_400, fixedNow)
  assert.equal(ok.fresh, true)
  assert.equal(ok.reason, 'FRESH')

  const stale = await fixture(t, 'sig-stale')
  const bad = await stale.checker.checkSignatureFreshness(7 * 86_400, fixedNow)
  assert.equal(bad.fresh, false)
  assert.equal(bad.reason, 'MALWARE_DATABASE_STALE')
})
