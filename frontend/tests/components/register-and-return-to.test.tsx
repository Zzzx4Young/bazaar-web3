import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useLocale } from 'next-intl'
import { renderToString } from 'react-dom/server'
import { TopNav } from '@/components/layout/top-nav'
import RegisterPage from '@/app/[locale]/register/page'
import LoginPage from '@/app/[locale]/login/page'
import { IdentityOptions } from '@/components/auth/identity-options'
import { useAuthStore } from '@/stores/use-auth-store'
import zhMessages from '@/../messages/zh-CN.json'
import enMessages from '@/../messages/en.json'

const replace = vi.hoisted(() => vi.fn())
vi.mock('@/i18n/routing', () => ({
  Link: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  usePathname: () => '/',
  useRouter: () => ({ replace })
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ replace }),
  usePathname: () => window.location.pathname,
  notFound: vi.fn()
}))
vi.mock('@/components/layout/mode-toggle', () => ({ ModeToggle: () => null }))
vi.mock('@/components/layout/favorites-link', () => ({ FavoritesLink: () => null }))
vi.mock('@/components/layout/brand-logo', () => ({ BrandLogo: () => null }))

function stubMethods(google: boolean, emailCode: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ password: true, google, emailCode })
    })
  )
}

function stubEmailVerify(verifyOk = true) {
  const mock = vi.fn().mockImplementation(async (url: string) => ({
    ok: !url.endsWith('/auth/email/verify') || verifyOk,
    status:
      url.endsWith('/auth/email/verify') && !verifyOk
        ? 401
        : url.endsWith('/auth/email/request')
          ? 202
          : 200,
    headers: new Headers(),
    json: async () =>
      url.endsWith('/auth/methods')
        ? { password: true, google: false, emailCode: true }
        : url.endsWith('/auth/email/verify')
          ? verifyOk
            ? {
                account: {
                  id: 'buyer',
                  loginName: 'buyer@gmail.com',
                  displayName: 'Buyer',
                  role: 'participant'
                },
                csrfToken: 'csrf'
              }
            : { code: 'INVALID_CODE' }
          : { accepted: true }
  }))
  vi.stubGlobal('fetch', mock)
  return mock
}

beforeEach(() => {
  vi.mocked(useLocale).mockReturnValue('zh-CN')
  useAuthStore.setState({ status: 'anonymous', view: null, error: null })
  stubMethods(false, false)
  replace.mockReset()
})

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
  vi.unstubAllGlobals()
  vi.mocked(useLocale).mockReturnValue('zh-CN')
})

describe('registration entry and links', () => {
  it('exposes registration from the header, login dialog, and login page', async () => {
    render(
      <>
        <TopNav />
        <LoginPage />
      </>
    )
    expect(
      within(screen.getByRole('banner')).getByRole('link', { name: 'register' })
    ).toHaveAttribute('href', '/register')
    expect(
      within(document.querySelector('section')!).getByRole('link', { name: 'register' })
    ).toHaveAttribute('href', '/register')
    await screen.findByText('googleUnavailable')
    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'login' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('link', { name: 'register' })).toHaveAttribute(
      'href',
      '/register?returnTo=%2F'
    )
    await within(dialog).findByText('googleUnavailable')
  })

  it('renders a stable header sign-up link before client location is available', () => {
    window.history.replaceState({}, '', '/zh-CN/login?returnTo=%2Forders')
    const markup = renderToString(<TopNav />)
    expect(markup).toContain('href="/register"')
    expect(markup).not.toContain('href="/register?returnTo=')
  })

  it('updates the header sign-up target when only the login query changes', () => {
    window.history.replaceState({}, '', '/zh-CN/login?returnTo=%2Forders')
    const view = render(<TopNav />)
    const headerLink = () =>
      within(screen.getByRole('banner')).getByRole('link', { name: 'register' })
    expect(headerLink()).toHaveAttribute('href', '/register?returnTo=%2Forders')
    window.history.replaceState({}, '', '/zh-CN/login?returnTo=%2Fcart')
    view.rerender(<TopNav />)
    expect(headerLink()).toHaveAttribute('href', '/register?returnTo=%2Fcart')
  })

  it('shows an honest registration page while both providers are unavailable', async () => {
    render(<RegisterPage />)
    expect(screen.getByRole('heading', { name: 'register' })).toBeInTheDocument()
    expect(await screen.findByText('googleUnavailable')).toBeInTheDocument()
    expect(screen.getByText('emailCodeUnavailable')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'googleSignIn' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'login' })).toHaveAttribute('href', '/login')
    expect(zhMessages.nav.register).toBe('注册')
    expect(enMessages.nav.register).toBe('Sign up')
  })

  it('offers the existing registration methods when the backend enables them', async () => {
    stubMethods(true, true)
    render(<RegisterPage />)
    expect(await screen.findByRole('button', { name: 'googleSignIn' })).toBeEnabled()
    expect(screen.getByLabelText('emailAddress')).toBeInTheDocument()
  })

  it.each([
    [
      '/zh-CN/login?returnTo=%2Forders%3Fpage%3D2%23items',
      '/register?returnTo=%2Forders%3Fpage%3D2%23items'
    ],
    ['/en/login?returnTo=%2Fen%2Forders%3Fpage%3D2', '/register?returnTo=%2Forders%3Fpage%3D2'],
    ['/zh-CN/login?returnTo=%2F%2Fevil.example', '/register?returnTo=%2Fme']
  ])('login registration links retain only a safe return target from %s', async (url, href) => {
    window.history.replaceState({}, '', url)
    render(
      <>
        <TopNav />
        <LoginPage />
      </>
    )
    expect(
      within(screen.getByRole('banner')).getByRole('link', { name: 'register' })
    ).toHaveAttribute('href', href)
    expect(
      within(document.querySelector('section')!).getByRole('link', { name: 'register' })
    ).toHaveAttribute('href', href)
    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'login' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('link', { name: 'register' })).toHaveAttribute('href', href)
    await within(dialog).findByText('googleUnavailable')
  })

  it.each([
    [
      '/zh-CN/register?returnTo=%2Forders%3Fpage%3D2%23items',
      '/login?returnTo=%2Forders%3Fpage%3D2%23items'
    ],
    ['/en/register?returnTo=%2Fen%2Forders%3Fpage%3D2', '/login?returnTo=%2Forders%3Fpage%3D2'],
    ['/zh-CN/register?returnTo=https%3A%2F%2Fevil.example', '/login?returnTo=%2Fme']
  ])('registration sign-in link retains only a safe return target from %s', async (url, href) => {
    window.history.replaceState({}, '', url)
    render(<RegisterPage />)
    expect(screen.getByRole('link', { name: 'login' })).toHaveAttribute('href', href)
    await screen.findByText('googleUnavailable')
  })

  it('keeps the current URL through the nav dialog registration link', async () => {
    window.history.replaceState({}, '', '/zh-CN/products?sort=price#results')
    render(<TopNav />)
    fireEvent.click(screen.getByRole('button', { name: 'login' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('link', { name: 'register' })).toHaveAttribute(
      'href',
      '/register?returnTo=%2Fproducts%3Fsort%3Dprice%23results'
    )
    await within(dialog).findByText('googleUnavailable')
  })

  it('returns to the protected action after email-code registration', async () => {
    window.history.replaceState({}, '', '/zh-CN/register?returnTo=%2Forders%3Fpage%3D2')
    stubMethods(false, true)
    render(<RegisterPage />)
    fireEvent.change(await screen.findByLabelText('emailAddress'), {
      target: { value: 'new@gmail.com' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'requestEmailCode' }))
    fireEvent.change(await screen.findByLabelText('verificationCode'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'verifyEmailCode' }))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/orders?page=2'))
  })

  it('falls back to the profile for an unsafe registration return target', async () => {
    window.history.replaceState({}, '', '/zh-CN/register?returnTo=%2F%2Fevil.example')
    stubMethods(false, true)
    render(<RegisterPage />)
    fireEvent.change(await screen.findByLabelText('emailAddress'), {
      target: { value: 'new@gmail.com' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'requestEmailCode' }))
    fireEvent.change(await screen.findByLabelText('verificationCode'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'verifyEmailCode' }))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/me'))
  })

  it('sends the same safe locale path to Google on registration', async () => {
    window.history.replaceState({}, '', '/en/register?returnTo=%2Fen%2Forders%3Fpage%3D2')
    vi.mocked(useLocale).mockReturnValue('en')
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
      ok: !url.endsWith('/auth/google/start'),
      status: url.endsWith('/auth/google/start') ? 503 : 200,
      headers: new Headers(),
      json: async () =>
        url.endsWith('/auth/methods')
          ? { password: true, google: true, emailCode: false }
          : { code: 'GOOGLE_UNAVAILABLE' }
    }))
    vi.stubGlobal('fetch', fetchMock)
    render(<RegisterPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'googleSignIn' }))
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/google/start',
        expect.objectContaining({ body: JSON.stringify({ returnTo: '/en/orders?page=2' }) })
      )
    )
  })

  it('keeps a plus sign in a safe search query for Google registration', async () => {
    window.history.replaceState({}, '', '/en/register?returnTo=%2Fen%2Fexplore%3Fq%3Dfoo%2Bbar')
    vi.mocked(useLocale).mockReturnValue('en')
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
      ok: !url.endsWith('/auth/google/start'),
      status: url.endsWith('/auth/google/start') ? 503 : 200,
      headers: new Headers(),
      json: async () =>
        url.endsWith('/auth/methods')
          ? { password: true, google: true, emailCode: false }
          : { code: 'GOOGLE_UNAVAILABLE' }
    }))
    vi.stubGlobal('fetch', fetchMock)
    render(<RegisterPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'googleSignIn' }))
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/google/start',
        expect.objectContaining({ body: JSON.stringify({ returnTo: '/en/explore?q=foo+bar' }) })
      )
    )
  })
})

describe('identity redirect sanitization', () => {
  async function verifyEmail(returnTo?: string) {
    stubEmailVerify()
    render(<IdentityOptions returnTo={returnTo} />)
    fireEvent.change(await screen.findByLabelText('emailAddress'), {
      target: { value: 'user@gmail.com' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'requestEmailCode' }))
    fireEvent.change(await screen.findByLabelText('verificationCode'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'verifyEmailCode' }))
    await waitFor(() => expect(replace).toHaveBeenCalledOnce())
    return replace.mock.lastCall?.[0]
  }

  it.each([
    ['/dashboard', '/dashboard'],
    ['/en/dashboard', '/dashboard'],
    ['/zh-CN/dashboard?tab=profile#details', '/dashboard?tab=profile#details'],
    ['/zh/dashboard?tab=profile', '/zh/dashboard?tab=profile'],
    ['/enterprise', '/enterprise'],
    ['/en', '/'],
    ['/en//example.com', '/me'],
    ['//example.com', '/me'],
    ['https://example.com', '/me'],
    ['/en/\\example.com', '/me'],
    ['/en/%2F%2Fexample.com', '/me'],
    ['/en/%5cexample.com', '/me'],
    ['/en/%252f%252fexample.com', '/me'],
    ['/en/%2e%2e//example.com', '/me'],
    ['/en/%0aexample.com', '/me'],
    ['/en/../dashboard', '/me'],
    ['/en/en/dashboard', '/me'],
    ['/en/dashboard\u000a', '/me'],
    ['', '/me'],
    ['dashboard', '/me']
  ])('navigates safely from %j to %j', async (returnTo, expected) => {
    expect(await verifyEmail(returnTo)).toBe(expected)
  })

  it('uses the profile fallback when no returnTo is supplied', async () => {
    expect(await verifyEmail()).toBe('/me')
  })
})

describe('password login returnTo handling', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () =>
          url.endsWith('/auth/methods')
            ? { password: true, google: false, emailCode: false }
            : {
                account: {
                  id: 'buyer',
                  loginName: 'buyer',
                  displayName: 'Buyer',
                  role: 'participant'
                },
                csrfToken: 'csrf'
              }
      }))
    )
  })

  async function signIn(returnTo?: string) {
    const query = returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`
    window.history.replaceState({}, '', `/zh-CN/login${query}`)
    render(<LoginPage />)
    await screen.findByText('googleUnavailable')
    fireEvent.click(screen.getByRole('button', { name: 'passwordLogin' }))
    fireEvent.change(screen.getByLabelText('loginName'), { target: { value: 'buyer' } })
    fireEvent.change(screen.getByLabelText('password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'login' }))
    await waitFor(() => expect(replace).toHaveBeenCalledOnce())
    return replace.mock.lastCall?.[0]
  }

  it.each([
    [undefined, '/'],
    ['/dashboard', '/dashboard'],
    ['/en/dashboard?tab=profile#details', '/dashboard?tab=profile#details'],
    ['/zh-CN/me', '/me'],
    ['/enterprise', '/enterprise'],
    ['/en//example.com', '/'],
    ['//example.com', '/'],
    ['https://example.com', '/'],
    ['javascript:alert(1)', '/'],
    ['/en/\\example.com', '/'],
    ['/en/%2F%2Fexample.com', '/'],
    ['/en/%252F%252Fexample.com', '/'],
    ['/en/%2e%2e//example.com', '/'],
    ['/en/dashboard\n', '/'],
    ['', '/']
  ])('password login sends %j only to safe destination %j', async (returnTo, expected) => {
    expect(await signIn(returnTo)).toBe(expected)
  })

  it('does not redirect when password authentication fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => ({
        ok: !url.endsWith('/auth/login'),
        status: url.endsWith('/auth/login') ? 401 : 200,
        headers: new Headers(),
        json: async () =>
          url.endsWith('/auth/login')
            ? { code: 'INVALID_CREDENTIALS' }
            : { password: true, google: false, emailCode: false }
      }))
    )
    window.history.replaceState({}, '', '/zh-CN/login?returnTo=%2F%2Fevil.example')
    render(<LoginPage />)
    await screen.findByText('googleUnavailable')
    fireEvent.click(screen.getByRole('button', { name: 'passwordLogin' }))
    fireEvent.change(screen.getByLabelText('loginName'), { target: { value: 'buyer' } })
    fireEvent.change(screen.getByLabelText('password'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'login' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('账号或验证码不正确')
    expect(replace).not.toHaveBeenCalled()
  })
})

describe('TopNav email login returnTo handling', () => {
  async function verifyInNav(currentUrl: string) {
    window.history.replaceState({}, '', currentUrl)
    stubEmailVerify()
    render(<TopNav />)
    fireEvent.click(screen.getByRole('button', { name: 'login' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'emailCodeLogin' }))
    fireEvent.change(await within(dialog).findByLabelText('emailAddress'), {
      target: { value: 'buyer@gmail.com' }
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'requestEmailCode' }))
    fireEvent.change(await within(dialog).findByLabelText('verificationCode'), {
      target: { value: '123456' }
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'verifyEmailCode' }))
    await waitFor(() => expect(replace).toHaveBeenCalledOnce())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(useAuthStore.getState().status).toBe('authenticated')
    return replace.mock.lastCall?.[0]
  }

  it.each([
    ['/products', '/products'],
    ['/products?category=art&page=2', '/products?category=art&page=2'],
    ['/products?sort=price#results', '/products?sort=price#results'],
    ['/login?returnTo=%2Fdashboard', '/dashboard'],
    ['/en/login?returnTo=%2Forders%3Fpage%3D2', '/orders?page=2'],
    [
      '/login?returnTo=%2Fproducts%3Fq%3Dhello%2520world%26page%3D2',
      '/products?q=hello%20world&page=2'
    ],
    ['/zh-CN/login?returnTo=%2Fdashboard%23results', '/dashboard#results'],
    ['/login?returnTo=%2Fenterprise', '/enterprise'],
    ['/login', '/me'],
    ['/login?returnTo=https://evil.com', '/me'],
    ['/login?returnTo=%2F%2Fevil.com', '/me'],
    ['/en/login?returnTo=%2Fen%2F%2Fevil.com', '/me'],
    ['/login?returnTo=%2Flogin%3FreturnTo%3D%2Fdashboard', '/me'],
    ['/login?returnTo=%2Flogin%2F', '/me']
  ])('nav email login from %j redirects to %j', async (currentUrl, expected) => {
    expect(await verifyInNav(currentUrl)).toBe(expected)
  })

  it('keeps the dialog open after a rejected email code', async () => {
    window.history.replaceState({}, '', '/products?sort=price#results')
    stubEmailVerify(false)
    render(<TopNav />)
    fireEvent.click(screen.getByRole('button', { name: 'login' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'emailCodeLogin' }))
    fireEvent.change(await within(dialog).findByLabelText('emailAddress'), {
      target: { value: 'buyer@gmail.com' }
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'requestEmailCode' }))
    fireEvent.change(await within(dialog).findByLabelText('verificationCode'), {
      target: { value: '123456' }
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'verifyEmailCode' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('验证码不正确')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()
  })

  it('keeps the existing pathname-only Google start payload', async () => {
    window.history.replaceState({}, '', '/products?sort=price#results')
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
      ok: !url.endsWith('/auth/google/start'),
      status: url.endsWith('/auth/google/start') ? 503 : 200,
      headers: new Headers(),
      json: async () =>
        url.endsWith('/auth/methods')
          ? { password: true, google: true, emailCode: true }
          : { code: 'GOOGLE_UNAVAILABLE' }
    }))
    vi.stubGlobal('fetch', fetchMock)
    render(<TopNav />)
    fireEvent.click(screen.getByRole('button', { name: 'login' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: 'googleSignIn' }))
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/google/start',
        expect.objectContaining({ body: JSON.stringify({ returnTo: '/products' }) })
      )
    )
  })
})
