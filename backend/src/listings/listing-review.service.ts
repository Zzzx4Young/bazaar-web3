import { randomUUID } from 'node:crypto'
import { type PrismaClient } from '../generated/prisma/client.js'
import { DomainError } from '../common/domain-error.js'
import { idInput, objectInput, textInput } from '../common/input.js'
import { transact } from '../database/transaction.js'
import { versionTestnetPrice } from '../web3/testnet-price.js'
import { OrderCommands } from '../orders/order-commands.js'
import { lockListing } from './listing-lock.js'
import { commitmentVersion, publicSourceUrl } from './product-commitment.js'

const openStatuses = ['pending_payment', 'pending_delivery', 'pending_acceptance', 'issue']
const reviewHistoryLimit = 200

export interface ReviewActor {
  id: string
  role: string
}

export class ListingReviewService {
  constructor(
    private readonly client: PrismaClient,
    private readonly orders: OrderCommands
  ) {}

  async queue(actor: ReviewActor) {
    if (actor.role !== 'admin') throw new DomainError('FORBIDDEN')
    const rows = await this.client.listing.findMany({
      where: { OR: [{ reviewPending: true }, { reviewStatus: { in: ['paused', 'rejected'] } }] },
      include: {
        reviewRows: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        orderListingRows: {
          where: { transactionPausedAt: { not: null } },
          select: { id: true, status: true }
        }
      },
      orderBy: [{ reviewUpdatedAt: 'desc' }, { id: 'desc' }],
      take: 100
    })
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      type: row.type,
      reviewStatus: row.reviewStatus,
      reviewPending: row.reviewPending,
      reviewKind: row.reviewKind,
      reviewReason: row.reviewReason,
      replacementOfListingId: row.replacementOfListingId,
      sellerId: row.sellerId,
      events: row.reviewRows,
      orders: row.orderListingRows
    }))
  }

  async report(actor: ReviewActor, rawId: string, body: unknown) {
    if (actor.role === 'observer') throw new DomainError('FORBIDDEN')
    const id = idInput(rawId)
    const input = objectInput(body, ['kind', 'reason'], ['kind', 'reason'])
    if (input.kind !== 'source' && input.kind !== 'listing_rule')
      throw new DomainError('INVALID_INPUT')
    const reason = textInput(input.reason, 2000)
    return transact(this.client, async (tx) => {
      const listing = await lockListing(tx, id)
      if (listing.publicationStatus !== 'published') throw new DomainError('NOT_FOUND')
      if (listing.sellerId === actor.id) throw new DomainError('FORBIDDEN')
      if (
        await tx.listingReviewEvent.findFirst({
          where: {
            listingId: id,
            actorId: actor.id,
            action: 'report',
            createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
          }
        })
      )
        throw new DomainError('STATE_CONFLICT')
      const reviewId = randomUUID()
      await tx.listingReviewEvent.create({
        data: {
          id: reviewId,
          listingId: id,
          actorId: actor.id,
          action: 'report',
          kind: input.kind as string,
          reason
        }
      })
      if (listing.reviewStatus === 'clear' && !listing.reviewPending) {
        await tx.listing.update({
          where: { id },
          data: {
            reviewPending: true,
            reviewReason: reason,
            reviewKind: input.kind as string,
            reviewUpdatedAt: new Date()
          }
        })
      }
      return { status: 'received' }
    })
  }

  async pause(actor: ReviewActor, rawId: string, body: unknown) {
    if (actor.role !== 'admin') throw new DomainError('FORBIDDEN')
    const id = idInput(rawId)
    const input = objectInput(body, ['reason', 'kind'], ['reason', 'kind'])
    if (input.kind !== 'source' && input.kind !== 'listing_rule')
      throw new DomainError('INVALID_INPUT')
    const reason = textInput(input.reason, 2000)
    return transact(this.client, async (tx) => {
      const listing = await lockListing(tx, id)
      if (listing.reviewStatus !== 'clear' || !listing.reviewPending)
        throw new DomainError('STATE_CONFLICT')
      const reviewId = randomUUID()
      const now = new Date()
      await tx.listingReviewEvent.create({
        data: {
          id: reviewId,
          listingId: id,
          actorId: actor.id,
          action: 'pause',
          kind: input.kind as string,
          reason
        }
      })
      await versionTestnetPrice(tx, listing, listing.version + 1)
      await tx.listing.update({
        where: { id },
        data: {
          reviewStatus: 'paused',
          reviewPending: false,
          reviewReason: reason,
          reviewKind: input.kind as string,
          reviewUpdatedAt: now,
          version: { increment: 1 }
        }
      })
      const orders = await tx.order.findMany({
        where: {
          listingId: id,
          settlementMode: 'simulated',
          status: { in: openStatuses },
          transactionPausedAt: null
        },
        select: { id: true, status: true }
      })
      if (orders.length > 0) {
        await tx.order.updateMany({
          where: { id: { in: orders.map((order) => order.id) } },
          data: { transactionPausedAt: now, pauseReviewId: reviewId, version: { increment: 1 } }
        })
        await tx.orderEvent.createMany({
          data: orders.map((order) => ({
            orderId: order.id,
            actorId: actor.id,
            operation: 'listing_review_pause',
            fromState: order.status,
            toState: order.status,
            requestId: reviewId,
            note: reason
          }))
        })
      }
      return { status: 'paused' }
    })
  }

  async dismiss(actor: ReviewActor, rawId: string, body: unknown) {
    if (actor.role !== 'admin') throw new DomainError('FORBIDDEN')
    const id = idInput(rawId)
    const input = objectInput(body, ['reason'], ['reason'])
    const reason = textInput(input.reason, 2000)
    return transact(this.client, async (tx) => {
      const listing = await lockListing(tx, id)
      if (listing.reviewStatus !== 'clear' || !listing.reviewPending)
        throw new DomainError('STATE_CONFLICT')
      await tx.listingReviewEvent.create({
        data: {
          listingId: id,
          actorId: actor.id,
          action: 'dismiss_report',
          kind: listing.reviewKind,
          reason
        }
      })
      await tx.listing.update({
        where: { id },
        data: {
          reviewPending: false,
          reviewReason: reason,
          reviewUpdatedAt: new Date()
        }
      })
      return { status: 'clear' }
    })
  }

  async sourceResponse(actor: ReviewActor, rawId: string, body: unknown) {
    if (actor.role !== 'participant') throw new DomainError('FORBIDDEN')
    const id = idInput(rawId)
    const input = objectInput(
      body,
      ['explanation', 'sourceUrl', 'creationProcess'],
      ['explanation']
    )
    const explanation = textInput(input.explanation, 2000)
    const sourceUrl = input.sourceUrl === undefined ? null : publicSourceUrl(input.sourceUrl)
    const creationProcess =
      input.creationProcess === undefined ? null : textInput(input.creationProcess, 2000)
    if (!sourceUrl && !creationProcess) throw new DomainError('INVALID_INPUT')
    return transact(this.client, async (tx) => {
      const listing = await lockListing(tx, id)
      if (listing.sellerId !== actor.id) throw new DomainError('FORBIDDEN')
      if (listing.reviewStatus !== 'paused' || listing.reviewKind !== 'source')
        throw new DomainError('STATE_CONFLICT')
      await tx.listingReviewEvent.create({
        data: {
          listingId: id,
          actorId: actor.id,
          action: 'source_response',
          kind: 'source',
          reason: explanation,
          evidence: JSON.stringify({ sourceUrl, creationProcess })
        }
      })
      return { status: 'submitted' }
    })
  }

  async review(actor: ReviewActor, rawId: string, body: unknown) {
    if (actor.role !== 'admin') throw new DomainError('FORBIDDEN')
    const id = idInput(rawId)
    const input = objectInput(body, ['outcome', 'reason'], ['outcome', 'reason'])
    if (
      typeof input.outcome !== 'string' ||
      !['resume', 'continue_pause', 'rule_violation'].includes(input.outcome)
    )
      throw new DomainError('INVALID_INPUT')
    const reason = textInput(input.reason, 2000)
    return transact(this.client, async (tx) => {
      const hint =
        input.outcome === 'resume'
          ? await tx.listing.findUnique({
              where: { id },
              select: { replacementOfListingId: true }
            })
          : null
      const lockIds =
        hint?.replacementOfListingId && hint.replacementOfListingId !== id
          ? [id, hint.replacementOfListingId].sort()
          : [id]
      const locked = new Map<string, Awaited<ReturnType<typeof lockListing>>>()
      for (const lockId of lockIds) {
        locked.set(lockId, await lockListing(tx, lockId))
      }
      const listing = locked.get(id)!
      if (listing.reviewStatus !== 'paused') throw new DomainError('STATE_CONFLICT')
      if (input.outcome === 'resume' && listing.replacementOfListingId) {
        const old =
          locked.get(listing.replacementOfListingId) ??
          (await lockListing(tx, listing.replacementOfListingId))
        if (
          (old.reviewStatus === 'clear' &&
            old.commitmentVersion === commitmentVersion &&
            old.commitment) ||
          (await tx.order.count({
            where: { listingId: old.id, status: { in: openStatuses } }
          }))
        )
          throw new DomainError('UNAVAILABLE')
        const inventory =
          old.type === 'physical'
            ? await tx.physicalInventory.findUnique({ where: { listingId: old.id } })
            : await tx.digitalInventory.findUnique({ where: { listingId: old.id } })
        if (inventory && (inventory.availability !== 'available' || inventory.activeOrderId))
          throw new DomainError('UNAVAILABLE')
      }
      if (
        input.outcome === 'resume' &&
        (await tx.listing.count({
          where: { replacementOfListingId: id, reviewStatus: { in: ['paused', 'clear'] } }
        }))
      )
        throw new DomainError('UNAVAILABLE')
      if (
        input.outcome === 'resume' &&
        listing.reviewKind === 'source' &&
        !(await tx.listingReviewEvent.findFirst({
          where: {
            listingId: id,
            action: 'source_response',
            createdAt: { gte: listing.reviewUpdatedAt ?? listing.createdAt }
          }
        }))
      )
        throw new DomainError('STATE_CONFLICT')
      const next =
        input.outcome === 'resume'
          ? 'clear'
          : input.outcome === 'rule_violation'
            ? 'rejected'
            : 'paused'
      const reviewId = randomUUID()
      await tx.listingReviewEvent.create({
        data: {
          id: reviewId,
          listingId: id,
          actorId: actor.id,
          action: input.outcome as string,
          kind: listing.reviewKind,
          reason
        }
      })
      await versionTestnetPrice(tx, listing, listing.version + 1)
      await tx.listing.update({
        where: { id },
        data: {
          reviewStatus: next,
          reviewReason: reason,
          reviewUpdatedAt: new Date(),
          version: { increment: 1 }
        }
      })
      if (next === 'clear') {
        const orders = await tx.order.findMany({
          where: {
            listingId: id,
            settlementMode: 'simulated',
            status: { in: openStatuses },
            transactionPausedAt: { not: null }
          },
          select: { id: true, status: true }
        })
        if (orders.length > 0) {
          await tx.order.updateMany({
            where: { id: { in: orders.map((order) => order.id) } },
            data: { transactionPausedAt: null, pauseReviewId: null, version: { increment: 1 } }
          })
          await tx.orderEvent.createMany({
            data: orders.map((order) => ({
              orderId: order.id,
              actorId: actor.id,
              operation: 'listing_review_resume',
              fromState: order.status,
              toState: order.status,
              requestId: reviewId,
              note: reason
            }))
          })
        }
      }
      return { status: next }
    })
  }

  async history(actor: ReviewActor, rawId: string) {
    const id = idInput(rawId)
    const listing = await this.client.listing.findUnique({ where: { id } })
    if (!listing) throw new DomainError('NOT_FOUND')
    if (actor.role !== 'admin' && actor.id !== listing.sellerId) throw new DomainError('FORBIDDEN')
    const events = await this.client.listingReviewEvent.findMany({
      where: { listingId: id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: reviewHistoryLimit
    })
    return actor.role === 'admin'
      ? events
      : events.map((event) => ({
          id: event.id,
          listingId: event.listingId,
          action: event.action,
          kind: event.kind,
          reason: event.reason,
          evidence: event.evidence,
          createdAt: event.createdAt
        }))
  }

  async resolveAffectedOrder(
    actor: ReviewActor,
    key: string,
    rawId: string,
    rawOrderId: string,
    body: unknown
  ) {
    if (actor.role !== 'admin') throw new DomainError('FORBIDDEN')
    const id = idInput(rawId)
    const orderId = idInput(rawOrderId)
    const input = objectInput(body, ['reason', 'returnOutcome'], ['reason'])
    const reason = textInput(input.reason, 2000)
    return this.orders.resolveReviewAffectedOrder(actor.id, key, id, orderId, {
      reason,
      returnOutcome: input.returnOutcome === undefined ? undefined : String(input.returnOutcome)
    })
  }
}
