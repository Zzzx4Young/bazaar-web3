import type { ProductCommitment } from '@/lib/commitment'
export interface Page<T> {
  items: T[]
  page: number
  limit: number
  total: number
  hasMore: boolean
}
export interface Money {
  amount: string
  currency: string
}
export interface Shipping {
  recipient: string
  contact: string
  address: string
}
export type OrderStatus =
  | 'pending_payment'
  | 'pending_delivery'
  | 'pending_acceptance'
  | 'issue'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'refunded'

const TERMINAL_ORDER_STATUSES = new Set<OrderStatus>([
  'completed',
  'cancelled',
  'expired',
  'refunded'
])

export function isTerminalOrderStatus(status: OrderStatus | undefined): boolean {
  return status !== undefined && TERMINAL_ORDER_STATUSES.has(status)
}

export interface HistoryPage<T> {
  items: T[]
  page: number
  limit: number
  hasMore: boolean
}
export interface OrderHistoryBundle {
  deliveries: HistoryPage<Delivery>
  issues: HistoryPage<Issue>
  refunds: HistoryPage<Refund>
  settlements: HistoryPage<Settlement>
  events: HistoryPage<OrderEvent>
}
export interface OrderSummary {
  settlementMode?: 'simulated' | 'testnet_escrow'
  id: string
  listingId: string
  buyerId: string
  sellerId: string
  checkoutId: string | null
  status: OrderStatus
  transactionPausedAt?: string | null
  title: string
  type: 'physical' | 'digital'
  price: Money
  version: number
  createdAt: string
  updatedAt: string
}
export interface OrderDetail extends OrderSummary {
  acceptedAt: string | null
  review: { rating: number; createdAt: string } | null
  shipping: Shipping | null
  snapshot: {
    listingVersion: number
    title: string
    description: string
    type: string
    category: string
    price: Money
    licenseDescription: string | null
    contentVersion: string | null
    commitment: ProductCommitment | null
    commitmentVersion: number | null
    media: { id: string; position: number; url: string }[]
  }
}
export interface Delivery {
  id: string
  sequence: number
  kind: 'physical' | 'digital'
  reference: string
  carrier: string | null
  accessCode: string | null
  createdAt: string
}
export interface Issue {
  id: string
  description: string
  status: 'open' | 'resolved'
  createdAt: string
}
export interface Refund {
  id: string
  status: 'pending' | 'approved' | 'closed'
  returnOutcome: 'not_sent' | 'returned' | 'not_required' | 'digital' | null
  resolvedBy: string | null
  createdAt: string
}
export interface Settlement {
  id: string
  mode: 'simulated'
  operation: 'payment' | 'refund' | 'release'
  price: Money
  createdAt: string
}
export interface OrderEvent {
  id: string
  actorId: string | null
  operation: string
  note: string | null
  fromState: string | null
  toState: string
  createdAt: string
}
export type OrderAction =
  'cancel' | 'pay' | 'deliver' | 'issue' | 'request-refund' | 'counteroffer' | 'accept' | 'refund' | 'restore'

export interface SimulatedBalance {
  currency: string
  amount: string
  mode: 'simulated'
}

export interface OrderActionContext {
  hasPendingRefund?: boolean
  hasCounteroffer?: boolean
}

export function orderActions(
  order: OrderDetail,
  accountId: string,
  context?: OrderActionContext
): OrderAction[] {
  if (order.transactionPausedAt) return []
  if (accountId === order.buyerId) {
    if (order.status === 'pending_payment') return ['pay', 'cancel']
    if (order.status === 'pending_delivery') return ['issue']
    if (order.status === 'pending_acceptance') return ['accept', 'issue']
    if (order.status === 'issue') {
      return context?.hasPendingRefund ? ['accept'] : ['accept', 'request-refund']
    }
  }
  if (accountId === order.sellerId) {
    if (order.status === 'pending_delivery' || order.status === 'pending_acceptance')
      return ['deliver']
    if (order.status === 'issue') {
      if (!context) return ['deliver', 'counteroffer', 'refund']
      const actions: OrderAction[] = ['deliver']
      if (context.hasPendingRefund) {
        if (!context.hasCounteroffer) actions.push('counteroffer')
        actions.push('refund')
      }
      return actions
    }
    if (order.status === 'refunded' && order.type === 'physical') return ['restore']
  }
  return []
}
