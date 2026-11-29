import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { OrderHistory, useOrderHistory } from '@/components/me/order-history'
import { authenticatedPost } from '@/lib/authenticated-api'
import { useAuthStore } from '@/stores/use-auth-store'

vi.mock('@/lib/authenticated-api', () => ({
  authenticatedPost: vi.fn()
}))

function Harness({ orderId }: { orderId: string }) {
  const history = useOrderHistory(orderId)
  return <OrderHistory history={history} />
}

beforeEach(() => {
  useAuthStore.setState({
    status: 'authenticated',
    view: {
      account: { id: 'buyer-1', loginName: 'buyer', displayName: 'Buyer', role: 'participant' },
      csrfToken: 'csrf-1'
    },
    error: null
  })
  vi.mocked(authenticatedPost).mockReset()
})

afterEach(() => {
  cleanup()
  useAuthStore.setState({ status: 'anonymous', view: null, error: null })
})

it('loads all order history sections with a single /orders/:id/history request', async () => {
  vi.mocked(authenticatedPost).mockResolvedValueOnce({
    deliveries: {
      items: [
        {
          id: 'del-1',
          sequence: 1,
          kind: 'physical',
          reference: 'TRACK-001',
          carrier: 'DHL',
          accessCode: null,
          createdAt: '2026-11-29T00:00:00.000Z'
        }
      ],
      page: 1,
      limit: 20,
      total: 1,
      hasMore: false
    },
    issues: { items: [], page: 1, limit: 20, total: 0, hasMore: false },
    refunds: { items: [], page: 1, limit: 20, total: 0, hasMore: false },
    settlements: {
      items: [
        {
          id: 'set-1',
          mode: 'simulated',
          operation: 'payment',
          price: { amount: '15.00', currency: 'USD' },
          createdAt: '2026-11-29T00:00:00.000Z'
        }
      ],
      page: 1,
      limit: 20,
      total: 1,
      hasMore: false
    },
    events: {
      items: [
        {
          id: 'evt-1',
          operation: 'pay',
          fromState: 'pending_payment',
          toState: 'pending_delivery',
          note: null,
          createdAt: '2026-11-29T00:00:00.000Z'
        }
      ],
      page: 1,
      limit: 20,
      total: 1,
      hasMore: false
    }
  })

  render(<Harness orderId="order-123" />)
  expect(await screen.findByText('DHL · TRACK-001')).toBeInTheDocument()
  expect(screen.getByText(/15\.00 USD/)).toBeInTheDocument()
  expect(authenticatedPost).toHaveBeenCalledTimes(1)
  expect(authenticatedPost).toHaveBeenCalledWith(
    '/orders/order-123/history',
    {},
    undefined,
    expect.any(AbortSignal)
  )
})
