import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { fork } from 'node:child_process'
import { sign, randomUUID } from 'node:crypto'
import { readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { epochFixture } from './helpers/epoch-transition.mjs'
import { LedgerWitness } from '../dist/auth/ledger-witness.js'
import { stageWitnessRecovery } from '../dist/auth/controlled-witness-recovery.js'
import { createEpochTransitionHandler } from '../dist/auth/epoch-transition.js'
import { recoveryDocumentContext } from '../dist/auth/recovery-authority.js'
import { stable } from '../dist/web3/chain-observer.js'

async function ownerCandidate(f, outcome) {
  const options = {
    ...f.pub.options,
    sourceDirectory: f.dirs.witness,
    namespace: 'wallet',
    client: f.security.client,
    ledgerId: f.security.id,
    targetDirectory: join(f.root, 'candidate')
  }
  if (outcome !== 'head') {
    // A post-fault attestation chooses an actual before/after outcome only after
    // checking the OLD protected guard. It never authorizes a new epoch effect.
    await f.witness.withOwnerRecoverySnapshot(async (digest, tx) => {
      const pending = JSON.parse(await readFile(join(f.dirs.witness, 'pending.json'), 'utf8'))
      assert.equal(digest, pending[outcome].digest)
      await f.guard(pending[outcome], tx)
      const head = JSON.parse(await readFile(join(f.dirs.witness, 'head.json'), 'utf8'))
      const payload = {
        version: 1,
        kind: 'witness-checkpoint',
        checkpointId: randomUUID(),
        environmentId: 'epoch-local',
        namespace: 'wallet',
        ledgerId: f.security.id,
        head,
        pending
      }
      options.checkpointFile = join(f.root, 'owner-outcome.json')
      await writeFile(
        options.checkpointFile,
        JSON.stringify({
          payload,
          signature: sign(
            null,
            Buffer.from(recoveryDocumentContext + stable(payload)),
            f.keys.privateKey
          ).toString('base64')
        }),
        { mode: 0o600 }
      )
    })
    await assert.rejects(
      stageWitnessRecovery({
        ...options,
        outcome: outcome === 'after' ? 'before' : 'after',
        targetDirectory: join(f.root, 'wrong-outcome')
      }),
      /CHECKPOINT_MISMATCH/
    )
  }
  await stageWitnessRecovery({ ...options, outcome })
  const candidate = new LedgerWitness(
    f.security.client,
    f.security.id,
    options.targetDirectory,
    'wallet',
    f.guard,
    f.pubOptions
  )
  await candidate.verify()
  return candidate
}

async function killAt(f, stage) {
  const child = fork('tests/helpers/epoch-transition-process.mjs', [], {
    env: { ...process.env, EPOCH_LEDGER_URL: f.security.url.toString() },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  let reached = false
  const timer = setTimeout(() => child.kill('SIGTERM'), 20000)
  try {
    return await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('message', async (message) => {
        try {
          if (message.type === 'request') {
            assert.ok(['consume', 'proof'].includes(message.action))
            const result = await f.options.consumption[message.action](message.receipt)
            child.send({ type: 'reply', id: message.id, result })
          } else if (message.type === 'stage') {
            assert.equal(message.stage, stage)
            reached = true
            child.kill('SIGKILL')
          } else if (message.type === 'error') {
            reject(new Error('Epoch child stopped before checkpoint: ' + message.code))
          }
        } catch (error) {
          reject(error)
        }
      })
      child.once('exit', (code, signal) => {
        try {
          assert.equal(reached, true, 'requested durable boundary was not reached')
          assert.equal(code, null)
          assert.equal(signal, 'SIGKILL')
          resolve()
        } catch (error) {
          reject(error)
        }
      })
      child.send({
        type: 'start',
        stage,
        ledgerId: f.security.id,
        directory: f.dirs.witness,
        checkpoint: f.pub.options,
        publication: f.pubOptions,
        plan: f.plan,
        authorizationFile: f.options.authorizationFile,
        usedDirectory: f.dirs.used,
        clock: f.clock().toISOString()
      })
    })
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

for (const stage of [
  'before-epoch-consumption',
  'after-epoch-consumption',
  'before-db-commit',
  'after-db-commit',
  'after-apply'
]) {
  test(`epoch actual SIGKILL: ${stage}`, async () => {
    const f = await epochFixture()
    try {
      const before = await readFile(join(f.dirs.witness, 'head.json'), 'utf8')
      await killAt(f, stage)
      const committed = ['after-db-commit', 'after-apply'].includes(stage)
      const consumed = stage !== 'before-epoch-consumption'
      const ambiguous = ['before-db-commit', 'after-db-commit'].includes(stage)
      const [meta] = await f.security.client
        .$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta" WHERE "singleton"=true`
      const [events] = await f.security.client
        .$queryRaw`SELECT count(*)::int AS n FROM "WalletLedgerEvent"`
      assert.equal(meta.recoveryEpoch, committed ? f.plan.newEpoch : f.security.epoch)
      assert.equal(events.n, committed ? 1 : 0)
      assert.equal((await f.journal.readReceipts()).length, consumed ? 1 : 0)
      if (ambiguous) {
        await access(join(f.dirs.witness, 'pending.json'))
        await assert.rejects(f.witness.verify(), /WALLET_UNAVAILABLE/)
        await assert.rejects(f.handler().apply(f.plan), /WALLET_UNAVAILABLE/)
        assert.equal(await readFile(join(f.dirs.witness, 'head.json'), 'utf8'), before)
        const candidate = await ownerCandidate(f, committed ? 'after' : 'before')
        const handler = createEpochTransitionHandler({ ...f.options, witness: candidate })
        if (committed) {
          f.advance(600000)
          assert.equal((await handler.apply(f.plan)).epoch, f.plan.newEpoch)
          assert.equal((await f.journal.readReceipts()).length, 1)
        } else await assert.rejects(handler.apply(f.plan), /WALLET_UNAVAILABLE/)
        // Owner staging leaves the original ambiguity evidence untouched.
        await access(join(f.dirs.witness, 'pending.json'))
        await access(join(f.dirs.witness, 'lock'))
      } else if (stage === 'after-epoch-consumption') {
        await assert.rejects(f.witness.verify(), /WALLET_UNAVAILABLE/)
        await assert.rejects(f.handler().apply(f.plan), /WALLET_UNAVAILABLE/)
        assert.equal(await readFile(join(f.dirs.witness, 'head.json'), 'utf8'), before)
        const candidate = await ownerCandidate(f, 'head')
        await assert.rejects(
          createEpochTransitionHandler({ ...f.options, witness: candidate }).apply(f.plan),
          /WALLET_UNAVAILABLE/
        )
      } else {
        if (committed) f.advance(600000)
        const witness = committed ? f.witness : await ownerCandidate(f, 'head')
        assert.equal(
          (await createEpochTransitionHandler({ ...f.options, witness }).apply(f.plan)).epoch,
          f.plan.newEpoch
        )
        assert.equal((await f.journal.readReceipts()).length, 1)
        const [count] = await f.security.client
          .$queryRaw`SELECT count(*)::int AS n FROM "WalletLedgerEvent"`
        assert.equal(count.n, 1)
      }
    } finally {
      await f.close()
    }
  })
}
