import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { epochFixture } from './helpers/epoch-transition.mjs'
import { prepareEpochTransitionAuthorization } from '../dist/auth/epoch-transition.js'

async function verifyInNewProcess(f) {
  const child = fork('tests/helpers/epoch-transition-process.mjs', [], {
    env: { ...process.env, EPOCH_LEDGER_URL: f.security.url.toString() },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  const timer = setTimeout(() => child.kill('SIGTERM'), 10000)
  const messages = []
  try {
    const exit = new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('message', (message) => messages.push(message))
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
    child.send({
      type: 'start',
      action: 'verify',
      ledgerId: f.security.id,
      directory: f.dirs.witness,
      checkpoint: f.pub.options,
      publication: f.pubOptions
    })
    assert.deepEqual(await exit, { code: 0, signal: null })
    return messages
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}
async function replaceOnlyLocalHead(f) {
  // Deliberate owner tampering in an isolated test. A matching local digest is
  // insufficient: the unchanged external signed checkpoint must still protect it.
  const file = join(f.dirs.witness, 'head.json')
  const head = JSON.parse(await readFile(file, 'utf8'))
  const digest = await f.witness.withOwnerRecoverySnapshot(async (digest) => digest)
  const changed = { ...head, digest, sequence: head.sequence + 1 }
  await writeFile(file, JSON.stringify(changed), { mode: 0o600 })
  return changed
}

test('epoch durable proof: fresh process verifies after expiry without grant or signer files', async () => {
  const f = await epochFixture()
  try {
    await f.handler().apply(f.plan)
    await rm(f.options.authorizationFile)
    await rm(join(f.root, 'sign.pem'))
    f.advance(600000)
    assert.deepEqual(await verifyInNewProcess(f), [{ type: 'verified' }])
    assert.equal((await f.handler().apply(f.plan)).epoch, f.plan.newEpoch)
    assert.equal((await f.journal.readReceipts()).length, 1)
  } finally {
    await f.close()
  }
})

test('epoch signed history: deleting a required claim is rejected even with a forged matching local head', async () => {
  const f = await epochFixture()
  try {
    const operationId = randomUUID()
    await f.witness.run(
      (tx) => tx.$executeRaw`INSERT INTO "WalletLedgerClaim"
      ("chainId","address","accountId","operationId")
      VALUES (11155111,${'0x' + '4'.repeat(40)},${randomUUID()}::uuid,${operationId}::uuid)`
    )
    const payload = await prepareEpochTransitionAuthorization({
      witness: f.witness,
      checkpoint: f.pub.options,
      plan: f.plan,
      configurationVersion: 'C1',
      nonce: randomUUID(),
      now: f.clock
    })
    await f.signGrant(payload)
    await f.handler().apply(f.plan)
    await f.security.client
      .$executeRaw`DELETE FROM "WalletLedgerClaim" WHERE "operationId"=${operationId}::uuid`
    const forged = await replaceOnlyLocalHead(f)
    await assert.rejects(
      f.witness.withOwnerRecoverySnapshot((digest, tx) => f.guard(forged, tx)),
      /CHECKPOINT_HISTORY_MISMATCH/
    )
    assert.deepEqual(await verifyInNewProcess(f), [{ type: 'error', code: 'WALLET_UNAVAILABLE' }])
  } finally {
    await f.close()
  }
})

for (const attack of [
  'non-epoch-meta',
  'deleted-event',
  'consumption-signature',
  'duplicate-event'
]) {
  test(`epoch durable proof rejects ${attack} with a matching local head`, async () => {
    const f = await epochFixture()
    try {
      await f.handler().apply(f.plan)
      if (attack === 'non-epoch-meta')
        await f.security.client.$executeRaw`UPDATE "WalletLedgerMeta" SET "maintenance"=true`
      else if (attack === 'deleted-event')
        await f.security.client.$executeRaw`DELETE FROM "WalletLedgerEvent"`
      else if (attack === 'consumption-signature')
        await f.security.client.$executeRaw`UPDATE "WalletLedgerEvent" SET "payload"=
          jsonb_set("payload",'{consumption,document,signature}',to_jsonb(${'A'.repeat(86) + '=='}::text))`
      else
        await f.security.client
          .$executeRaw`INSERT INTO "WalletLedgerEvent" ("operationId","phase","payload")
          SELECT ${randomUUID()}::uuid,'committed',"payload" FROM "WalletLedgerEvent" LIMIT 1`
      await replaceOnlyLocalHead(f)
      assert.deepEqual(await verifyInNewProcess(f), [{ type: 'error', code: 'WALLET_UNAVAILABLE' }])
      assert.equal((await f.journal.readReceipts()).length, 1)
    } finally {
      await f.close()
    }
  })
}
