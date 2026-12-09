import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PublishForm } from '@/components/publish/publish-form'
import { useAuthStore } from '@/stores/use-auth-store'

const routerPush = vi.fn()

vi.mock('@/i18n/routing', () => ({
  useRouter: () => ({ push: routerPush, back: vi.fn() })
}))

vi.mock('next-intl', async () => {
  const { default: messages } = await import('../../messages/zh-CN.json')
  return {
    useLocale: () => 'zh-CN',
    useTranslations:
      (namespace: keyof typeof messages) =>
      (key: string, values?: Record<string, string | number>) => {
        const catalog = messages[namespace] as Record<string, string>
        return (catalog[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) =>
          String(values?.[name] ?? '')
        )
      }
  }
})

afterEach(() => {
  cleanup()
  routerPush.mockReset()
  vi.unstubAllGlobals()
  useAuthStore.setState({ status: 'anonymous', view: null, error: null })
})

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body)
  }
}

function setParticipant(id: string, csrfToken: string) {
  useAuthStore.setState({
    status: 'authenticated',
    view: {
      account: { id, loginName: `${id}@test.com`, displayName: id, role: 'participant' },
      csrfToken
    },
    error: null
  })
}

async function fillPublishForm(file: File) {
  await waitFor(() => expect(screen.getAllByRole('combobox')[1]).toHaveTextContent('USD'))
  fireEvent.change(screen.getByRole('textbox', { name: '标题' }), {
    target: { value: 'Retry Test Keyboard' }
  })
  fireEvent.change(screen.getByRole('textbox', { name: '详细描述（支持 Markdown）' }), {
    target: { value: 'Detailed description for retry test.' }
  })
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '99.00' } })
  const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
  expect(fileInput).toBeTruthy()
  fireEvent.change(fileInput, { target: { files: [file] } })
  fireEvent.change(screen.getByLabelText('已知瑕疵（无瑕疵请明确填写）'), {
    target: { value: '无瑕疵' }
  })
  fireEvent.change(screen.getByLabelText('附带物（逗号分隔）'), {
    target: { value: '键盘本体, 数据线' }
  })
  fireEvent.change(screen.getByLabelText('功能说明（无异常请明确填写）'), {
    target: { value: '全部按键正常' }
  })
}

it('reuses cached mediaId on same-account transient failure retry and creates only one listing', async () => {
  setParticipant('seller-a', 'csrf-a')
  const sharedFile = new File([new Uint8Array([1, 2, 3, 4])], 'keyboard.png', { type: 'image/png' })
  const uploads: Array<{ csrf: string | null; mediaId: string }> = []
  const listingSubmissions: Array<{ csrf: string | null; mediaIds: string[] }> = []
  const createdListings: Array<{ id: string; mediaIds: string[] }> = []

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url === '/api/currencies') return jsonResponse([{ code: 'USD', scale: 2 }], 200)
      if (url === '/api/media/upload-intents') {
        const mediaId = `media-a-${uploads.length + 1}`
        uploads.push({ csrf: headers.get('x-csrf-token'), mediaId })
        return jsonResponse(
          { assetId: mediaId, uploadUrl: `https://garage.local/put/${mediaId}`, expiresIn: 300 },
          200
        )
      }
      if (url.startsWith('https://garage.local/put/')) return jsonResponse({}, 200)
      if (url.startsWith('/api/media/') && url.endsWith('/complete')) {
        const mediaId = url.split('/')[3]
        return jsonResponse({ assetId: mediaId, status: 'ready' }, 200)
      }
      if (url === '/api/listings') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mediaIds: string[] }
        listingSubmissions.push({ csrf: headers.get('x-csrf-token'), mediaIds: body.mediaIds })
        if (listingSubmissions.length === 1) {
          return jsonResponse({ code: 'UNAVAILABLE', retryable: true }, 503)
        }
        const created = { id: `listing-${createdListings.length + 1}`, mediaIds: body.mediaIds }
        createdListings.push(created)
        return jsonResponse({ id: created.id, reviewStatus: 'clear' }, 200)
      }
      throw new Error(`Unexpected request: ${url}`)
    })
  )

  render(<PublishForm />)
  await fillPublishForm(sharedFile)

  fireEvent.click(screen.getByRole('button', { name: '立即发布' }))
  await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
  expect(uploads).toEqual([{ csrf: 'csrf-a', mediaId: 'media-a-1' }])
  expect(createdListings).toHaveLength(0)

  fireEvent.click(screen.getByRole('button', { name: '立即发布' }))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith('/listing/listing-1'))

  expect(uploads).toHaveLength(1)
  expect(listingSubmissions).toEqual([
    { csrf: 'csrf-a', mediaIds: ['media-a-1'] },
    { csrf: 'csrf-a', mediaIds: ['media-a-1'] }
  ])
  expect(createdListings).toEqual([{ id: 'listing-1', mediaIds: ['media-a-1'] }])
})

it('re-uploads the same File after switching from account A to account B and never submits A mediaId', async () => {
  setParticipant('seller-a', 'csrf-a')
  const sharedFile = new File([new Uint8Array([5, 6, 7, 8])], 'same.png', { type: 'image/png' })
  const uploads: Array<{ account: string; mediaId: string }> = []
  const listingSubmissions: Array<{ account: string; mediaIds: string[] }> = []
  const createdListings: Array<{ id: string; account: string; mediaIds: string[] }> = []

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      const csrf = headers.get('x-csrf-token')
      const account = csrf === 'csrf-b' ? 'seller-b' : 'seller-a'
      if (url === '/api/currencies') return jsonResponse([{ code: 'USD', scale: 2 }], 200)
      if (url === '/api/media/upload-intents') {
        const mediaId = `media-${account}-${uploads.length + 1}`
        uploads.push({ account, mediaId })
        return jsonResponse(
          { assetId: mediaId, uploadUrl: `https://garage.local/put/${mediaId}`, expiresIn: 300 },
          200
        )
      }
      if (url.startsWith('https://garage.local/put/')) return jsonResponse({}, 200)
      if (url.startsWith('/api/media/') && url.endsWith('/complete')) {
        const mediaId = url.split('/')[3]
        return jsonResponse({ assetId: mediaId, status: 'ready' }, 200)
      }
      if (url === '/api/listings') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mediaIds: string[] }
        listingSubmissions.push({ account, mediaIds: body.mediaIds })
        if (account === 'seller-a') {
          return jsonResponse({ code: 'UNAVAILABLE', retryable: true }, 503)
        }
        const created = { id: `listing-${createdListings.length + 1}`, account, mediaIds: body.mediaIds }
        createdListings.push(created)
        return jsonResponse({ id: created.id, reviewStatus: 'clear' }, 200)
      }
      throw new Error(`Unexpected request: ${url}`)
    })
  )

  render(<PublishForm />)
  await fillPublishForm(sharedFile)

  fireEvent.click(screen.getByRole('button', { name: '立即发布' }))
  await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
  expect(uploads).toEqual([{ account: 'seller-a', mediaId: 'media-seller-a-1' }])

  act(() => {
    setParticipant('seller-b', 'csrf-b')
  })

  fireEvent.click(screen.getByRole('button', { name: '立即发布' }))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith('/listing/listing-1'))

  expect(uploads).toEqual([
    { account: 'seller-a', mediaId: 'media-seller-a-1' },
    { account: 'seller-b', mediaId: 'media-seller-b-2' }
  ])
  expect(listingSubmissions[1]).toEqual({ account: 'seller-b', mediaIds: ['media-seller-b-2'] })
  expect(listingSubmissions[1].mediaIds).not.toContain('media-seller-a-1')
  expect(createdListings).toEqual([
    { id: 'listing-1', account: 'seller-b', mediaIds: ['media-seller-b-2'] }
  ])
})

it('invalidates cached mediaId when backend rejects media and re-uploads on retry', async () => {
  setParticipant('seller-a', 'csrf-a')
  const sharedFile = new File([new Uint8Array([9, 10, 11, 12])], 'expired.png', { type: 'image/png' })
  const uploads: Array<{ account: string; mediaId: string }> = []
  const listingSubmissions: Array<{ mediaIds: string[] }> = []
  const createdListings: Array<{ id: string; mediaIds: string[] }> = []

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/currencies') return jsonResponse([{ code: 'USD', scale: 2 }], 200)
      if (url === '/api/media/upload-intents') {
        const mediaId = uploads.length === 0 ? 'media-a-expired' : 'media-a-fresh'
        uploads.push({ account: 'seller-a', mediaId })
        return jsonResponse(
          { assetId: mediaId, uploadUrl: `https://garage.local/put/${mediaId}`, expiresIn: 300 },
          200
        )
      }
      if (url.startsWith('https://garage.local/put/')) return jsonResponse({}, 200)
      if (url.startsWith('/api/media/') && url.endsWith('/complete')) {
        const mediaId = url.split('/')[3]
        return jsonResponse({ assetId: mediaId, status: 'ready' }, 200)
      }
      if (url === '/api/listings') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mediaIds: string[] }
        listingSubmissions.push({ mediaIds: body.mediaIds })
        if (body.mediaIds.includes('media-a-expired')) {
          return jsonResponse({ code: 'INVALID_INPUT', retryable: false }, 400)
        }
        const created = { id: `listing-${createdListings.length + 1}`, mediaIds: body.mediaIds }
        createdListings.push(created)
        return jsonResponse({ id: created.id, reviewStatus: 'clear' }, 200)
      }
      throw new Error(`Unexpected request: ${url}`)
    })
  )

  render(<PublishForm />)
  await fillPublishForm(sharedFile)

  fireEvent.click(screen.getByRole('button', { name: '立即发布' }))
  await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
  expect(uploads).toEqual([{ account: 'seller-a', mediaId: 'media-a-expired' }])
  expect(createdListings).toHaveLength(0)

  fireEvent.click(screen.getByRole('button', { name: '立即发布' }))
  await waitFor(() => expect(routerPush).toHaveBeenCalledWith('/listing/listing-1'))

  expect(uploads).toEqual([
    { account: 'seller-a', mediaId: 'media-a-expired' },
    { account: 'seller-a', mediaId: 'media-a-fresh' }
  ])
  expect(listingSubmissions).toEqual([
    { mediaIds: ['media-a-expired'] },
    { mediaIds: ['media-a-fresh'] }
  ])
  expect(createdListings).toEqual([{ id: 'listing-1', mediaIds: ['media-a-fresh'] }])
})
