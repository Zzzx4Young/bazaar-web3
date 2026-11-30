import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID, sign } from 'node:crypto'
import { readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { epochFixture } from './helpers/epoch-transition.mjs'
import { stable } from '../dist/web3/chain-observer.js'
import { readSignedCheckpoint } from '../dist/auth/recovery-authority.js'
import { LocalRecoveryAuthorizationJournal } from '../dist/auth/recovery-authorization-publication.js'
import { PublishedRecoveryConsumptionGuard } from '../dist/auth/recovery-consumption-checkpoint.js'
import {
  createPublishedEpochConsumption,
  prepareEpochTransitionAuthorization,
  createEpochTransitionHandler,
  epochTransitionContext
} from '../dist/auth/epoch-transition.js'

test('epoch budget: reject the 33rd transition before burning its grant or creating pending', async () => {
  const f = await epochFixture()
  try {
    await f.handler().apply(f.plan)
    const cp = await readSignedCheckpoint(f.pub.options)
    async function next() {
      const plan = { ...f.plan, runId: randomUUID(), newEpoch: randomUUID() }
      const grant = await prepareEpochTransitionAuthorization({
        witness: f.witness,
        checkpoint: f.pub.options,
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
          witness: f.witness,
          checkpoint: f.pub.options,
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
  } finally {
    await f.close()
  }
})
