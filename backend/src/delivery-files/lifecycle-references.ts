import type { PrismaClient } from '../generated/prisma/client.js'
import { transact, type Transaction } from '../database/transaction.js'
import { DomainError } from '../common/domain-error.js'
import { chainScope, lockChain } from '../web3/escrow-projector.js'
import type { Web3Config } from '../web3/web3-types.js'
import { digest } from './authorization.js'
import type { PrivateLifecycleLedger } from './deletion-ledger.js'

type Reference = { kind: string; key: string; payload: Record<string, unknown> }
const kinds = new Set(['evidence', 'delivery', 'publication', 'review'])

// Chain -> private files -> account/order. All reference producers, readers,
// drains and retention share this transaction lock, including after a crash.
export async function lockPrivateFiles(tx: Transaction) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('private-files:' || current_schema(),0))`
}

export async function collectReferences(tx: Transaction, orderId?: string): Promise<Reference[]> {
  const where = orderId ? { orderId } : {}
  const result: Reference[] = []
  for (const e of await tx.evidenceRecord.findMany({ where }))
    result.push({
      kind: 'evidence',
      key: e.id,
      payload: {
        id: e.id,
        orderId: e.orderId,
        versionId: e.versionId,
        deliveryReferenceId: e.deliveryReferenceId,
        bodyHash: digest({
          text: e.text,
          versionId: e.versionId,
          deliveryReferenceId: e.deliveryReferenceId,
          parentId: e.parentId
        })
      }
    })
  for (const m of await tx.deliveryMapping.findMany({ where })) {
    const signature = await tx.deliverySignature.findUnique({ where: { mappingId: m.id } })
    if (!signature) continue // A reserved mapping is not a delivery authorization.
    if (!(m.permit as { schemaVersion?: number }).schemaVersion)
      throw new DomainError('FILE_UNAVAILABLE')
    result.push({
      kind: 'delivery',
      key: m.id,
      payload: {
        mappingId: m.id,
        orderId: m.orderId,
        versionId: m.versionId,
        permitHash: digest(m.permit),
        signatureHash: digest(signature.signature)
      }
    })
  }
  for (const p of await tx.supplementPublication.findMany({ where })) {
    const m = await tx.deliveryMapping.findUnique({ where: { id: p.mappingId } })
    const c = await tx.supplementChallenge.findUnique({ where: { id: p.authorizationId } })
    if (
      !m ||
      !c ||
      c.mappingId !== m.id ||
      c.orderId !== p.orderId ||
      m.orderId !== p.orderId ||
      c.actorId !== p.actorId ||
      digest((p.evidence as { message?: unknown }).message) !== digest(c.message)
    )
      throw new DomainError('FILE_UNAVAILABLE')
    result.push({
      kind: 'publication',
      key: p.authorizationId,
      payload: {
        orderId: p.orderId,
        versionId: m.versionId,
        mappingId: m.id,
        signatureHash: digest(p.signature)
      }
    })
  }
  for (const r of await tx.reviewEvent.findMany({
    where,
    orderBy: [{ orderId: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }]
  }))
    result.push({
      kind: 'review',
      key: r.id,
      payload: { ...r, createdAt: r.createdAt.toISOString() }
    })
  return result
}

async function inspect(tx: Transaction, ledger: PrivateLifecycleLedger, orderId?: string) {
  const expected = await collectReferences(tx, orderId)
  const actual = (await ledger.records()).filter(
    (r) => kinds.has(r.kind) && (!orderId || r.payload.orderId === orderId)
  )
  const key = (r: { kind: string; key: string }) => r.kind + ':' + r.key
  const byKey = new Map(expected.map((r) => [key(r), r]))
  const stored = new Map(actual.map((r) => [key(r), r]))
  const conflicts: string[] = []
  for (const r of actual) {
    const row = byKey.get(key(r))
    if (!row || digest(row.payload) !== digest(r.payload))
      conflicts.push('independent reference conflict:' + key(r))
  }
  // Existing review history must be a prefix. Appending an older event behind
  // a newer close would corrupt the retention service's latest-event basis.
  for (const id of new Set(
    expected.filter((r) => r.kind === 'review').map((r) => r.payload.orderId)
  )) {
    const rows = expected.filter((r) => r.kind === 'review' && r.payload.orderId === id)
    const history = actual.filter((r) => r.kind === 'review' && r.payload.orderId === id)
    if (history.some((r, i) => r.key !== rows[i]?.key))
      conflicts.push('review history is not a prefix:' + id)
  }
  return { expected, stored, conflicts, key }
}

export async function referenceIssues(
  tx: Transaction,
  ledger: PrivateLifecycleLedger,
  orderId?: string
) {
  const s = await inspect(tx, ledger, orderId)
  return [
    ...s.conflicts,
    ...s.expected
      .filter((r) => !s.stored.has(s.key(r)))
      .map((r) => 'pending private reference:' + s.key(r))
  ]
}
export async function assertReferencesComplete(
  tx: Transaction,
  ledger?: PrivateLifecycleLedger,
  orderId?: string
) {
  if (!ledger) return // Non-lifecycle deployments retain their existing behavior.
  try {
    if ((await referenceIssues(tx, ledger, orderId)).length)
      throw new DomainError('FILE_UNAVAILABLE')
  } catch {
    throw new DomainError('FILE_UNAVAILABLE')
  }
}
export async function assertReferenceWritable(
  tx: Transaction,
  ledger: PrivateLifecycleLedger | undefined,
  orderId: string
) {
  const gate = await tx.privateRecoveryState.findUnique({ where: { singleton: true } })
  if (gate && gate.status !== 'active') throw new DomainError('FILE_UNAVAILABLE')
  if (!ledger) return
  const rows = await ledger.records()
  if (
    rows.some(
      (r) =>
        r.kind === 'claim' &&
        r.payload.orderId === orderId &&
        !rows.some((d) => d.kind === 'deleted' && d.key === r.key)
    )
  )
    throw new DomainError('STATE_CONFLICT')
}

// Only the root client is accepted: this transaction reads facts committed by
// an earlier transaction, never the uncommitted producer's callback.
export async function reconcileOrderReferences(
  client: PrismaClient,
  config: Web3Config,
  ledger: PrivateLifecycleLedger | undefined,
  orderId: string
) {
  if (!ledger) return
  try {
    await transact(client, async (tx) => {
      await lockChain(tx, chainScope(config))
      await lockPrivateFiles(tx)
      const s = await inspect(tx, ledger, orderId)
      if (s.conflicts.length) throw new DomainError('FILE_UNAVAILABLE')
      for (const r of s.expected)
        if (!s.stored.has(s.key(r))) await ledger.append(r.kind, r.key, r.payload)
    })
  } catch {
    throw new DomainError('FILE_UNAVAILABLE')
  }
}

export async function reconcilePrivateReferences(
  client: PrismaClient,
  config: Web3Config,
  ledger: PrivateLifecycleLedger,
  pageSize = 64
) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 256)
    throw new Error('Invalid page size')
  let after: string | undefined
  const conflicts: string[] = []
  let orders = 0
  for (;;) {
    const page = await client.order.findMany({
      where: { settlementMode: 'testnet_escrow', ...(after ? { id: { gt: after } } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: pageSize
    })
    if (!page.length) break
    for (const order of page) {
      try {
        await reconcileOrderReferences(client, config, ledger, order.id)
      } catch {
        conflicts.push(order.id)
      }
      orders++
    }
    after = page.at(-1)!.id
  }
  return { orders, conflicts }
}
