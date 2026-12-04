import type { Item, ItemCategory, Currency } from '@/types'
import type { ProductCommitment } from '@/lib/commitment'
import { hasIllustrativeImages } from '@/lib/listing-illustration'

const API_BASE = '/api'
export interface BackendListing {
  id: string
  seller: { id: string; displayName: string }
  type: ItemCategory
  saleMode: 'one_off' | 'repeatable'
  canEdit: boolean
  title: string
  description: string
  category: string
  price: { amount: string; currency: Currency }
  testnetPurchaseEligible?: boolean
  testnetPurchaseBlockReason?: string | null
  testnetPrice?: { amount: string; amountAtoms: string; currency: 'BZTEST'; decimals: 6;
    chainId: number; token: string; escrow: string } | null
  priceUsd: string | null
  publicationStatus: 'published' | 'withdrawn' | 'draft' | 'archived'
  availability: string
  version: number
  licenseDescription: string | null
  contentVersion: string | null
  commitment: ProductCommitment | null
  commitmentVersion: number | null
  replacementOfListingId: string | null
  reviewStatus: 'clear' | 'paused' | 'rejected'
  reviewKind: string | null
  reviewPending: boolean
  purchaseEligible: boolean
  purchaseBlockReason: string | null
  media: { id: string; position: number; url: string }[]
  createdAt: string
  updatedAt: string
}
export interface ListingPage {
  items: BackendListing[]
  page: number
  limit: number
  total: number
  hasMore: boolean
  quote: {
    id: string
    base: 'USD'
    provider: string
    fetchedAt: string
    expiresAt: string
    sourceAsOf: string | null
  } | null
}
export const publishedListingsResolvePath = '/listings/favorites/resolve'
export interface ListingResolution {
  items: BackendListing[]
  total: number
}
export function listingCanBePurchased(
  listing: Pick<BackendListing, 'publicationStatus' | 'availability'> &
    Partial<Pick<BackendListing, 'purchaseEligible'>>
) {
  return (
    listing.publicationStatus === 'published' &&
    listing.purchaseEligible !== false &&
    (listing.availability === 'available' || listing.availability === 'unlimited')
  )
}
export interface AuthView {
  account: {
    id: string
    loginName: string
    displayName: string
    role: 'participant' | 'admin' | 'observer'
  }
  csrfToken: string
}
export class BackendError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    public readonly requestId: string | null = null,
    public readonly retryable: boolean = false
  ) {
    super(code)
  }
}
export async function backendRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const requestId = globalThis.crypto?.randomUUID?.()
  const headers = new Headers(init?.headers)
  if (!headers.has('Accept')) headers.set('Accept', 'application/json')
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  // HTTP attempt IDs belong to this boundary, independently of command keys.
  headers.delete('X-Request-Id')
  if (requestId) headers.set('X-Request-Id', requestId)
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: 'include',
      cache: 'no-store',
      headers
    })
  } catch {
    throw new BackendError('NETWORK_ERROR', 0, requestId ?? null, true)
  }
  if (!response.ok) {
    const error = (await response.json().catch(() => ({ code: 'NETWORK_ERROR' }))) as {
      code?: string
      retryable?: boolean
      requestId?: string
    }
    throw new BackendError(
      error.code ?? `HTTP_${response.status}`,
      response.status,
      error.requestId ?? response.headers.get('X-Request-Id'),
      error.retryable === true
    )
  }
  return response.status === 204 ? (undefined as T) : (response.json() as Promise<T>)
}
export function backendErrorCode(error: unknown) {
  return error instanceof Error ? error.message : 'NETWORK_ERROR'
}
export function login(loginName: string, password: string) {
  return backendPost<AuthView>('/auth/login', { loginName, password })
}
export function refreshSession() {
  return backendPost<AuthView>('/auth/session')
}
export function logout(csrfToken: string) {
  return backendRequest<void>('/auth/logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({})
  })
}
export function createListing(csrfToken: string, body: unknown) {
  return backendRequest<BackendListing>('/listings', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(body)
  })
}

export function getTestnetConfig(signal?: AbortSignal) {
  return backendRequest<{ enabled: boolean }>('/web3/config', { signal })
}
export async function uploadListingImage(csrfToken: string, file: File) {
  const intent = await backendRequest<{ assetId: string; uploadUrl: string; expiresIn: number }>(
    '/media/upload-intents', {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ contentType: file.type, byteSize: file.size })
    }
  )
  const uploaded = await fetch(intent.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': file.type },
    credentials: 'omit',
    body: file
  })
  if (!uploaded.ok) throw new BackendError('UPLOAD_FAILED', uploaded.status)
  const completed = await backendRequest<{ assetId: string; status: string }>(
    `/media/${encodeURIComponent(intent.assetId)}/complete`, {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({})
    }
  )
  if (completed.status !== 'ready') throw new BackendError('UPLOAD_FAILED', 0)
  return completed.assetId
}
export async function backendPost<T>(path: string, body: unknown = {}, signal?: AbortSignal) {
  return backendRequest<T>(path, { method: 'POST', body: JSON.stringify(body), signal })
}
export function toItem(listing: BackendListing): Item {
  return {
    id: listing.id,
    backendVersion: listing.version,
    testnetPrice: listing.testnetPrice ?? null,
    testnetPurchaseEligible: listing.testnetPurchaseEligible === true,
    testnetPurchaseBlockReason: listing.testnetPurchaseBlockReason,
    sellerId: listing.seller.id,
    sellerDisplayName: listing.seller.displayName,
    title: listing.title,
    description: listing.description,
    category: listing.type,
    primaryCategory: listing.category as Item['primaryCategory'],
    tags: [],
    licenseDescription: listing.licenseDescription ?? undefined,
    contentVersion: listing.contentVersion ?? undefined,
    commitment: listing.commitment,
    purchaseEligible: listing.purchaseEligible,
    price: {
      amount: Number(listing.price.amount),
      exactAmount: listing.price.amount,
      currency: listing.price.currency,
      fiatEstimate: listing.priceUsd ? Number(listing.priceUsd) : undefined
    },
    media: (listing.media ?? []).map((entry) => ({
      type: 'image', url: entry.url, alt: listing.title
    })),
    illustrativeImage: hasIllustrativeImages(listing.description),
    status:
      listing.availability === 'sold'
        ? 'sold'
        : listingCanBePurchased(listing)
          ? 'active'
          : 'locked',
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt
  }
}
export async function fetchListings(params: URLSearchParams = new URLSearchParams()) {
  return backendPost<ListingPage>('/listings/search', Object.fromEntries(params.entries()))
}
export function resolvePublishedListings(ids: string[], signal?: AbortSignal) {
  return backendPost<ListingResolution>(publishedListingsResolvePath, { ids }, signal)
}
export function fetchListingDetail(id: string, signal?: AbortSignal) {
  return backendPost<BackendListing>(`/listings/${encodeURIComponent(id)}/detail`, {}, signal)
}
