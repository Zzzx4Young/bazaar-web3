import { cartMinItems, cartMaxItems } from './cart-policy.js'
import { type PrismaClient, type Order } from '../generated/prisma/client.js'
import { DomainError } from '../common/domain-error.js'
import { transact, type TransactionOptions, type Transaction } from '../database/transaction.js'
import { idempotent } from './order-idempotency.js'
import { lockListing } from '../listings/listing-lock.js'
import { canPurchaseCommitment } from '../listings/product-commitment.js'
import { requireActiveAccount } from '../accounts/require-active-account.js'
import { idInput } from '../common/input.js'
import type { SellerPayoutService } from '../web3/seller-payout.service.js'

export const pendingPaymentAgeMs = 30 * 60 * 1000
export const orderExpiryIntervalMs = 60 * 1000
export const orderExpiryBatchSize = 100
export const maxOrderExpiryBatchSize = 1000

export type OrderExpiryCursor = string

export interface CreateOrderInput {
  listingId: string
  version: number
  settlementMode?: 'simulated' | 'testnet_escrow'
  shipping?: { recipient: string; contact: string; address: string }
}
export type OrderAction =
  | 'cancel'
  | 'pay'
  | 'deliver'
  | 'issue'
  | 'request_refund'
  | 'counteroffer'
  | 'accept'
  | 'refund'
  | 'restore'
export interface ActionInput {
  carrier?: string
  accessCode?: string
  reference?: string
  description?: string
  returnOutcome?: string
  inHandAndResellable?: boolean
}

// User actions receive actorId from the authenticated HTTP boundary.
// Expiry uses a separate system path so its event has no user actor.
export class OrderCommands {
  constructor(private readonly client: PrismaClient, private readonly testnet?: SellerPayoutService | null,
    private readonly reservePayment?: (tx: Transaction, order: Order) => Promise<void>) {}

  private async createOne(
    tx: Transaction,
    actorId: string,
    key: string,
    input: CreateOrderInput,
    options: TransactionOptions,
    attempt: number,
    checkoutId?: string
  ) {
    const testnet = input.settlementMode === 'testnet_escrow'
    if (testnet) {
      if (!this.testnet || checkoutId) throw new DomainError('WALLET_UNAVAILABLE')
    }
    const listing = await lockListing(tx, input.listingId)
    if (listing.type === 'digital' && input.shipping) throw new DomainError('INVALID_INPUT')
    await options.checkpoint?.('locked', tx, attempt)
    if (listing.sellerId === actorId) throw new DomainError('FORBIDDEN')
    if (listing.publicationStatus !== 'published' || listing.version !== input.version ||
      !canPurchaseCommitment(listing))
      throw new DomainError('LISTING_CONFLICT')
    const testnetTerms = testnet ? await this.testnet!.assertNewOrderEligibility(tx, listing) : null
    if (testnet) await options.checkpoint?.('eligibility', tx, attempt)
    const inventory = listing.type === 'physical'
      ? await tx.physicalInventory.findUnique({ where: { listingId: listing.id } })
      : await tx.digitalInventory.findUnique({ where: { listingId: listing.id } })
    if (testnet && !inventory) throw new DomainError('UNAVAILABLE')
    if (listing.type === 'physical' && (!inventory || inventory.availability !== 'available'))
      throw new DomainError('UNAVAILABLE')
    if (listing.type === 'digital' && inventory && inventory.availability !== 'available')
      throw new DomainError('UNAVAILABLE')
    if (listing.type === 'physical' && !input.shipping)
      throw new DomainError('SHIPPING_REQUIRED')
    const order = await tx.order.create({
      data: {
        listingId: listing.id,
        buyerId: actorId,
        sellerId: listing.sellerId,
        settlementMode: testnet ? 'testnet_escrow' : 'simulated',
        ...(checkoutId ? { checkoutId } : {})
      }
    })
    if (listing.type === 'physical') {
      await tx.physicalInventory.update({
        where: { listingId: listing.id },
        data: { availability: 'reserved', activeOrderId: order.id, version: { increment: 1 } }
      })
      await tx.inventoryReservation.create({ data: { listingId: listing.id, orderId: order.id } })
    } else if (inventory) {
      await tx.digitalInventory.update({
        where: { listingId: listing.id },
        data: { availability: 'reserved', activeOrderId: order.id, version: { increment: 1 } }
      })
    }
    await options.checkpoint?.('inventory', tx, attempt)
    await tx.orderSnapshot.create({
      data: {
        orderId: order.id,
        listingVersion: listing.version,
        title: listing.title,
        description: listing.description,
        type: listing.type,
        category: listing.category,
        priceAmount: listing.priceAmount,
        currency: listing.currency,
        licenseDescription: listing.licenseDescription,
        contentVersion: listing.contentVersion,
        commitment: listing.commitment ?? undefined,
        commitmentVersion: listing.commitmentVersion
      }
    })
    if (testnetTerms) await tx.testnetOrderSnapshot.create({ data: { orderId: order.id, ...testnetTerms } })
    if (testnet && this.reservePayment) await this.reservePayment(tx, order)
    const currentMedia = await tx.listingMedia.findMany({
      where: { listingId: listing.id },
      orderBy: { position: 'asc' },
      select: { mediaId: true, position: true }
    })
    if (currentMedia.length)
      await tx.orderMediaSnapshot.createMany({
        data: currentMedia.map((media) => ({
          orderId: order.id,
          mediaId: media.mediaId,
          position: media.position
        }))
      })
    if (listing.type === 'physical' && input.shipping)
      await tx.orderShipping.create({
        data: {
          orderId: order.id,
          recipient: input.shipping.recipient,
          contact: input.shipping.contact,
          address: input.shipping.address
        }
      })
    await options.checkpoint?.('snapshot', tx, attempt)
    await this.event(tx, order, actorId, 'create', key, null, order.status)
    await options.checkpoint?.('event', tx, attempt)
    return order.id
  }

  async create(
    actorId: string,
    key: string,
    input: CreateOrderInput,
    options: TransactionOptions = {}
  ) {
    return transact(
      this.client,
      async (tx, attempt) => {
        await requireActiveAccount(tx, actorId)
        // IdempotencyRecord's FK also locks Account: take chain/account locks
        // before that INSERT, not only before the explicit Listing row lock.
        if (input.settlementMode === 'testnet_escrow' && this.testnet)
          await this.testnet.lockOrderAccounts(tx, actorId, input.listingId)
        return idempotent(
          tx,
          actorId,
          'create',
          key,
          {
            listingId: input.listingId,
            ...(input.settlementMode === 'testnet_escrow' ? { settlementMode: 'testnet_escrow' } : {}),
            version: input.version,
            shipping: input.shipping
              ? [input.shipping.recipient, input.shipping.contact, input.shipping.address]
              : null
          },
          () => this.createOne(tx, actorId, key, input, options, attempt)
        )
      },
      options
    )
  }

  async createCheckout(
    actorId: string,
    key: string,
    items: CreateOrderInput[],
    options: TransactionOptions = {}
  ) {
    if (items.length < cartMinItems || items.length > cartMaxItems ||
      items.some(item => item.settlementMode === 'testnet_escrow') ||
      new Set(items.map((item) => item.listingId)).size !== items.length)
      throw new DomainError('INVALID_INPUT')
    return transact(this.client, async (tx, attempt) => {
      await requireActiveAccount(tx, actorId)
      const firstOrderId = await idempotent(
        tx,
        actorId,
        'checkout',
        key,
        { items: items.map((item) => ({
          listingId: item.listingId,
          version: item.version,
          shipping: item.shipping
            ? [item.shipping.recipient, item.shipping.contact, item.shipping.address]
            : null
        })) },
        async () => {
          const checkout = await tx.checkout.create({ data: { buyerId: actorId } })
          const sorted = [...items].sort((left, right) =>
            left.listingId.localeCompare(right.listingId))
          let firstId = ''
          for (const item of sorted) {
            const id = await this.createOne(tx, actorId, key, item, options, attempt, checkout.id)
            if (!firstId) firstId = id
          }
          return firstId
        }
      )
      const firstOrder = await tx.order.findUniqueOrThrow({ where: { id: firstOrderId } })
      if (!firstOrder.checkoutId) throw new Error('Checkout idempotency target is ungrouped')
      const orders = await tx.order.findMany({
        where: { checkoutId: firstOrder.checkoutId },
        select: { id: true, listingId: true }
      })
      const idsByListing = new Map(orders.map((order) => [order.listingId, order.id]))
      return {
        checkoutId: firstOrder.checkoutId,
        orderIds: items.map((item) => idsByListing.get(item.listingId)!)
      }
    }, options)
  }

  private async event(
    tx: Transaction,
    order: Order,
    actorId: string,
    operation: string,
    key: string,
    fromState: string | null,
    toState: string,
    note?: string
  ) {
    await tx.orderEvent.create({
      data: { orderId: order.id, actorId, operation, requestId: key, fromState, toState, note }
    })
  }

  async act(
    actorId: string,
    key: string,
    orderId: string,
    action: OrderAction,
    input: ActionInput = {},
    options: TransactionOptions = {}
  ) {
    if (
      ![
        'cancel',
        'pay',
        'deliver',
        'issue',
        'request_refund',
        'counteroffer',
        'accept',
        'refund',
        'restore'
      ].includes(action)
    )
      throw new DomainError('INVALID_INPUT')
    return transact(
      this.client,
      async (tx, attempt) => {
        await requireActiveAccount(tx, actorId)
        return idempotent(
          tx,
          actorId,
          action,
          key,
          {
            orderId,
            reference: input.reference ?? null,
            ...(input.carrier !== undefined ? { carrier: input.carrier } : {}),
            ...(input.accessCode !== undefined ? { accessCode: input.accessCode } : {}),
            description: input.description ?? null,
            returnOutcome: input.returnOutcome ?? null,
            inHandAndResellable: input.inHandAndResellable ?? false
          },
          async () => {
            const hint = await tx.order.findUnique({ where: { id: orderId } })
            if (!hint) throw new DomainError('NOT_FOUND')
            const listing = await lockListing(tx, hint.listingId)
            await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId}::uuid FOR UPDATE`
            const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } })
            await options.checkpoint?.('locked', tx, attempt)
            const sellerAction = ['deliver', 'counteroffer', 'refund', 'restore'].includes(action)
            if (actorId !== (sellerAction ? order.sellerId : order.buyerId))
              throw new DomainError('FORBIDDEN')
            if (order.settlementMode !== 'simulated') throw new DomainError('STATE_CONFLICT')
            const physical = listing.type === 'physical'
            const inventory = physical
              ? await tx.physicalInventory.findUnique({ where: { listingId: listing.id } })
              : await tx.digitalInventory.findUnique({ where: { listingId: listing.id } })
            if (
              (physical || (inventory && action !== 'restore')) &&
              (inventory?.activeOrderId !== orderId ||
                inventory.availability !== (action === 'restore' ? 'refund_hold' : 'reserved'))
            )
              throw new DomainError('INVENTORY_CONFLICT')
            if (order.transactionPausedAt)
              throw new DomainError('STATE_CONFLICT')
            const snapshot = await tx.orderSnapshot.findUniqueOrThrow({ where: { orderId } })
            let next = order.status
            const requireStatus = (...states: string[]) => {
              if (!states.includes(order.status)) throw new DomainError('STATE_CONFLICT')
            }
            const closeInventory = async (state: string, availability: string) => {
              if (physical) {
                await tx.inventoryReservation.update({
                  where: { orderId },
                  data: { state, closedAt: new Date() }
                })
                await tx.physicalInventory.update({
                  where: { listingId: listing.id },
                  data: {
                    availability,
                    activeOrderId: availability === 'available' ? null : orderId,
                    version: { increment: 1 }
                  }
                })
              } else if (inventory) {
                await tx.digitalInventory.update({
                  where: { listingId: listing.id },
                  data: {
                    availability,
                    activeOrderId: availability === 'available' ? null : orderId,
                    version: { increment: 1 }
                  }
                })
              }
            }
            const settle = async (operation: string) => {
              if (snapshot.priceAmount.isZero()) return
              await tx.settlementRecord.create({
                data: {
                  orderId,
                  operation,
                  amount: snapshot.priceAmount,
                  currency: snapshot.currency
                }
              })
              await options.checkpoint?.('settlement', tx, attempt)
            }
            switch (action) {
              case 'cancel':
                requireStatus('pending_payment')
                next = 'cancelled'
                await closeInventory('cancelled', 'available')
                break
              case 'pay':
                requireStatus('pending_payment')
                if (Date.now() - order.createdAt.getTime() >= pendingPaymentAgeMs)
                  throw new DomainError('STATE_CONFLICT')
                next = 'pending_delivery'
                await settle('payment')
                break
              case 'deliver': {
                requireStatus('pending_delivery', 'pending_acceptance', 'issue')
                if (!input.reference) throw new DomainError('DELIVERY_REQUIRED')
                const sequence = (await tx.deliveryRecord.count({ where: { orderId } })) + 1
                await tx.deliveryRecord.create({
                  data: {
                    orderId,
                    sellerId: actorId,
                    sequence,
                    kind: snapshot.type,
                    reference: input.reference,
                    carrier: input.carrier,
                    accessCode: input.accessCode
                  }
                })
                next = order.status === 'issue' ? 'issue' : 'pending_acceptance'
                break
              }
              case 'issue':
                requireStatus('pending_delivery', 'pending_acceptance')
                next = 'issue'
                if (!input.description) throw new DomainError('DESCRIPTION_REQUIRED')
                await tx.issueRecord.create({
                  data: {
                    orderId,
                    buyerId: actorId,
                    sourceStatus: order.status,
                    description: input.description
                  }
                })
                break
              case 'request_refund': {
                requireStatus('issue')
                const issue = await tx.issueRecord.findFirstOrThrow({
                  where: { orderId, status: 'open' }
                })
                await tx.refundRequest.create({
                  data: { orderId, issueId: issue.id, requestedBy: actorId }
                })
                break
              }
              case 'counteroffer': {
                requireStatus('issue')
                if (!input.description) throw new DomainError('DESCRIPTION_REQUIRED')
                if (!(await tx.refundRequest.findFirst({ where: { orderId, status: 'pending' } })) ||
                  (await tx.orderEvent.findFirst({ where: { orderId, operation: 'counteroffer' } })))
                  throw new DomainError('STATE_CONFLICT')
                break
              }
              case 'accept':
                requireStatus('pending_acceptance', 'issue')
                if ((await tx.deliveryRecord.count({ where: { orderId } })) === 0)
                  throw new DomainError('DELIVERY_REQUIRED')
                next = 'completed'
                await settle('release')
                await closeInventory('completed', 'sold')
                await tx.issueRecord.updateMany({
                  where: { orderId, status: 'open' },
                  data: { status: 'resolved', resolvedAt: new Date() }
                })
                await tx.refundRequest.updateMany({
                  where: { orderId, status: 'pending' },
                  data: { status: 'closed' }
                })
                break
              case 'refund': {
                requireStatus('issue')
                const request = await tx.refundRequest.findFirst({
                  where: { orderId, status: 'pending' }
                })
                const payment = await tx.settlementRecord.findUnique({
                  where: { orderId_operation: { orderId, operation: 'payment' } }
                })
                if (!request || (!payment && !snapshot.priceAmount.isZero()))
                  throw new DomainError('REFUND_REQUIRED')
                if (
                  physical &&
                  !['not_sent', 'returned', 'not_required'].includes(input.returnOutcome ?? '')
                )
                  throw new DomainError('RETURN_REQUIRED')
                await settle('refund')
                next = 'refunded'
                await tx.refundRequest.update({
                  where: { id: request.id },
                  data: {
                    status: 'approved',
                    approvedBy: actorId,
                    approvedAt: new Date(),
                    returnOutcome: physical ? input.returnOutcome : 'digital'
                  }
                })
                await tx.issueRecord.update({
                  where: { id: request.issueId },
                  data: { status: 'resolved', resolvedAt: new Date() }
                })
                await closeInventory('refunded', 'refund_hold')
                break
              }
              case 'restore':
                requireStatus('refunded')
                if (
                  !physical ||
                  !input.inHandAndResellable ||
                  (!snapshot.priceAmount.isZero() &&
                    !(await tx.settlementRecord.findUnique({
                      where: { orderId_operation: { orderId, operation: 'refund' } }
                    })))
                )
                  throw new DomainError('RESTORE_CONFLICT')
                await tx.physicalInventory.update({
                  where: { listingId: listing.id },
                  data: {
                    availability: 'available',
                    activeOrderId: null,
                    version: { increment: 1 }
                  }
                })
                break
            }
            if (action !== 'restore')
              await tx.order.update({
                where: { id: orderId },
                data: {
                  status: next,
                  version: { increment: 1 },
                  completedAt: next === 'completed' && !order.completedAt ? new Date() : undefined
                }
              })
            await this.event(tx, order, actorId, action, key, order.status, next,
              action === 'counteroffer' ? input.description : undefined)
            await options.checkpoint?.('event', tx, attempt)
            return orderId
          }
        )
      },
      options
    )
  }

  async resolveDispute(
    actorId: string,
    key: string,
    orderId: string,
    input: { outcome: 'refund' | 'release'; returnOutcome?: string },
    options: TransactionOptions = {}
  ) {
    if (!['refund', 'release'].includes(input.outcome)) throw new DomainError('INVALID_INPUT')
    return transact(this.client, async (tx, attempt) => {
      await requireActiveAccount(tx, actorId, 'admin')
      return idempotent(tx, actorId, 'resolve_dispute', key, { orderId, ...input }, async () => {
        const hint = await tx.order.findUnique({ where: { id: orderId } })
        if (!hint) throw new DomainError('NOT_FOUND')
        const listing = await lockListing(tx, hint.listingId)
        await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId}::uuid FOR UPDATE`
        const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } })
        if (order.settlementMode !== 'simulated') throw new DomainError('STATE_CONFLICT')
        await options.checkpoint?.('locked', tx, attempt)
        if (order.transactionPausedAt || order.status !== 'issue')
          throw new DomainError('STATE_CONFLICT')
        const request = await tx.refundRequest.findFirst({ where: { orderId, status: 'pending' } })
        if (!request) throw new DomainError('REFUND_REQUIRED')
        const snapshot = await tx.orderSnapshot.findUniqueOrThrow({ where: { orderId } })
        if (!snapshot.priceAmount.isZero() &&
          !(await tx.settlementRecord.findUnique({
            where: { orderId_operation: { orderId, operation: 'payment' } }
          }))) throw new DomainError('REFUND_REQUIRED')
        const physical = listing.type === 'physical'
        const inventory = physical
          ? await tx.physicalInventory.findUnique({ where: { listingId: listing.id } })
          : await tx.digitalInventory.findUnique({ where: { listingId: listing.id } })
        if ((physical || inventory) &&
          (inventory?.activeOrderId !== orderId || inventory.availability !== 'reserved'))
          throw new DomainError('INVENTORY_CONFLICT')
        if (input.outcome === 'refund' && physical &&
          !['not_sent', 'returned', 'not_required'].includes(input.returnOutcome ?? ''))
          throw new DomainError('RETURN_REQUIRED')
        if (input.outcome === 'release' &&
          (await tx.deliveryRecord.count({ where: { orderId } })) === 0)
          throw new DomainError('DELIVERY_REQUIRED')
        if (!snapshot.priceAmount.isZero()) {
          await tx.settlementRecord.create({
            data: {
              orderId,
              operation: input.outcome,
              amount: snapshot.priceAmount,
              currency: snapshot.currency
            }
          })
          await options.checkpoint?.('settlement', tx, attempt)
        }
        const next = input.outcome === 'refund' ? 'refunded' : 'completed'
        await tx.refundRequest.update({
          where: { id: request.id },
          data: input.outcome === 'refund'
            ? {
                status: 'approved',
                resolvedBy: actorId,
                approvedAt: new Date(),
                returnOutcome: physical ? input.returnOutcome : 'digital'
              }
            : { status: 'closed' }
        })
        await tx.issueRecord.update({
          where: { id: request.issueId },
          data: { status: 'resolved', resolvedAt: new Date() }
        })
        if (physical) {
          await tx.inventoryReservation.update({
            where: { orderId },
            data: { state: next, closedAt: new Date() }
          })
          await tx.physicalInventory.update({
            where: { listingId: listing.id },
            data: {
              availability: input.outcome === 'refund' ? 'refund_hold' : 'sold',
              version: { increment: 1 }
            }
          })
        } else if (inventory) {
          await tx.digitalInventory.update({
            where: { listingId: listing.id },
            data: {
              availability: input.outcome === 'refund' ? 'refund_hold' : 'sold',
              version: { increment: 1 }
            }
          })
        }
        await tx.order.update({
          where: { id: orderId },
          data: {
            status: next,
            version: { increment: 1 },
            completedAt: next === 'completed' && !order.completedAt ? new Date() : undefined
          }
        })
        await this.event(tx, order, actorId, `resolve_${input.outcome}`, key, 'issue', next)
        await options.checkpoint?.('event', tx, attempt)
        return orderId
      }, true)
    }, options)
  }

  async expirePendingPaymentOrders(
    before: Date,
    options: { limit?: number; after?: OrderExpiryCursor } = {}
  ) {
    const limit = options.limit ?? orderExpiryBatchSize
    const after = options.after
    if (!(before instanceof Date) || !Number.isFinite(before.getTime()) ||
      !Number.isInteger(limit) || limit < 1 || limit > maxOrderExpiryBatchSize)
      throw new DomainError('INVALID_INPUT')
    if (after !== undefined) idInput(after)
    const candidates = await this.client.order.findMany({
      where: { settlementMode: 'simulated', status: 'pending_payment', createdAt: { lt: before } },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      take: limit
    })
    const expired: string[] = []
    const failed: string[] = []
    for (const candidate of candidates) {
      let didExpire: boolean
      try {
        didExpire = await transact(this.client, async (tx) => {
          const hint = await tx.order.findUnique({ where: { id: candidate.id } })
          if (!hint) return false
          const listing = await lockListing(tx, hint.listingId)
          await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${candidate.id}::uuid FOR UPDATE`
          const order = await tx.order.findUniqueOrThrow({ where: { id: candidate.id } })
          if (order.settlementMode !== 'simulated' || order.status !== 'pending_payment' || order.createdAt >= before) return false
          if (listing.type === 'physical') {
            const inventory = await tx.physicalInventory.findUnique({
              where: { listingId: listing.id }
            })
            if (!inventory || inventory.availability !== 'reserved' || inventory.activeOrderId !== order.id)
              throw new DomainError('INVENTORY_CONFLICT')
            const reservation = await tx.inventoryReservation.updateMany({
              where: { orderId: order.id, state: 'active' },
              data: { state: 'expired', closedAt: new Date() }
            })
            if (reservation.count !== 1) throw new DomainError('INVENTORY_CONFLICT')
            await tx.physicalInventory.update({
              where: { listingId: listing.id },
              data: { availability: 'available', activeOrderId: null, version: { increment: 1 } }
            })
          } else {
            const inventory = await tx.digitalInventory.findUnique({ where: { listingId: listing.id } })
            if (inventory) {
              if (inventory.availability !== 'reserved' || inventory.activeOrderId !== order.id)
                throw new DomainError('INVENTORY_CONFLICT')
              await tx.digitalInventory.update({
                where: { listingId: listing.id },
                data: { availability: 'available', activeOrderId: null, version: { increment: 1 } }
              })
            }
          }
          await tx.order.update({
            where: { id: order.id },
            data: { status: 'expired', transactionPausedAt: null, pauseReviewId: null,
              version: { increment: 1 } }
          })
          await tx.orderEvent.create({
            data: {
              orderId: order.id,
              actorId: null,
              operation: 'expire',
              fromState: 'pending_payment',
              toState: 'expired',
              requestId: `system-expire-${order.id}`
            }
          })
          return true
        })
      } catch (error) {
        if (error instanceof DomainError && error.code === 'INVENTORY_CONFLICT') {
          failed.push(candidate.id)
          continue
        }
        throw error
      }
      if (didExpire) expired.push(candidate.id)
    }
    return {
      expired,
      failed,
      scanned: candidates.length,
      nextCursor: candidates.at(-1)?.id ?? null
    }
  }

  async resolveReviewAffectedOrder(
    actorId: string,
    key: string,
    listingId: string,
    orderId: string,
    input: { reason: string; returnOutcome?: string },
    options: TransactionOptions = {}
  ): Promise<{ status: 'cancelled' | 'refunded' }> {
    const openStatuses = ['pending_payment', 'pending_delivery', 'pending_acceptance', 'issue']
    return transact(this.client, async (tx) => {
      await requireActiveAccount(tx, actorId, 'admin')
      const resolvedId = await idempotent(
        tx,
        actorId,
        'review_resolve_order',
        key,
        { listingId, orderId, reason: input.reason, returnOutcome: input.returnOutcome ?? null },
        async () => {
          const listing = await lockListing(tx, listingId)
          if (listing.reviewStatus !== 'rejected') throw new DomainError('STATE_CONFLICT')
          await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId}::uuid FOR UPDATE`
          const order = await tx.order.findUnique({ where: { id: orderId }, include: { snapshot: true } })
          if (!order || order.listingId !== listingId) throw new DomainError('NOT_FOUND')
          if (!order.transactionPausedAt || !openStatuses.includes(order.status) || !order.snapshot)
            throw new DomainError('STATE_CONFLICT')
          if (order.settlementMode !== 'simulated') throw new DomainError('STATE_CONFLICT')
          const refund = order.status !== 'pending_payment'
          const next = refund ? 'refunded' : 'cancelled'
          if (refund) {
            if (!order.snapshot.priceAmount.isZero()) {
              const payment = await tx.settlementRecord.findUnique({
                where: { orderId_operation: { orderId, operation: 'payment' } }
              })
              if (!payment) throw new DomainError('REFUND_REQUIRED')
            }
            if (
              listing.type === 'physical' &&
              !['not_sent', 'returned', 'not_required'].includes(String(input.returnOutcome))
            )
              throw new DomainError('RETURN_REQUIRED')
            if (!order.snapshot.priceAmount.isZero()) {
              await tx.settlementRecord.create({
                data: {
                  orderId,
                  operation: 'refund',
                  amount: order.snapshot.priceAmount,
                  currency: order.snapshot.currency
                }
              })
            }
            await tx.refundRequest.updateMany({
              where: { orderId, status: 'pending' },
              data: { status: 'closed' }
            })
            await tx.issueRecord.updateMany({
              where: { orderId, status: 'open' },
              data: { status: 'resolved', resolvedAt: new Date() }
            })
          }
          if (listing.type === 'physical') {
            await tx.inventoryReservation.update({
              where: { orderId },
              data: { state: next, closedAt: new Date() }
            })
            await tx.physicalInventory.update({
              where: { listingId },
              data: {
                availability: refund ? 'refund_hold' : 'available',
                activeOrderId: refund ? orderId : null,
                version: { increment: 1 }
              }
            })
          } else {
            const inventory = await tx.digitalInventory.findUnique({ where: { listingId } })
            if (inventory) {
              await tx.digitalInventory.update({
                where: { listingId },
                data: {
                  availability: refund ? 'refund_hold' : 'available',
                  activeOrderId: refund ? orderId : null,
                  version: { increment: 1 }
                }
              })
            }
          }
          await tx.order.update({
            where: { id: orderId },
            data: {
              status: next,
              transactionPausedAt: null,
              pauseReviewId: null,
              version: { increment: 1 }
            }
          })
          await tx.orderEvent.create({
            data: {
              orderId,
              actorId,
              operation: `review_${next}`,
              fromState: order.status,
              toState: next,
              requestId: key,
              note:
                refund && listing.type === 'physical'
                  ? `${input.reason} (return: ${String(input.returnOutcome)})`
                  : input.reason
            }
          })
          return orderId
        },
        true
      )
      const finalOrder = await tx.order.findUniqueOrThrow({
        where: { id: resolvedId },
        select: { status: true }
      })
      return { status: finalOrder.status as 'cancelled' | 'refunded' }
    }, options)
  }
}
