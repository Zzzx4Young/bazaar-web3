import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID, sign, createHash } from 'node:crypto'
import { readFile, writeFile, access, mkdtemp, rm, open } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { epochFixture } from './helpers/epoch-transition.mjs'
import { stable } from '../dist/web3/chain-observer.js'
import {
  readSignedCheckpoint,
  recoveryDocumentContext,
  createWitnessCheckpointGuard
} from '../dist/auth/recovery-authority.js'
import { captureCheckpointHistory } from '../dist/auth/checkpoint-history.js'
import { LedgerWitness } from '../dist/auth/ledger-witness.js'
import { syncBackupDirectory } from '../dist/delivery-files/backup-crypto.js'
import { LocalRecoveryAuthorizationJournal } from '../dist/auth/recovery-authorization-publication.js'
import { PublishedRecoveryConsumptionGuard } from '../dist/auth/recovery-consumption-checkpoint.js'
import {
  createPublishedEpochConsumption,
  prepareEpochTransitionAuthorization,
  createEpochTransitionHandler,
  epochTransitionContext
} from '../dist/auth/epoch-transition.js'

test('epoch budget: pre-consumption refusal, then sealed checkpoint reuses the outstanding-event quota without deleting history', async () => {
  const f = await epochFixture()
  let successorDirectory
  try {
    await f.handler().apply(f.plan)
    async function next(checkpoint = f.pub.options, witness = f.witness) {
      const cp = await readSignedCheckpoint(checkpoint)
      const plan = { ...f.plan, runId: randomUUID(), newEpoch: randomUUID() }
      const grant = await prepareEpochTransitionAuthorization({
        witness,
        checkpoint,
        plan,
        configurationVersion: 'C1',
        nonce: randomUUID()
      })
      const document = {
        payload: grant,
        signature: sign(
          null,
          Buffer.from(epochTransitionContext + stable(grant)),
          f.keys.privateKey
        ).toString('base64')
      }
      await writeFile(f.options.authorizationFile, JSON.stringify(document), { mode: 0o600 })
      const journal = new LocalRecoveryAuthorizationJournal({
        directory: f.dirs.journal,
        usedDirectory: f.dirs.used,
        binding: {
          environmentId: 'epoch-local',
          recoveryId: plan.runId,
          checkpointHash: cp.hash,
          configurationVersion: 'C1'
        }
      })
      return {
        plan,
        handler: createEpochTransitionHandler({
          witness,
          checkpoint,
          authorizationFile: f.options.authorizationFile,
          usedDirectory: f.dirs.used,
          configurationVersion: 'C1',
          consumption: createPublishedEpochConsumption({
            journal,
            store: f.store,
            guard: new PublishedRecoveryConsumptionGuard({ journal, store: f.store })
          })
        })
      }
    }
    for (let i = 1; i < 32; i++) {
      const n = await next()
      await n.handler.apply(n.plan)
    }
    await f.witness.verify()
    const before = await readFile(join(f.dirs.witness, 'head.json'), 'utf8')
    const n = await next()
    await assert.rejects(n.handler.apply(n.plan), /WALLET_UNAVAILABLE/)
    const receiptCount = (await f.journal.readReceipts()).length
    const [events] = await f.security.client
      .$queryRaw`SELECT count(*)::int AS n FROM "WalletLedgerEvent"`
    const pending = await access(join(f.dirs.witness, 'pending.json')).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false
        throw error
      }
    )
    console.log(
      JSON.stringify({
        event: 'epoch_budget_outcome',
        receiptCount,
        eventCount: events.n,
        pending,
        headUnchanged: (await readFile(join(f.dirs.witness, 'head.json'), 'utf8')) === before
      })
    )
    assert.equal(receiptCount, 32, 'admission failure must not burn the next grant')
    assert.equal(events.n, 32)
    assert.equal(pending, false, 'resource rejection must not create commit ambiguity')
    await f.witness.verify()
    // A custodian verifies the old guarded state under the OWNER snapshot before
    // signing its successor. This attests an outcome; it never authorizes an effect.
    successorDirectory = await mkdtemp(join(tmpdir(), 'epoch-successor-'))
    const checkpoint = {
      ...f.pub.options,
      checkpointFile: join(successorDirectory, 'checkpoint.json'),
      historyFile: join(successorDirectory, 'history.json'),
      configurationFile: join(successorDirectory, 'configuration.json')
    }
    await f.witness.withOwnerRecoverySnapshot(async (digest, tx) => {
      const head = JSON.parse(await readFile(join(f.dirs.witness, 'head.json'), 'utf8'))
      assert.equal(head.digest, digest)
      await f.guard(head, tx)
      const parent = await readSignedCheckpoint(f.pub.options)
      const history = JSON.stringify(await captureCheckpointHistory(tx, 'wallet', f.security.id))
      const payload = {
        version: 1,
        kind: 'witness-checkpoint',
        checkpointId: randomUUID(),
        environmentId: 'epoch-local',
        namespace: 'wallet',
        ledgerId: f.security.id,
        head,
        historyHash: createHash('sha256').update(history).digest('hex'),
        parentCheckpointHash: parent.hash
      }
      const document = {
        payload,
        signature: sign(
          null,
          Buffer.from(recoveryDocumentContext + stable(payload)),
          f.keys.privateKey
        ).toString('base64')
      }
      for (const [file, value] of [
        [checkpoint.historyFile, history],
        [checkpoint.checkpointFile, JSON.stringify(document)],
        [checkpoint.configurationFile, JSON.stringify(checkpoint)]
      ]) {
        const fd = await open(file, 'wx', 0o644)
        try {
          await fd.writeFile(value)
          await fd.sync()
        } finally {
          await fd.close()
        }
      }
      await syncBackupDirectory(successorDirectory)
    })
    execFileSync('sudo', ['-n', 'chown', '-R', '0:0', successorDirectory])
    execFileSync('sudo', ['-n', 'chmod', '755', successorDirectory])
    const successor = new LedgerWitness(
      f.security.client,
      f.security.id,
      f.dirs.witness,
      'wallet',
      createWitnessCheckpointGuard(checkpoint)
    )
    await successor.verify()
    const resumed = await next(checkpoint, successor)
    assert.equal((await resumed.handler.apply(resumed.plan)).epoch, resumed.plan.newEpoch)
    assert.equal((await f.journal.readReceipts()).length, 33)
    assert.equal(
      (await f.security.client.$queryRaw`SELECT count(*)::int AS n FROM "WalletLedgerEvent"`)[0].n,
      33
    )
    await successor.verify()
  } finally {
    if (successorDirectory) {
      execFileSync('sudo', [
        '-n',
        'chown',
        '-R',
        String(process.getuid()) + ':' + String(process.getgid()),
        successorDirectory
      ])
      await rm(successorDirectory, { recursive: true, force: true })
    }
    await f.close()
  }
})
