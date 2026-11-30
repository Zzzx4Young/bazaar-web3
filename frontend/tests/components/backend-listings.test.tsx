import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BackendListings } from '@/components/me/backend-listings'
import { authenticatedPost } from '@/lib/authenticated-api'
import { useAuthStore } from '@/stores/use-auth-store'
import type { BackendListing } from '@/lib/backend-api'

vi.mock('@/lib/authenticated-api', () => ({
  authenticatedPost: vi.fn()
}))

const baseListing = (overrides: Partial<BackendListing> = {}): BackendListing => ({
  id: 'listing-1',
  seller: { id: 'seller-1', displayName: 'Seller' },
  type: 'digital',
  saleMode: 'repeatable',
  canEdit: true,
  title: 'Reusable Pack',
  description: 'Digital pack description',
  category: 'digital_assets',
  price: { amount: '12', currency: 'USD' },
  priceUsd: '12',
  publicationStatus: 'published',
  availability: 'unlimited',
  version: 2,
  licenseDescription: 'Personal use',
  contentVersion: '1.0',
  commitment: null,
  commitmentVersion: 1,
  replacementOfListingId: null,
  reviewStatus: 'clear',
  reviewPending: false,
  reviewKind: null,
  purchaseEligible: true,
  purchaseBlockReason: null,
  media: [],
  createdAt: '2026-11-29T00:00:00.000Z',
  updatedAt: '2026-11-29T00:00:00.000Z',
  ...overrides
})

beforeEach(() => {
  localStorage.clear()
  useAuthStore.setState({
    status: 'authenticated',
    view: {
      account: { id: 'seller-1', loginName: 'seller', displayName: 'Seller', role: 'participant' },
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

it('filters withdrawn listings and allows republishing clear listings while blocking under-review listings', async () => {
  const clearWithdrawn = baseListing({
    id: 'listing-clear',
    title: 'Clear Withdrawn Item',
    publicationStatus: 'withdrawn',
    reviewStatus: 'clear'
  })
  const pausedWithdrawn = baseListing({
    id: 'listing-paused',
    title: 'Paused Withdrawn Item',
    publicationStatus: 'withdrawn',
    reviewStatus: 'paused',
    canEdit: false
  })
  vi.mocked(authenticatedPost).mockImplementation(async (path, body) => {
    if (path === '/me/listings') {
      const query = body as { publicationStatus?: string }
      if (query?.publicationStatus === 'withdrawn') {
        return { items: [clearWithdrawn, pausedWithdrawn], page: 1, limit: 20, total: 2, hasMore: false }
      }
      return { items: [], page: 1, limit: 20, total: 0, hasMore: false }
    }
    return { id: 'listing-clear', version: 3 }
  })

  render(<BackendListings />)
  expect(await screen.findByText('暂无已发布商品。')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: '已下架' }))
  expect(await screen.findByText('Clear Withdrawn Item')).toBeInTheDocument()
  expect(screen.getByText('Paused Withdrawn Item')).toBeInTheDocument()

  const republishButtons = screen.getAllByRole('button', { name: '重新上架' })
  expect(republishButtons[0]).toBeEnabled()
  expect(republishButtons[1]).toBeDisabled()

  fireEvent.click(republishButtons[0])
  await waitFor(() =>
    expect(authenticatedPost).toHaveBeenCalledWith('/listings/listing-clear/edit', {
      version: 2,
      publicationStatus: 'published'
    })
  )
})
