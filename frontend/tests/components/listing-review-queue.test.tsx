import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ListingReviewQueue } from '@/components/me/listing-review-queue'
import { authenticatedPost } from '@/lib/authenticated-api'
import { BackendError } from '@/lib/backend-api'
import { useAuthStore } from '@/stores/use-auth-store'

vi.mock('@/lib/authenticated-api', () => ({
  authenticatedPost: vi.fn()
}))

beforeEach(() => {
  useAuthStore.setState({
    status: 'authenticated',
    view: {
      account: { id: 'admin-1', loginName: 'admin', displayName: 'Admin', role: 'admin' },
      csrfToken: 'csrf-admin'
    },
    error: null
  })
  vi.mocked(authenticatedPost).mockReset()
})

afterEach(() => {
  cleanup()
  useAuthStore.setState({ status: 'anonymous', view: null, error: null })
})

it('sends an idempotency key when resolving an affected order and renders localized API errors', async () => {
  vi.mocked(authenticatedPost)
    .mockResolvedValueOnce([
      {
        id: 'listing-9',
        title: 'Flagged Item',
        type: 'physical',
        reviewStatus: 'rejected',
        reviewPending: false,
        reviewKind: 'source',
        reviewReason: 'Proof rejected',
        events: [],
        orders: [{ id: 'order-9', status: 'pending_delivery' }]
      }
    ])
    .mockRejectedValueOnce(new BackendError('STATE_CONFLICT', 409))

  render(<ListingReviewQueue />)
  expect(await screen.findByText(/Flagged Item/)).toBeInTheDocument()
  expect(screen.getByText(/order-9 · 待交付/)).toBeInTheDocument()

  fireEvent.change(screen.getByLabelText('reviewReason'), { target: { value: 'Manual refund' } })
  fireEvent.click(screen.getByRole('button', { name: 'manualRefund' }))

  await waitFor(() =>
    expect(authenticatedPost).toHaveBeenCalledWith(
      '/listings/listing-9/review-orders/order-9/resolve',
      { reason: 'Manual refund', returnOutcome: 'not_sent' },
      expect.stringMatching(/^[0-9a-f-]{36}$/i)
    )
  )
  expect(await screen.findByRole('alert')).toHaveTextContent('状态已变化，请刷新后重试。')
})

it('isolates reason and returnOutcome state across multiple entries and clears only the submitted entry', async () => {
  vi.mocked(authenticatedPost)
    .mockResolvedValueOnce([
      {
        id: 'listing-a',
        title: 'First Flagged Item',
        type: 'physical',
        reviewStatus: 'paused',
        reviewPending: false,
        reviewKind: 'source',
        reviewReason: 'Check A',
        events: [],
        orders: []
      },
      {
        id: 'listing-b',
        title: 'Second Flagged Item',
        type: 'physical',
        reviewStatus: 'paused',
        reviewPending: false,
        reviewKind: 'source',
        reviewReason: 'Check B',
        events: [],
        orders: []
      }
    ])
    .mockResolvedValueOnce({ status: 'clear' })
    .mockResolvedValueOnce([
      {
        id: 'listing-b',
        title: 'Second Flagged Item',
        type: 'physical',
        reviewStatus: 'paused',
        reviewPending: false,
        reviewKind: 'source',
        reviewReason: 'Check B',
        events: [],
        orders: []
      }
    ])

  render(<ListingReviewQueue />)
  expect(await screen.findByText(/First Flagged Item/)).toBeInTheDocument()
  const textareas = screen.getAllByLabelText('reviewReason')
  expect(textareas).toHaveLength(2)

  fireEvent.change(textareas[0], { target: { value: 'Reason A' } })
  fireEvent.change(textareas[1], { target: { value: 'Reason B' } })
  expect(textareas[0]).toHaveValue('Reason A')
  expect(textareas[1]).toHaveValue('Reason B')

  fireEvent.click(screen.getAllByRole('button', { name: 'resume' })[0])
  await waitFor(() =>
    expect(authenticatedPost).toHaveBeenCalledWith(
      '/listings/listing-a/review',
      { outcome: 'resume', reason: 'Reason A' },
      undefined
    )
  )
  await waitFor(() => expect(screen.queryByText(/First Flagged Item/)).not.toBeInTheDocument())
  expect(screen.getByLabelText('reviewReason')).toHaveValue('Reason B')
})
