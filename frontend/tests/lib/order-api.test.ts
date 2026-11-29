import { describe, expect, it } from 'vitest'
import { orderActions, type OrderDetail } from '@/lib/order-api'

const issueOrder = (overrides: Partial<OrderDetail> = {}): OrderDetail => ({
  id: 'order-1',
  listingId: 'listing-1',
  buyerId: 'buyer-1',
  sellerId: 'seller-1',
  checkoutId: null,
  status: 'issue',
  transactionPausedAt: null,
  title: 'Test Item',
  type: 'physical',
  price: { amount: '10', currency: 'USD' },
  version: 1,
  createdAt: '2026-11-29T00:00:00.000Z',
  updatedAt: '2026-11-29T00:00:00.000Z',
  acceptedAt: null,
  review: null,
  shipping: null,
  snapshot: {
    listingVersion: 1,
    title: 'Test Item',
    description: 'Description',
    type: 'physical',
    category: 'electronics',
    price: { amount: '10', currency: 'USD' },
    licenseDescription: null,
    contentVersion: null,
    commitment: null,
    commitmentVersion: 1,
    media: []
  },
  ...overrides
})

describe('orderActions', () => {
  it('hides request-refund for buyer once a pending refund exists', () => {
    expect(orderActions(issueOrder(), 'buyer-1', { hasPendingRefund: false })).toEqual([
      'accept',
      'request-refund'
    ])
    expect(orderActions(issueOrder(), 'buyer-1', { hasPendingRefund: true })).toEqual(['accept'])
  })

  it('filters seller counteroffer and refund actions based on pending refund and counteroffer state', () => {
    expect(
      orderActions(issueOrder(), 'seller-1', { hasPendingRefund: false, hasCounteroffer: false })
    ).toEqual(['deliver'])
    expect(
      orderActions(issueOrder(), 'seller-1', { hasPendingRefund: true, hasCounteroffer: false })
    ).toEqual(['deliver', 'counteroffer', 'refund'])
    expect(
      orderActions(issueOrder(), 'seller-1', { hasPendingRefund: true, hasCounteroffer: true })
    ).toEqual(['deliver', 'refund'])
  })
})
