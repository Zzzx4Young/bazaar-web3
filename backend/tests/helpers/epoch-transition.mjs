import { Buffer } from 'node:buffer'
import { generateKeyPairSync, sign, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { isolatedLedger } from './wallet-ledger.mjs'
import { sandbox, connect } from './database.mjs'
import { createOwnedDatabase } from './owned-database.mjs'
import { LedgerWitness, registerLedgerWitness } from '../../dist/auth/ledger-witness.js'
import {
  createWitnessCheckpointGuard,
  readSignedCheckpoint
} from '../../dist/auth/recovery-authority.js'
import { publishWitnessCheckpoint } from '../../dist/auth/checkpoint-publisher.js'
import { LocalRecoveryAuthorizationJournal } from '../../dist/auth/recovery-authorization-publication.js'
import { PublishedRecoveryConsumptionGuard } from '../../dist/auth/recovery-consumption-checkpoint.js'
import { LocalCheckpointPublicationStore } from '../../dist/auth/checkpoint-publication.js'
import { stable } from '../../dist/web3/chain-observer.js'
import * as m from '../../dist/auth/epoch-transition.js'
export async function epochFixture(publication = false) {
  const root = await mkdtemp(join(tmpdir(), 'epoch-pg-'))
  const security = await isolatedLedger(),
    db = await sandbox()
  const targetName = 'bazaar_web3_restore_' + randomUUID().replaceAll('-', '')
  const owned = await createOwnedDatabase(db, targetName)
  // createOwnedDatabase keeps its identity private; use our requested name explicitly.
  // The target used for the plan is a separate owned database, never bazaar_test.
  const targetUrl = new URL(db.url)
  targetUrl.pathname = '/' + targetName
  targetUrl.searchParams.set('schema', 'public')
  const target = await connect(targetUrl)
  const dirs = Object.fromEntries(
    ['witness', 'used', 'journal', 'custody'].map((x) => [x, join(root, x)])
  )
  dirs.public = await mkdtemp(join(tmpdir(), 'epoch-pin-'))
  for (const [key, d] of Object.entries(dirs)) if (key !== 'public') await mkdir(d, { mode: 0o700 })
  const keys = generateKeyPairSync('ed25519'),
    publicKeyFile = join(dirs.public, 'pin.pem'),
    privateKeyFile = join(root, 'sign.pem')
  await writeFile(publicKeyFile, keys.publicKey.export({ type: 'spki', format: 'pem' }), {
    mode: 0o644
  })
  await writeFile(privateKeyFile, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600
  })
  const pubOptions = publication ? { environmentId: 'epoch-local' } : undefined
  const initial = new LedgerWitness(
    security.client,
    security.id,
    dirs.witness,
    'wallet',
    undefined,
    pubOptions
  )
  await initial.initializeFresh()
  const pub = await publishWitnessCheckpoint({
    witness: initial,
    environmentId: 'epoch-local',
    publicDirectory: dirs.public,
    publicKeyFile,
    privateKeyFile,
    label: 'base'
  })
  execFileSync('sudo', ['-n', 'chown', '-R', '0:0', dirs.public])
  execFileSync('sudo', ['-n', 'chmod', '755', dirs.public])
  const guard = createWitnessCheckpointGuard(pub.options)
  const witness = new LedgerWitness(
    security.client,
    security.id,
    dirs.witness,
    'wallet',
    guard,
    pubOptions
  )
  registerLedgerWitness(security.client, witness)
  const plan = {
    runId: randomUUID(),
    newEpoch: randomUUID(),
    backupId: randomUUID(),
    backupDigest: 'a'.repeat(64),
    target: await m.readEpochTarget(target.client)
  }
  const journal = new LocalRecoveryAuthorizationJournal({
    directory: dirs.journal,
    usedDirectory: dirs.used,
    binding: {
      environmentId: 'epoch-local',
      recoveryId: plan.runId,
      checkpointHash: (await readSignedCheckpoint(pub.options)).hash,
      configurationVersion: 'C1'
    }
  })
  const custodyPublicKeyFile = join(root, 'custody-authority.pub')
  await writeFile(custodyPublicKeyFile, keys.publicKey.export({ type: 'spki', format: 'pem' }), {
    mode: 0o600
  })
  const store = new LocalCheckpointPublicationStore({
    directory: dirs.custody,
    publicKeyFile: custodyPublicKeyFile,
    privateKeyFile,
    encryptionKey: randomBytes(32),
    environmentId: 'epoch-local',
    configurationVersion: 'C1'
  })
  const guardConsumption = new PublishedRecoveryConsumptionGuard({ journal, store })
  const consumption = m.createPublishedEpochConsumption({ journal, store, guard: guardConsumption })
  const transaction = security.client.$transaction.bind(security.client)
  security.client.$transaction = (work, opts) =>
    transaction(async (tx) => {
      try {
        return await work(tx)
      } catch (e) {
        console.log(
          JSON.stringify({
            event: 'epoch_diagnostic',
            name: e.name,
            code: e.code,
            message: /^[A-Z_]+$/.test(e.message) ? e.message : 'redacted',
            frames: e.stack
              ?.split('\n')
              .filter((x) => x.trim().startsWith('at '))
              .slice(0, 3)
          })
        )
        throw e
      }
    }, opts)
  const authorizationFile = join(root, 'authorization.json')
  let clock = new Date()
  const payload = await m.prepareEpochTransitionAuthorization({
    witness,
    checkpoint: pub.options,
    plan,
    configurationVersion: 'C1',
    nonce: randomUUID(),
    now: () => clock
  })
  async function signGrant(p = payload) {
    const doc = {
      payload: p,
      signature: sign(
        null,
        Buffer.from(m.epochTransitionContext + stable(p)),
        keys.privateKey
      ).toString('base64')
    }
    await writeFile(authorizationFile, JSON.stringify(doc), { mode: 0o600 })
  }
  await signGrant()
  const options = {
    checkpointHook: async (stage) => console.log(JSON.stringify({ event: 'epoch_stage', stage })),
    witness,
    checkpoint: pub.options,
    authorizationFile,
    usedDirectory: dirs.used,
    configurationVersion: 'C1',
    consumption,
    now: () => clock
  }
  return {
    root,
    dirs,
    pub,
    security,
    db,
    owned,
    target,
    pubOptions,
    plan,
    payload,
    witness,
    guard,
    store,
    journal,
    keys,
    options,
    signGrant,
    clock: () => clock,
    advance(ms) {
      clock = new Date(clock.getTime() + ms)
    },
    handler(extra = {}) {
      return m.createEpochTransitionHandler({ ...options, ...extra })
    },
    async close() {
      await target?.onModuleDestroy()
      await owned.drop()
      await db.close()
      await security.close()
      execFileSync('sudo', [
        '-n',
        'chown',
        '-R',
        String(process.getuid()) + ':' + String(process.getgid()),
        dirs.public
      ])
      await rm(dirs.public, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  }
}
