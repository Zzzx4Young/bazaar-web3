import { createHash, createPublicKey, verify } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { stable } from '../web3/chain-observer.js'
import type { Transaction } from '../database/transaction.js'
import type { WitnessHead } from './recovery-authority.js'
import {
  readCheckpointMetadata,
  verifyImmutableCheckpointHistory,
  type CheckpointHistory
} from './checkpoint-history.js'
import { consumptionPublication } from './recovery-consumption-checkpoint.js'
import type { RecoveryConsumptionSnapshot } from './recovery-authorization-publication.js'
import type { RecoveryConsumptionProof } from './checkpoint-publication.js'

export const epochTransitionContext = 'bazaar-wallet-epoch-transition-v1\n'
export const epochTransitionKind = 'signed-epoch-transition-v1'
export const epochGrantBytes = 4_000_000
export const epochChainBytes = 8_000_000
export const epochConsumptionProofBytes = 256_000
const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const hex = /^[0-9a-f]{64}$/
const id = /^[a-zA-Z0-9._:-]{1,128}$/
const decimal = /^[1-9][0-9]*$/
function fail(): never {
  throw new Error('EPOCH_TRANSITION_INVALID')
}
export interface EpochTransitionTarget {
  clusterId: string
  databaseOid: string
  databaseName: string
  schemaOid: string
  schemaName: string
}
export interface EpochTransitionPlan {
  runId: string
  newEpoch: string
  backupId: string
  backupDigest: string
  target: EpochTransitionTarget
}
export interface EpochMeta {
  singleton: true
  ledgerId: string
  recoveryEpoch: string
  maintenance: false
}
export interface EpochTransitionAuthorization {
  version: 1
  kind: 'wallet-epoch-transition'
  purpose: 'rotate-recovery-epoch'
  environmentId: string
  ledgerId: string
  namespace: 'wallet'
  checkpointHash: string
  configurationVersion: string
  plan: EpochTransitionPlan
  nonce: string
  issuedAt: string
  expiresAt: string
  acceptedHead: WitnessHead
  beforeMeta: EpochMeta
  afterMeta: EpochMeta
  beforeMetadataDigest: string
  afterMetadataDigest: string
  beforeHistory: CheckpointHistory
}
export interface EpochSignedDocument {
  payload: EpochTransitionAuthorization
  signature: string
}
export type EpochConsumptionProof = RecoveryConsumptionProof & { documentBytes: string }
export interface EpochTransitionEvent {
  kind: typeof epochTransitionKind
  authorization: EpochSignedDocument
  authorizationHash: string
  consumption: EpochConsumptionProof
  admittedAt: string
}
function keys(v: unknown, allowed: string[]): asserts v is Record<string, unknown> {
  if (
    !v ||
    typeof v !== 'object' ||
    Array.isArray(v) ||
    Object.keys(v).sort().join(',') !== [...allowed].sort().join(',')
  )
    fail()
}
export function validateEpochPlan(v: unknown): asserts v is EpochTransitionPlan {
  keys(v, ['runId', 'newEpoch', 'backupId', 'backupDigest', 'target'])
  if (
    ![v.runId, v.newEpoch, v.backupId].every((x) => typeof x === 'string' && uuid.test(x)) ||
    typeof v.backupDigest !== 'string' ||
    !hex.test(v.backupDigest)
  )
    fail()
  keys(v.target, ['clusterId', 'databaseOid', 'databaseName', 'schemaOid', 'schemaName'])
  const t = v.target
  if (
    ![t.clusterId, t.databaseOid, t.schemaOid].every(
      (x) => typeof x === 'string' && decimal.test(x)
    ) ||
    typeof t.databaseName !== 'string' ||
    !/^bazaar_web3_restore_[a-f0-9]{16,40}$/.test(t.databaseName) ||
    typeof t.schemaName !== 'string' ||
    !/^[_a-z][_a-z0-9]{0,62}$/.test(t.schemaName)
  )
    fail()
}
function meta(v: unknown, ledgerId: string): asserts v is EpochMeta {
  keys(v, ['singleton', 'ledgerId', 'recoveryEpoch', 'maintenance'])
  if (
    v.singleton !== true ||
    v.maintenance !== false ||
    v.ledgerId !== ledgerId ||
    typeof v.recoveryEpoch !== 'string' ||
    !uuid.test(v.recoveryEpoch)
  )
    fail()
}
export function validateEpochAuthorization(v: unknown): asserts v is EpochTransitionAuthorization {
  keys(v, [
    'version',
    'kind',
    'purpose',
    'environmentId',
    'ledgerId',
    'namespace',
    'checkpointHash',
    'configurationVersion',
    'plan',
    'nonce',
    'issuedAt',
    'expiresAt',
    'acceptedHead',
    'beforeMeta',
    'afterMeta',
    'beforeMetadataDigest',
    'afterMetadataDigest',
    'beforeHistory'
  ])
  if (
    v.version !== 1 ||
    v.kind !== 'wallet-epoch-transition' ||
    v.purpose !== 'rotate-recovery-epoch' ||
    v.namespace !== 'wallet' ||
    typeof v.ledgerId !== 'string' ||
    !uuid.test(v.ledgerId) ||
    ![v.environmentId, v.configurationVersion].every((x) => typeof x === 'string' && id.test(x)) ||
    ![v.checkpointHash, v.beforeMetadataDigest, v.afterMetadataDigest].every(
      (x) => typeof x === 'string' && hex.test(x)
    ) ||
    typeof v.nonce !== 'string' ||
    !uuid.test(v.nonce)
  )
    fail()
  validateEpochPlan(v.plan)
  meta(v.beforeMeta, v.ledgerId)
  meta(v.afterMeta, v.ledgerId)
  if (
    v.afterMeta.recoveryEpoch !== v.plan.newEpoch ||
    v.beforeMeta.recoveryEpoch === v.plan.newEpoch ||
    stable({ ...v.beforeMeta, recoveryEpoch: v.plan.newEpoch }) !== stable(v.afterMeta) ||
    v.beforeMetadataDigest === v.afterMetadataDigest
  )
    fail()
  keys(v.acceptedHead, ['version', 'ledgerId', 'sequence', 'digest'])
  if (
    v.acceptedHead.version !== 1 ||
    v.acceptedHead.ledgerId !== v.ledgerId ||
    !Number.isSafeInteger(v.acceptedHead.sequence) ||
    Number(v.acceptedHead.sequence) < 0 ||
    Number(v.acceptedHead.sequence) >= Number.MAX_SAFE_INTEGER ||
    typeof v.acceptedHead.digest !== 'string' ||
    !hex.test(v.acceptedHead.digest)
  )
    fail()
  const issued = typeof v.issuedAt === 'string' ? Date.parse(v.issuedAt) : NaN
  const expires = typeof v.expiresAt === 'string' ? Date.parse(v.expiresAt) : NaN
  if (
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    expires <= issued ||
    expires - issued > 300000 ||
    new Date(issued).toISOString() !== v.issuedAt ||
    new Date(expires).toISOString() !== v.expiresAt
  )
    fail()
  keys(v.beforeHistory, ['version', 'namespace', 'ledgerId', 'metadataDigest', 'rows'])
  if (
    v.beforeHistory.version !== 1 ||
    v.beforeHistory.namespace !== 'wallet' ||
    v.beforeHistory.ledgerId !== v.ledgerId ||
    v.beforeHistory.metadataDigest !== v.beforeMetadataDigest
  )
    fail()
  keys(v.beforeHistory.rows, [
    'WalletLedgerClaim',
    'WalletLedgerEvent',
    'PaymentLedgerIntent',
    'PaymentLedgerResolution',
    'PaymentLedgerRefundExit'
  ])
  let count = 0
  for (const rows of Object.values(v.beforeHistory.rows)) {
    if (
      !Array.isArray(rows) ||
      (count += rows.length) > 40000 ||
      rows.some((r) => typeof r !== 'string' || !hex.test(r)) ||
      new Set(rows).size !== rows.length
    )
      fail()
  }
}
export async function epochPublicBytes(path: string, limit: number) {
  if (resolve(path) !== path || (await realpath(path)) !== path) fail()
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = await f.stat()
    if (!s.isFile() || s.nlink !== 1 || s.mode & 0o022 || s.size > limit) fail()
    const b = Buffer.alloc(limit + 1)
    let n = 0
    while (n < b.length) {
      const r = await f.read(b, n, b.length - n, null)
      if (!r.bytesRead) break
      n += r.bytesRead
    }
    if (n > limit) fail()
    return b.subarray(0, n)
  } finally {
    await f.close()
  }
}
export function verifyEpochDocument(document: unknown, publicKey: Buffer): EpochSignedDocument {
  if (Buffer.byteLength(stable(document)) > epochGrantBytes) fail()
  keys(document, ['payload', 'signature'])
  validateEpochAuthorization(document.payload)
  if (typeof document.signature !== 'string' || !/^[a-zA-Z0-9+/]{86}==$/.test(document.signature))
    fail()
  const key = createPublicKey(publicKey)
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(
      null,
      Buffer.from(epochTransitionContext + stable(document.payload)),
      key,
      Buffer.from(document.signature, 'base64')
    )
  )
    fail()
  return document as unknown as EpochSignedDocument
}
export function verifyEpochConsumption(e: EpochTransitionEvent, publicKey: Buffer) {
  keys(e, ['kind', 'authorization', 'authorizationHash', 'consumption', 'admittedAt'])
  if (
    e.kind !== epochTransitionKind ||
    !hex.test(e.authorizationHash) ||
    hash(stable(e.authorization)) !== e.authorizationHash
  )
    fail()
  const g = e.authorization.payload,
    proof = e.consumption
  if (Buffer.byteLength(stable(proof)) > epochConsumptionProofBytes)
    throw new Error('EPOCH_CONSUMPTION_PROOF_BUDGET')
  keys(proof, ['document', 'entry', 'checkpointHash', 'documentBytes'])
  keys(proof.document, ['payload', 'signature'])
  const c = proof.document.payload
  if (!c || typeof c !== 'object' || Array.isArray(c)) fail()
  if (
    typeof proof.document.signature !== 'string' ||
    !verify(
      null,
      Buffer.from('bazaar-recovery-publication-v1\n' + stable(c)),
      createPublicKey(publicKey),
      Buffer.from(proof.document.signature, 'base64')
    ) ||
    typeof proof.documentBytes !== 'string' ||
    hash(proof.documentBytes) !== proof.checkpointHash ||
    stable(JSON.parse(proof.documentBytes)) !== stable(proof.document)
  )
    fail()
  const entry = proof.entry
  if (
    c.version !== 1 ||
    c.kind !== 'recovery-publication' ||
    c.environmentId !== g.environmentId ||
    c.configurationVersion !== g.configurationVersion ||
    c.entryHash !== hash(stable(entry)) ||
    !Number.isSafeInteger(c.ordinal) ||
    Number(c.ordinal) < 0 ||
    !(c.parentHash === null || (typeof c.parentHash === 'string' && hex.test(c.parentHash))) ||
    typeof c.encryptedHash !== 'string' ||
    !hex.test(c.encryptedHash) ||
    !Array.isArray(c.ledgers)
  )
    fail()
  const body = entry.records?.RecoveryAuthorizationReceipt
  if (
    !Array.isArray(body) ||
    body.length !== 1 ||
    Object.keys(entry.records).join(',') !== 'RecoveryAuthorizationReceipt'
  )
    fail()
  const receipt = JSON.parse(body[0]) as RecoveryConsumptionSnapshot
  keys(receipt, [
    'version',
    'status',
    'nonce',
    'authorizationHash',
    'recoveryId',
    'checkpointHash',
    'configurationVersion',
    'consumedAt',
    'environmentId'
  ])
  if (
    receipt.version !== 1 ||
    receipt.status !== 'consumed' ||
    receipt.nonce !== g.nonce ||
    receipt.authorizationHash !== e.authorizationHash ||
    receipt.recoveryId !== g.plan.runId ||
    receipt.checkpointHash !== g.checkpointHash ||
    receipt.environmentId !== g.environmentId ||
    receipt.configurationVersion !== g.configurationVersion ||
    stable(consumptionPublication(receipt)) !== stable(entry)
  )
    fail()
  const matches = c.ledgers.filter(
    (x: { namespace?: string; ledgerId?: string; sequence?: number; digest?: string }) =>
      x.namespace === 'recovery-authorizations' && x.ledgerId === g.nonce
  )
  if (matches.length !== 1 || matches[0].sequence !== 0 || matches[0].digest !== entry.digest)
    fail()
  const issued = Date.parse(g.issuedAt),
    expires = Date.parse(g.expiresAt)
  const consumed = Date.parse(receipt.consumedAt),
    admitted = Date.parse(e.admittedAt)
  if (
    !Number.isFinite(consumed) ||
    !Number.isFinite(admitted) ||
    consumed < issued ||
    consumed >= expires ||
    admitted < consumed ||
    admitted >= expires
  )
    fail()
}

async function assertTransitionBudget(
  tx: Transaction,
  payload: unknown,
  outstanding: number,
  proofReservation = 0
) {
  // PostgreSQL's JSON text includes more whitespace than stable() and therefore
  // conservatively bounds the guard's {payload,row,...} representation too.
  const [existing] = await tx.$queryRaw<{ n: bigint; bytes: bigint }[]>`
    SELECT count(*)::bigint AS n,coalesce(sum(octet_length(jsonb_build_object(
      'operationId',"operationId",'phase',"phase",'payload',"payload",'row',to_jsonb(t)::text
    )::text)),0)::bigint AS bytes
    FROM "WalletLedgerEvent" t WHERE "payload"->>'kind'=${epochTransitionKind}`
  const [candidate] = await tx.$queryRaw<{ bytes: bigint }[]>`
    WITH t AS (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS "operationId",
      'committed'::text AS "phase",${JSON.stringify(payload)}::jsonb AS "payload",
      '2000-01-01T00:00:00.999999Z'::timestamptz AS "createdAt")
    SELECT octet_length(jsonb_build_object('operationId',"operationId",'phase',"phase",
      'payload',"payload",'row',to_jsonb(t)::text)::text)::bigint AS bytes FROM t`
  const framing = (existing.n + 1n) * 2n + 256n
  if (
    !Number.isSafeInteger(outstanding) ||
    outstanding < 0 ||
    outstanding >= 32 ||
    existing.n >= 40000n ||
    existing.bytes + candidate.bytes + framing + BigInt(proofReservation) > BigInt(epochChainBytes)
  )
    throw new Error('EPOCH_TRANSITION_BUDGET')
}

export async function assertEpochTransitionAdmission(
  tx: Transaction,
  authorization: EpochSignedDocument,
  authorizationHash: string,
  admittedAt: string,
  outstanding: number
) {
  // Before burning a nonce, reserve the bounded proof in both JSON copies and
  // their escaping/whitespace. Its exact size is checked again before mutation.
  await assertTransitionBudget(
    tx,
    {
      kind: epochTransitionKind,
      authorization,
      authorizationHash,
      admittedAt,
      consumption: null
    },
    outstanding,
    6 * epochConsumptionProofBytes
  )
}

export async function assertEpochTransitionEventFits(
  tx: Transaction,
  event: EpochTransitionEvent,
  outstanding: number
) {
  await assertTransitionBudget(tx, event, outstanding)
}
export async function verifyEpochCheckpointHistory(
  tx: Transaction,
  history: CheckpointHistory,
  o: { environmentId: string; ledgerId: string; publicKeyFile: string },
  checkpointHash: string,
  head: WitnessHead
) {
  await verifyImmutableCheckpointHistory(tx, history, 'wallet', o.ledgerId)
  const [budget] = await tx.$queryRaw<{ n: bigint; bytes: bigint }[]>`
    SELECT count(*)::bigint AS n,coalesce(sum(octet_length("payload"::text)),0)::bigint AS bytes
    FROM "WalletLedgerEvent" WHERE "payload"->>'kind'=${epochTransitionKind}`
  if (budget.n > 40000n || budget.bytes > BigInt(epochChainBytes))
    throw new Error('EPOCH_TRANSITION_BUDGET')
  const rows = await tx.$queryRaw<
    { operationId: string; phase: string; payload: EpochTransitionEvent; row: string }[]
  >`
    SELECT "operationId","phase","payload",to_jsonb(t)::text AS row FROM "WalletLedgerEvent" t
    WHERE "payload"->>'kind'=${epochTransitionKind} ORDER BY "operationId" LIMIT 40001`
  if (rows.length > 40000 || Buffer.byteLength(stable(rows)) > epochChainBytes) fail()
  const publicKey = await epochPublicBytes(o.publicKeyFile, 16384)
  const nonces = new Set<string>(),
    runs = new Set<string>()
  const tail: EpochTransitionEvent[] = []
  for (const row of rows) {
    const e = row.payload
    const g = verifyEpochDocument(e.authorization, publicKey).payload
    verifyEpochConsumption(e, publicKey)
    if (
      row.phase !== 'committed' ||
      row.operationId !== g.nonce ||
      g.ledgerId !== o.ledgerId ||
      g.environmentId !== o.environmentId ||
      nonces.has(g.nonce) ||
      runs.has(g.plan.runId)
    )
      fail()
    nonces.add(g.nonce)
    runs.add(g.plan.runId)
    await verifyImmutableCheckpointHistory(tx, g.beforeHistory, 'wallet', o.ledgerId)
    if (!history.rows.WalletLedgerEvent.includes(hash('WalletLedgerEvent\n' + row.row))) {
      if (g.checkpointHash !== checkpointHash) fail()
      tail.push(e)
    }
  }
  tail.sort(
    (a, b) =>
      a.authorization.payload.acceptedHead.sequence - b.authorization.payload.acceptedHead.sequence
  )
  if (tail.length > 32) throw new Error('EPOCH_TRANSITION_BUDGET')
  let digest = history.metadataDigest
  let prior = -1
  for (const e of tail) {
    const g = e.authorization.payload
    if (
      g.beforeMetadataDigest !== digest ||
      g.acceptedHead.sequence <= prior ||
      g.acceptedHead.sequence >= head.sequence
    )
      fail()
    digest = g.afterMetadataDigest
    prior = g.acceptedHead.sequence
  }
  if ((await readCheckpointMetadata(tx, 'wallet')).digest !== digest)
    throw new Error('CHECKPOINT_HISTORY_MISMATCH')
  return { outstanding: tail.length }
}
