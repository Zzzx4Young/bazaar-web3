import { afterEach, expect, it, vi } from 'vitest'
import { authenticatedPost } from '@/lib/authenticated-api'
import { useAuthStore } from '@/stores/use-auth-store'
afterEach(() => { vi.unstubAllGlobals(); useAuthStore.setState({ view: null }) })
it('explicit authenticated retries reuse the command key and change the emitted HTTP ID', async () => {
  useAuthStore.setState({ status: 'authenticated', view: {
    account: { id: 'buyer', loginName: 'buyer', displayName: 'Buyer', role: 'participant' },
    csrfToken: 'csrf-buyer' } })
  const key = '12345678-1234-4234-8234-123456789abc', ids: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    expect(headers.get('idempotency-key')).toBe(key)
    expect(headers.get('x-csrf-token')).toBe('csrf-buyer')
    ids.push(headers.get('x-request-id')!)
    throw new TypeError('PRIVATE')
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    const error = await authenticatedPost('/orders', {}, key).catch(e => e)
    expect(error).toMatchObject({ code: 'NETWORK_ERROR', retryable: true, requestId: ids.at(-1) })
    expect(ids.at(-1)).not.toBe(key)
  }
  expect(new Set(ids).size).toBe(2)
})
