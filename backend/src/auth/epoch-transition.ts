import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, lstat, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { PrismaClient } from '../generated/prisma/client.js'
import type { Transaction } from '../database/transaction.js'
import { stable } from '../web3/chain-observer.js'
import { syncBackupDirectory } from '../delivery-files/backup-crypto.js'
import { captureCheckpointHistory, readCheckpointMetadata } from './checkpoint-history.js'
import {
  readSignedCheckpoint,
  type CheckpointOptions,
  type WitnessHead
} from './recovery-authority.js'
import type { LedgerWitness } from './ledger-witness.js'
import { consumptionPublication } from './recovery-consumption-checkpoint.js'
import type {
  RecoveryConsumptionReceipt,
  RecoveryConsumptionSnapshot,
  RecoveryConsumptionGuard
} from './recovery-authorization-publication.js'
import {
  epochTransitionKind,
  epochGrantBytes,
  epochPublicBytes,
  validateEpochPlan,
  verifyEpochDocument,
  verifyEpochConsumption,
  assertEpochTransitionAdmission,
  assertEpochTransitionEventFits,
  verifyEpochCheckpointHistory,
  type EpochTransitionPlan,
  type EpochTransitionTarget,
  type EpochTransitionAuthorization,
  type EpochTransitionEvent,
  type EpochConsumptionProof
} from './epoch-transition-proof.js'
export { epochTransitionContext } from './epoch-transition-proof.js'
export type {
  EpochTransitionPlan,
  EpochTransitionTarget,
  EpochTransitionAuthorization,
  EpochConsumptionProof
} from './epoch-transition-proof.js'
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
function fail(): never {
  throw new Error('EPOCH_TRANSITION_HOLD')
}
export const epochBackupDigest = (manifest: unknown) => sha(stable(manifest))
export interface EpochTransitionHandler {
  apply(plan: EpochTransitionPlan): Promise<{ epoch: string }>
}
export interface EpochRestoreOptions {
  plan: EpochTransitionPlan
  handler: EpochTransitionHandler
}
export interface EpochConsumption extends RecoveryConsumptionGuard {
  proof(receipt: RecoveryConsumptionReceipt): Promise<EpochConsumptionProof>
}
export function createPublishedEpochConsumption(o: {
  guard: RecoveryConsumptionGuard
  journal: { readReceipts(): Promise<RecoveryConsumptionSnapshot[]> }
  store: { recoveryConsumptionProof(nonce: string): Promise<EpochConsumptionProof> }
}): EpochConsumption {
  return {
    consume: (r) => o.guard.consume(r),
    async proof(r) {
      const saved = (await o.journal.readReceipts()).find((x) => x.nonce === r.nonce)
      if (
        !saved ||
        stable({ ...r, version: 1, status: 'consumed', environmentId: saved.environmentId }) !==
          stable(saved)
      )
        fail()
      const proof = await o.store.recoveryConsumptionProof(r.nonce)
      if (stable(proof.entry) !== stable(consumptionPublication(saved))) fail()
      return proof
    }
  }
}
export async function readEpochTarget(
  target: PrismaClient | Transaction
): Promise<EpochTransitionTarget> {
  const [row] = await target.$queryRaw<EpochTransitionTarget[]>`
    SELECT c.system_identifier::text AS "clusterId",d.oid::text AS "databaseOid",
      current_database() AS "databaseName",n.oid::text AS "schemaOid",current_schema() AS "schemaName"
    FROM pg_control_system() c JOIN pg_database d ON d.datname=current_database()
    JOIN pg_namespace n ON n.nspname=current_schema()`
  if (!row) fail()
  return row
}
export async function readEpochTransitionAuthorization(o: {
  authorizationFile: string
  publicKeyFile: string
  expected: {
    plan: EpochTransitionPlan
    environmentId: string
    ledgerId: string
    checkpointHash: string
    configurationVersion: string
  }
  now?: () => Date
}) {
  const bytes = await epochPublicBytes(o.authorizationFile, epochGrantBytes)
  const document = verifyEpochDocument(
    JSON.parse(bytes.toString()),
    await epochPublicBytes(o.publicKeyFile, 16384)
  )
  const p = document.payload,
    e = o.expected
  if (
    stable(p.plan) !== stable(e.plan) ||
    p.environmentId !== e.environmentId ||
    p.ledgerId !== e.ledgerId ||
    p.checkpointHash !== e.checkpointHash ||
    p.configurationVersion !== e.configurationVersion
  )
    fail()
  const now = (o.now ?? (() => new Date()))().getTime()
  if (Date.parse(p.issuedAt) > now || Date.parse(p.expiresAt) <= now)
    throw new Error('EPOCH_AUTHORIZATION_EXPIRED')
  return { payload: p, document, hash: sha(stable(document)) }
}
export async function prepareEpochTransitionAuthorization(o: {
  witness: LedgerWitness
  checkpoint: CheckpointOptions
  plan: EpochTransitionPlan
  configurationVersion: string
  nonce: string
  now?: () => Date
}): Promise<EpochTransitionAuthorization> {
  validateEpochPlan(o.plan)
  await o.witness.verify()
  const cp = await readSignedCheckpoint(o.checkpoint)
  return o.witness.withOwnerRecoverySnapshot(async (digest, tx) => {
    const stored = JSON.parse(
      (await epochPublicBytes(join(o.witness.directory, 'head.json'), 16384)).toString()
    ) as WitnessHead
    const head = {
      version: stored.version,
      ledgerId: stored.ledgerId,
      sequence: stored.sequence,
      digest: stored.digest
    }
    if (
      head.digest !== digest ||
      head.ledgerId !== o.checkpoint.ledgerId ||
      o.witness.namespace !== 'wallet' ||
      cp.payload.pending
    )
      fail()
    const before = await readCheckpointMetadata(tx, 'wallet')
    const [after] = await tx.$queryRaw<{ row: string }[]>`
      SELECT jsonb_set(to_jsonb(t),'{recoveryEpoch}',to_jsonb(${o.plan.newEpoch}::text))::text AS row
      FROM "WalletLedgerMeta" t WHERE "singleton"=true`
    const issued = (o.now ?? (() => new Date()))()
    return {
      version: 1,
      kind: 'wallet-epoch-transition',
      purpose: 'rotate-recovery-epoch',
      environmentId: o.checkpoint.environmentId,
      ledgerId: o.witness.ledgerId,
      namespace: 'wallet',
      checkpointHash: cp.hash,
      configurationVersion: o.configurationVersion,
      plan: o.plan,
      nonce: o.nonce,
      issuedAt: issued.toISOString(),
      expiresAt: new Date(issued.getTime() + 300000).toISOString(),
      acceptedHead: head,
      beforeMeta: before.value,
      afterMeta: JSON.parse(after.row),
      beforeMetadataDigest: before.digest,
      afterMetadataDigest: sha('WalletLedgerMeta\n' + after.row),
      beforeHistory: await captureCheckpointHistory(tx, 'wallet', o.witness.ledgerId)
    }
  })
}
async function localConsume(directory: string, receipt: RecoveryConsumptionReceipt) {
  const s = await lstat(directory)
  if (
    resolve(directory) !== directory ||
    (await realpath(directory)) !== directory ||
    !s.isDirectory() ||
    s.uid !== process.getuid?.() ||
    s.mode & 0o077
  )
    fail()
  const f = await open(
    join(directory, receipt.nonce),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  )
  try {
    await f.writeFile(JSON.stringify({ version: 1, status: 'consumed', ...receipt }))
    await f.sync()
  } finally {
    await f.close()
  }
  await syncBackupDirectory(directory)
}
export function createEpochTransitionHandler(o: {
  witness: LedgerWitness
  checkpoint: CheckpointOptions
  authorizationFile: string
  usedDirectory: string
  configurationVersion: string
  consumption: EpochConsumption
  now?: () => Date
  checkpointHook?: (stage: string, tx: Transaction) => Promise<void>
}): EpochTransitionHandler {
  return {
    async apply(plan) {
      validateEpochPlan(plan)
      if (
        o.checkpoint.publicKeyFile === o.authorizationFile ||
        o.witness.namespace !== 'wallet' ||
        o.witness.ledgerId !== o.checkpoint.ledgerId
      )
        fail()
      // The normal pre-guard validates every persistent transition, including old signatures
      // after their admission window. A consumed retry never goes through first-use parsing.
      return o.witness.run(
        async (tx) => {
          const events = await tx.$queryRaw<{ payload: EpochTransitionEvent }[]>`
        SELECT "payload" FROM "WalletLedgerEvent" WHERE "payload"->>'kind'=${epochTransitionKind}
        AND "payload"->'authorization'->'payload'->'plan'->>'runId'=${plan.runId}`
          const actual = await readCheckpointMetadata(tx, 'wallet')
          if (events.length) {
            if (
              events.length !== 1 ||
              events[0].payload.authorization.payload.configurationVersion !==
                o.configurationVersion ||
              events[0].payload.authorization.payload.environmentId !==
                o.checkpoint.environmentId ||
              events[0].payload.authorization.payload.ledgerId !== o.checkpoint.ledgerId ||
              stable(events[0].payload.authorization.payload.plan) !== stable(plan) ||
              actual.digest !== events[0].payload.authorization.payload.afterMetadataDigest ||
              actual.value.recoveryEpoch !== plan.newEpoch
            )
              fail()
            return { epoch: plan.newEpoch }
          }
          const cp = await readSignedCheckpoint(o.checkpoint)
          const grant = await readEpochTransitionAuthorization({
            ...o,
            publicKeyFile: o.checkpoint.publicKeyFile,
            expected: {
              plan,
              environmentId: o.checkpoint.environmentId,
              ledgerId: o.witness.ledgerId,
              checkpointHash: cp.hash,
              configurationVersion: o.configurationVersion
            }
          })
          const g = grant.payload
          const stored = JSON.parse(
            (await epochPublicBytes(join(o.witness.directory, 'head.json'), 16384)).toString()
          ) as WitnessHead
          const head = {
            version: stored.version,
            ledgerId: stored.ledgerId,
            sequence: stored.sequence,
            digest: stored.digest
          }
          if (
            stable(head) !== stable(g.acceptedHead) ||
            actual.digest !== g.beforeMetadataDigest ||
            stable(actual.value) !== stable(g.beforeMeta) ||
            stable(await captureCheckpointHistory(tx, 'wallet', o.witness.ledgerId)) !==
              stable(g.beforeHistory)
          )
            fail()
          if (!o.checkpoint.historyFile || !cp.payload.historyHash)
            throw new Error('EPOCH_TRANSITION_HISTORY_REQUIRED')
          const historyBytes = await epochPublicBytes(o.checkpoint.historyFile, 4_000_000)
          if (sha(historyBytes) !== cp.payload.historyHash) fail()
          const { outstanding } = await verifyEpochCheckpointHistory(
            tx,
            JSON.parse(historyBytes.toString()),
            o.checkpoint,
            cp.hash,
            head
          )
          await assertEpochTransitionAdmission(
            tx,
            grant.document,
            grant.hash,
            (o.now ?? (() => new Date()))().toISOString(),
            outstanding
          )
          await o.checkpointHook?.('before-epoch-consumption', tx)
          const receipt: RecoveryConsumptionReceipt = {
            nonce: g.nonce,
            authorizationHash: grant.hash,
            recoveryId: plan.runId,
            checkpointHash: g.checkpointHash,
            configurationVersion: g.configurationVersion,
            consumedAt: (o.now ?? (() => new Date()))().toISOString()
          }
          await o.consumption.consume(receipt)
          await localConsume(o.usedDirectory, receipt)
          const proof = await o.consumption.proof(receipt)
          await o.checkpointHook?.('after-epoch-consumption', tx)
          const admittedAt = (o.now ?? (() => new Date()))().toISOString()
          if (
            Date.parse(admittedAt) < Date.parse(g.issuedAt) ||
            Date.parse(admittedAt) >= Date.parse(g.expiresAt)
          )
            throw new Error('EPOCH_AUTHORIZATION_EXPIRED')
          const event: EpochTransitionEvent = {
            kind: epochTransitionKind,
            authorization: grant.document,
            authorizationHash: grant.hash,
            consumption: proof,
            admittedAt
          }
          verifyEpochConsumption(event, await epochPublicBytes(o.checkpoint.publicKeyFile, 16384))
          await assertEpochTransitionEventFits(tx, event, outstanding)
          await tx.$executeRaw`UPDATE "WalletLedgerMeta" SET "recoveryEpoch"=${plan.newEpoch}::uuid WHERE "singleton"=true`
          await tx.$executeRaw`INSERT INTO "WalletLedgerEvent" ("operationId","phase","payload")
        VALUES (${g.nonce}::uuid,'committed',${JSON.stringify(event)}::jsonb)`
          const after = await readCheckpointMetadata(tx, 'wallet')
          if (after.digest !== g.afterMetadataDigest || stable(after.value) !== stable(g.afterMeta))
            fail()
          await o.checkpointHook?.('before-epoch-commit', tx)
          return { epoch: plan.newEpoch }
        },
        { timeout: 30000 }
      )
    }
  }
}
