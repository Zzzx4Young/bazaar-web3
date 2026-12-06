import { beforeEach, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { encodeFunctionResult } from 'viem'
import { escrowAbi } from '@/lib/web3/escrow-abi'
import { EscrowOrder } from '@/components/web3/escrow-order'
import { useAuthStore } from '@/stores/use-auth-store'
import zh from '@/../messages/zh-CN.json'
vi.unmock('next-intl')
const m = vi.hoisted(() => ({
  post: vi.fn(),
  request: vi.fn(),
  state: 'Funded',
  listeners: new Map<string, () => void>()
}))
vi.mock('@/lib/authenticated-api', () => ({ authenticatedPost: m.post }))
vi.mock('@/hooks/use-visible-polling', () => ({ useVisiblePolling: vi.fn() }))
vi.mock('@/components/web3/intent-panel', () => ({ IntentPanel: () => null }))
vi.mock('@/components/web3/direct-actions', () => ({ DirectActions: () => null }))
vi.mock('@/components/web3/evidence-panel', () => ({ EvidencePanel: () => null }))
vi.mock('@/hooks/use-api-resource', () => ({
  useApiResource: (path: string) => ({
    data: path.endsWith('/terms')
      ? {
          payment: {
            chainId: 11155111,
            escrow: '0x' + '33'.repeat(20),
            orderId: '0x' + '44'.repeat(32),
            buyer: '0x' + '11'.repeat(20),
            seller: '0x' + '22'.repeat(20),
            refundAddress: '0x' + '11'.repeat(20)
          },
          intentId: null
        }
      : {
          state: m.state,
          publishedVersionIds: [],
          firstVersionId: null,
          downloadsAvailable: false,
          deliveryDeadline: 9999999999
        },
    reload: vi.fn(),
    poll: vi.fn()
  })
}))
const buyer = ('0x' + '11'.repeat(20)) as `0x${string}`
const zero = ('0x' + '00'.repeat(32)) as `0x${string}`
const result = (state: number, address = buyer) =>
  encodeFunctionResult({
    abi: escrowAbi,
    functionName: 'orders',
    result: {
      state,
      buyer: address,
      refundAddress: buyer,
      seller: ('0x' + '22'.repeat(20)) as `0x${string}`,
      amountAtoms: 1n,
      stockId: zero,
      generation: 1n,
      fundedAt: 1n,
      deliveredAt: state === 1 ? 0n : BigInt(Math.floor(Date.now() / 1000)),
      disputedAt: 0n,
      credentialId: zero,
      deliveryVersion: zero,
      manifestCommitment: zero
    }
  })
const wrap = () =>
  render(
    <NextIntlClientProvider locale="zh-CN" messages={zh}>
      <EscrowOrder orderId="order" buyerId="buyer" sellerId="seller" />
    </NextIntlClientProvider>
  )
beforeEach(() => {
  vi.clearAllMocks()
  m.state = 'Funded'
  m.listeners.clear()
  m.post.mockResolvedValue({})
  useAuthStore.setState({
    status: 'authenticated',
    view: {
      csrfToken: 'session',
      account: { id: 'buyer', loginName: 'buyer', displayName: 'Buyer', role: 'participant' }
    }
  })
  m.request.mockImplementation(async ({ method }: { method: string }) =>
    method === 'eth_chainId'
      ? '0xaa36a7'
      : method === 'eth_call'
        ? result(2)
        : method === 'eth_getCode'
          ? '0x'
          : method === 'eth_sendTransaction'
            ? '0x' + '55'.repeat(32)
            : [buyer]
  )
  Object.defineProperty(window, 'ethereum', {
    configurable: true,
    value: {
      request: m.request,
      on: (event: string, callback: () => void) => m.listeners.set(event, callback),
      removeListener: (event: string) => m.listeners.delete(event)
    }
  })
})
it('fixed buyer can send direct dispute after accepted delivery before backend finality without activating downloads', async () => {
  wrap()
  const button = screen.getByRole('button', { name: zh.web3.openDispute })
  await waitFor(() => expect(button).toBeEnabled())
  await userEvent.click(button)
  await waitFor(() =>
    expect(m.post).toHaveBeenCalledWith(
      '/web3/orders/order/transaction-attempts',
      { txHash: '0x' + '55'.repeat(32) },
      expect.any(String)
    )
  )
  expect(m.request).toHaveBeenCalledWith({
    method: 'eth_call',
    params: [{ to: '0x' + '33'.repeat(20), data: expect.stringMatching(/^0x/) }, 'latest']
  })
  expect(screen.queryByRole('button', { name: zh.web3.download })).toBeNull()
})
it.each([1, 3, 4, 5])('does not present chain state %i as eligible for dispute', async (state) => {
  m.request.mockImplementation(async ({ method }: { method: string }) =>
    method === 'eth_chainId' ? '0xaa36a7' : result(state)
  )
  wrap()
  await waitFor(() =>
    expect(m.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'eth_call' }))
  )
  expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeDisabled()
})
it('does not use another chain as delivery evidence', async () => {
  m.request.mockResolvedValue('0x1')
  wrap()
  await waitFor(() => expect(m.request).toHaveBeenCalled())
  expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeDisabled()
  expect(m.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'eth_call' }))
})
it('does not use another fixed buyer as delivery evidence', async () => {
  m.request.mockImplementation(async ({ method }: { method: string }) =>
    method === 'eth_chainId' ? '0xaa36a7' : result(2, ('0x' + '66'.repeat(20)) as `0x${string}`)
  )
  wrap()
  await waitFor(() =>
    expect(m.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'eth_call' }))
  )
  expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeDisabled()
})
it('read failure never makes a merely Funded order disputable', async () => {
  m.request.mockRejectedValue(new Error('offline'))
  wrap()
  await waitFor(() => expect(m.request).toHaveBeenCalled())
  expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeDisabled()
})

it('refresh can discover delivery while finalized projection remains Funded', async () => {
  let delivered = false
  m.request.mockImplementation(async ({ method }: { method: string }) =>
    method === 'eth_chainId' ? '0xaa36a7' : result(delivered ? 2 : 1)
  )
  wrap()
  await waitFor(() =>
    expect(m.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'eth_call' }))
  )
  expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeDisabled()
  delivered = true
  await userEvent.click(screen.getByRole('button', { name: zh.web3.refresh }))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeEnabled()
  )
})
it('wrong connected wallet cannot send for the fixed buyer', async () => {
  m.request.mockImplementation(async ({ method }: { method: string }) =>
    method === 'eth_chainId'
      ? '0xaa36a7'
      : method === 'eth_call'
        ? result(2)
        : ['0x' + '66'.repeat(20)]
  )
  wrap()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeEnabled()
  )
  await userEvent.click(screen.getByRole('button', { name: zh.web3.openDispute }))
  await screen.findByRole('alert')
  expect(m.request).not.toHaveBeenCalledWith(
    expect.objectContaining({ method: 'eth_sendTransaction' })
  )
  expect(m.post).not.toHaveBeenCalled()
})
it('chain change invalidates a previously observed delivery', async () => {
  wrap()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeEnabled()
  )
  m.request.mockResolvedValue('0x1')
  act(() => m.listeners.get('chainChanged')?.())
  await waitFor(() =>
    expect(screen.getByRole('button', { name: zh.web3.openDispute })).toBeDisabled()
  )
})
it('a late read from the previous account cannot enable a new session', async () => {
  let resolveRead!: (value: string) => void
  m.request.mockImplementation(async ({ method }: { method: string }) =>
    method === 'eth_chainId'
      ? '0xaa36a7'
      : new Promise<string>((resolve) => {
          resolveRead = resolve
        })
  )
  wrap()
  await waitFor(() => expect(resolveRead).toBeDefined())
  act(() =>
    useAuthStore.setState({
      view: {
        csrfToken: 'different',
        account: { id: 'seller', loginName: 'seller', displayName: 'Seller', role: 'participant' }
      }
    })
  )
  await act(async () => resolveRead(result(2)))
  expect(screen.queryByRole('button', { name: zh.web3.openDispute })).toBeNull()
})
