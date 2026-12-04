import assert from 'node:assert/strict'
import { correlateOrderEvents } from './order-trace-correlation.mjs'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { chromium } from '../../frontend/node_modules/playwright/index.mjs'
import { sandbox, connect } from '../tests/helpers/database.mjs'
import { createApp } from '../dist/app.js'
import { readConfig } from '../dist/config.js'
import { grantRuntime } from './runtime-grants.mjs'
import { grantObserver } from './observer-grants.mjs'
import { buildV2SeedPlan, seedV2 } from './v2-seed.mjs'

const base = new URL('postgresql://bazaar_test_admin@127.0.0.1:55432/bazaar_test')
base.password = (await readFile(new URL('../../infra/.secrets/postgres_test_password', import.meta.url), 'utf8')).trim()
const port = Number(process.env.V2_E2E_PORT ?? 3941)
const origin = `http://127.0.0.1:${port}`
const resultsDirectory = resolve(process.env.E2E_RESULTS_DIR ?? new URL('../../frontend/e2e-results-v2', import.meta.url).pathname)
await rm(resultsDirectory, { recursive: true, force: true })
await mkdir(resultsDirectory, { recursive: true })

let db, admin, observer, app, frontend, browser, sellerContext, buyerContext, adminContext,
  reviewSellerContext
const suffix = randomUUID().replaceAll('-', '')
const runtimeRole = `v2_runtime_${suffix}`
const observerRole = `v2_observer_${suffix}`
const observeSchema = `v2_observe_${suffix}`
const requestLogs = []
const commandResponses = []
let observeSchemaCreated = false
let runtimeRoleCreated = false
let observerRoleCreated = false
let stage = 'setup'

const waitText = (page, value) => page.getByText(value, { exact: false }).first().waitFor({ state: 'visible', timeout: 15000 })

async function login(page, loginName, password) {
  await page.goto(`${origin}/zh-CN/login`)
  await page.getByLabel('登录名').fill(loginName)
  await page.getByLabel('密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).last().click()
  await page.getByRole('button', { name: /退出登录/ }).waitFor({ state: 'visible' })
}

async function observerRows(sql) {
  return observer.client.$queryRawUnsafe(sql)
}

async function assertListingLayout(page) {
  const layout = await page.locator('html').evaluate((element) => ({
    viewport: element.clientWidth,
    content: element.scrollWidth,
    text: element.querySelector('main')?.textContent ?? ''
  }))
  assert.ok(layout.content <= layout.viewport + 1, `Listing page overflows: ${layout.content} > ${layout.viewport}`)
  assert.doesNotMatch(layout.text, /\bNaN\b/, 'Listing page displays NaN')
}

function assertSortedByUsd(items) {
  const values = items.map((item) => item.priceUsd)
  assert.ok(values.every((value) => typeof value === 'string' && /^(0|[1-9]\d*)(\.\d+)?$/.test(value)))
  const scale = Math.max(...values.map((value) => value.split('.')[1]?.length ?? 0))
  const cents = values.map((value) => {
    const [whole, fraction = ''] = value.split('.')
    return BigInt(`${whole}${fraction.padEnd(scale, '0')}`)
  })
  for (let index = 1; index < cents.length; index++)
    assert.ok(cents[index - 1] <= cents[index], `USD sort decreases at item ${index + 1}`)
}

try {
  db = await sandbox(base)
  admin = await connect(base)
  const password = `V2-E2E-${randomUUID()}`
  const seeded = await seedV2(db.client, { password, seed: 'v2-e2e', fixtureRates: true })
  assert.equal(seeded.createdListings, 200)
  assert.equal(seeded.createdOrders, 60)
  const plan = buildV2SeedPlan({ seed: 'v2-e2e' })
  const seller = plan.accounts.find((account) => account.key === 'seller5')
  const buyer = plan.accounts.find((account) => account.key === 'buyer5')
  const adminAccount = plan.accounts.find((account) => account.key === 'admin')
  const target = await db.client.order.findFirstOrThrow({
    where: { status: 'pending_acceptance', sellerId: (await db.client.account.findUniqueOrThrow({ where: { loginName: seller.loginName } })).id, buyerId: (await db.client.account.findUniqueOrThrow({ where: { loginName: buyer.loginName } })).id },
    orderBy: { createdAt: 'asc' },
    include: { snapshot: true }
  })
  assert.equal(target.snapshot.type, 'physical')
  assert.ok(Number(target.snapshot.priceAmount) > 0)
  const baselineEvents = await db.client.orderEvent.count({ where: { orderId: target.id } })

  const runtimePassword = randomUUID()
  const observerPassword = randomUUID()
  await admin.client.$executeRawUnsafe(`CREATE ROLE "${runtimeRole}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${runtimePassword}'`)
  runtimeRoleCreated = true
  await admin.client.$executeRawUnsafe(`CREATE ROLE "${observerRole}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${observerPassword}'`)
  observerRoleCreated = true
  await admin.client.$executeRawUnsafe(`ALTER ROLE "${observerRole}" SET default_transaction_read_only = on`)
  await admin.client.$executeRawUnsafe(`ALTER ROLE "${observerRole}" SET statement_timeout = '5s'`)
  await admin.client.$executeRawUnsafe(`ALTER ROLE "${observerRole}" SET search_path = "${observeSchema}", pg_catalog`)
  await db.client.$executeRawUnsafe(`CREATE SCHEMA "${observeSchema}"`)
  observeSchemaCreated = true
  await grantRuntime(db.client, db.schema, runtimeRole)
  await grantObserver(db.client, db.schema, observeSchema, observerRole)

  const observerUrl = new URL(db.url)
  observerUrl.username = observerRole
  observerUrl.password = observerPassword
  observerUrl.searchParams.set('schema', observeSchema)
  observer = await connect(observerUrl)
  const runtimeUrl = new URL(db.url)
  runtimeUrl.username = runtimeRole
  runtimeUrl.password = runtimePassword
  app = await createApp(readConfig({ DATABASE_URL: runtimeUrl.toString(), APP_ORIGIN: origin, TRUSTED_PROXY_CIDRS: '127.0.0.1/32' }), false, { logRequest: (entry) => requestLogs.push(entry) })
  await app.listen(0, '127.0.0.1')
  const backendPort = app.getHttpServer().address().port
  const frontendDir = new URL('../../frontend/', import.meta.url)
  const distDir = `.next-e2e-v2-${suffix}`
  const tsconfigName = `tsconfig.e2e-v2-${suffix}.json`
  const baseTsconfig = JSON.parse(await readFile(new URL('tsconfig.json', frontendDir), 'utf8'))
  baseTsconfig.include = [...baseTsconfig.include, `${distDir}/types/**/*.ts`]
  await writeFile(
    new URL(tsconfigName, frontendDir),
    `${JSON.stringify(baseTsconfig, null, 2)}\n`,
    { flag: 'wx' }
  )
  const frontendEnv = {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_DIST_DIR: distDir,
    NEXT_TS_CONFIG: tsconfigName,
    BACKEND_ORIGIN: `http://127.0.0.1:${backendPort}`
  }
  execFileSync(process.execPath, ['node_modules/next/dist/bin/next', 'build'], {
    cwd: frontendDir,
    env: frontendEnv,
    stdio: 'pipe'
  })
  frontend = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: frontendDir,
    env: frontendEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  })
  let frontendOutput = ''
  for (const stream of [frontend.stdout, frontend.stderr]) stream.on('data', (chunk) => { frontendOutput = `${frontendOutput}${chunk}`.slice(-8000) })
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${origin}/zh-CN`, { signal: AbortSignal.timeout(1500) })).ok) break
    } catch {
      // Next.js may still be compiling.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  assert.equal((await fetch(`${origin}/zh-CN`)).ok, true, `Frontend did not start:\n${frontendOutput}`)

  browser = await chromium.launch({ headless: process.env.HEADED !== '1' })
  sellerContext = await browser.newContext({ recordVideo: { dir: resolve(resultsDirectory, 'video-seller') } })
  buyerContext = await browser.newContext({ recordVideo: { dir: resolve(resultsDirectory, 'video-buyer') } })
  adminContext = await browser.newContext({ recordVideo: { dir: resolve(resultsDirectory, 'video-admin') } })
  for (const context of [sellerContext, buyerContext, adminContext]) context.on('response', (response) => {
    const request = response.request()
    if (request.method() !== 'POST' ||
      !/^\/api\/(orders|admin\/disputes)(?:\/|$)/.test(new URL(response.url()).pathname)) return
    const commandKey = request.headers()['idempotency-key']
    if (commandKey) commandResponses.push({ commandKey, status: response.status(),
      httpAttemptId: request.headers()['x-request-id'],
      applicationRequestId: response.headers()['x-application-request-id'] })
  })
  await sellerContext.tracing.start({ screenshots: true, snapshots: true, sources: true })
  await buyerContext.tracing.start({ screenshots: true, snapshots: true, sources: true })
  await adminContext.tracing.start({ screenshots: true, snapshots: true, sources: true })
  const sellerPage = await sellerContext.newPage()
  const buyerPage = await buyerContext.newPage()
  const adminPage = await adminContext.newPage()
  const browserErrors = []
  const attachBrowserErrorListeners = (page) => {
    page.on('pageerror', (error) => browserErrors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error' && /hydration|did not match|text content does not match/i.test(message.text()))
        browserErrors.push(message.text())
    })
  }
  for (const page of [sellerPage, buyerPage, adminPage]) attachBrowserErrorListeners(page)

  stage = 'desktop and mobile listing search, filters, sort, and pagination'
  await buyerPage.goto(`${origin}/zh-CN/explore`)
  await waitText(buyerPage, '共 140 件商品')
  await buyerPage.getByLabel('关键词').fill('超长中文标题')
  await waitText(buyerPage, '共 1 件商品')
  assert.equal(new URL(buyerPage.url()).searchParams.get('keyword'), '超长中文标题')
  await buyerPage.reload()
  await waitText(buyerPage, '共 1 件商品')
  assert.equal(await buyerPage.getByLabel('关键词').inputValue(), '超长中文标题')
  await assertListingLayout(buyerPage)
  await buyerPage.screenshot({ path: resolve(resultsDirectory, 'long-title-desktop.png'), fullPage: true })
  await buyerPage.getByRole('button', { name: '重置筛选' }).click()
  await waitText(buyerPage, '共 140 件商品')
  await buyerPage.getByRole('combobox').first().click()
  await buyerPage.getByRole('option', { name: '数字资产' }).click()
  const digitalAssetCount = buildV2SeedPlan().listings.filter((listing) =>
    listing.publicationStatus === 'published' && listing.category === 'digital_assets').length
  await waitText(buyerPage, `共 ${digitalAssetCount} 件商品`)
  await buyerPage.getByRole('button', { name: '重置筛选' }).click()
  await waitText(buyerPage, '共 140 件商品')
  await buyerPage.getByTestId('sort-trigger').click()
  const firstPricePage = buyerPage.waitForResponse((response) =>
    response.url().endsWith('/api/listings/search') &&
    response.request().postDataJSON()?.sort === 'price_asc' &&
    response.request().postDataJSON()?.page === '1'
  )
  await buyerPage.getByTestId('sort-option-price_asc').click()
  const firstPriceResponse = await firstPricePage
  assert.equal(firstPriceResponse.status(), 200)
  const firstPriceResult = await firstPriceResponse.json()
  const quoteId = firstPriceResult.quote?.id
  assert.ok(quoteId)
  assert.equal(firstPriceResult.items.length, 10)
  await waitText(buyerPage, '第 1 / 14 页')
  const secondPricePage = buyerPage.waitForResponse((response) =>
    response.url().endsWith('/api/listings/search') &&
    response.request().postDataJSON()?.sort === 'price_asc' &&
    response.request().postDataJSON()?.page === '2'
  )
  await buyerPage.getByRole('button', { name: '下一页' }).click()
  const secondPriceResponse = await secondPricePage
  assert.equal(secondPriceResponse.status(), 200)
  assert.equal(secondPriceResponse.request().postDataJSON().quoteId, quoteId)
  const secondPriceResult = await secondPriceResponse.json()
  assert.equal(secondPriceResult.items.length, 10)
  assertSortedByUsd([...firstPriceResult.items, ...secondPriceResult.items])
  await assertListingLayout(buyerPage)
  await waitText(buyerPage, '第 2 / 14 页')
  const shareablePricePage = new URL(buyerPage.url())
  assert.equal(shareablePricePage.searchParams.get('sort'), 'price_asc')
  assert.equal(shareablePricePage.searchParams.get('page'), '2')
  assert.equal(shareablePricePage.searchParams.get('quoteId'), quoteId)
  await buyerPage.reload()
  await waitText(buyerPage, '第 2 / 14 页')
  await buyerPage.goBack()
  await waitText(buyerPage, '第 1 / 14 页')
  assert.equal(new URL(buyerPage.url()).searchParams.get('page'), null)
  await buyerPage.goForward()
  await waitText(buyerPage, '第 2 / 14 页')
  assert.equal(new URL(buyerPage.url()).searchParams.get('quoteId'), quoteId)
  const savedListing = buyerPage.locator('main section a[href*="/listing/"]').first()
  const savedHref = await savedListing.getAttribute('href')
  assert.ok(savedHref)
  await savedListing.click()
  await buyerPage.getByRole('button', { name: '收藏', exact: true }).click()
  await buyerPage.getByLabel('1 收藏').waitFor()
  await buyerPage.goto(`${origin}/zh-CN/favorites`)
  await buyerPage.getByRole('heading', { name: '我的收藏 (1)' }).waitFor()
  await buyerPage.locator(`main a[href="${savedHref}"]`).waitFor()
  await buyerPage.goto(`${origin}${savedHref}`)
  await buyerPage.getByRole('button', { name: '已收藏' }).click()
  await buyerPage.getByLabel('1 收藏').waitFor({ state: 'detached' })
  await buyerPage.goto(`${origin}/zh-CN/favorites`)
  await buyerPage.getByRole('heading', { name: '我的收藏 (0)' }).waitFor()
  await buyerPage.goto(`${origin}/zh-CN/explore`)
  await buyerPage.setViewportSize({ width: 390, height: 844 })
  await waitText(buyerPage, '共 140 件商品')
  await assertListingLayout(buyerPage)
  await buyerPage.screenshot({ path: resolve(resultsDirectory, 'explore-mobile.png'), fullPage: true })
  await buyerPage.goto(`${origin}/zh-CN/seller/${target.sellerId}`)
  await buyerPage.getByTestId('seller-reputation').getByText('评分 5.00 / 5', { exact: false }).waitFor()
  await assertListingLayout(buyerPage)
  await buyerPage.screenshot({ path: resolve(resultsDirectory, 'seller-reputation-mobile.png'), fullPage: true })

  for (const [availability, expectedStatus] of [
    ['refund_hold', '暂不可购买'],
    ['reserved', '暂不可购买'],
    ['sold', '已售出']
  ]) {
    const inventory = await db.client.physicalInventory.findFirst({
      where: { availability, inventoryListing: { publicationStatus: 'published' } },
      select: { listingId: true }
    }) ?? await db.client.digitalInventory.findFirstOrThrow({
      where: { availability, inventoryListing: { publicationStatus: 'published' } },
      select: { listingId: true }
    })
    await buyerPage.goto(`${origin}/zh-CN/listing/${inventory.listingId}`)
    await buyerPage.getByTestId('acceptance-listing-status').getByText(expectedStatus).waitFor()
    assert.equal(await buyerPage.getByRole('button', { name: '立即购买' }).isDisabled(), true)
  }

  stage = 'buyer dispute lifecycle'
  await login(buyerPage, buyer.loginName, password)
  await buyerPage.goto(`${origin}/zh-CN/me/orders/${target.id}`)
  await buyerPage.getByTestId('acceptance-order-status').getByText('待验收').waitFor()
  const balanceBefore = await buyerPage.getByTestId('simulated-balance').textContent()
  await buyerPage.getByLabel('问题描述').fill('V2 physical delivery dispute with a long multilingual explanation 🧪')
  await buyerPage.getByRole('button', { name: '报告问题' }).click()
  await buyerPage.getByTestId('acceptance-order-status').getByText('争议处理中').waitFor()
  await buyerPage.getByRole('button', { name: '申请退款' }).click()

  stage = 'seller counteroffer and admin resolution'
  await login(sellerPage, seller.loginName, password)
  await sellerPage.goto(`${origin}/zh-CN/me/orders/${target.id}`)
  await waitText(sellerPage, 'V2 physical delivery dispute')
  await sellerPage.getByLabel('卖家方案').fill('V2 seller offers a replacement and tracked return')
  await sellerPage.getByRole('button', { name: '提出解决方案' }).click()
  await waitText(sellerPage, 'V2 seller offers a replacement and tracked return')
  await login(adminPage, adminAccount.loginName, password)
  await adminPage.goto(`${origin}/zh-CN/admin/disputes`)
  await adminPage.locator(`main a[href$="/admin/disputes/${target.id}"]`).click()
  await waitText(adminPage, 'V2 seller offers a replacement and tracked return')
  await adminPage.getByRole('button', { name: '裁决退款给买家' }).click()
  await adminPage.getByTestId('admin-dispute-status').getByText('已退款', { exact: false }).waitFor()
  await adminPage.getByText('当前无待处理的买家退款申请。').waitFor()
  assert.equal(await adminPage.getByText('买家尚未请求退款。').count(), 0)
  await sellerPage.getByTestId('acceptance-order-status').getByText('已退款').waitFor()
  await buyerPage.getByTestId('acceptance-order-status').getByText('已退款').waitFor({ timeout: 20000 })
  await buyerPage.getByTestId('simulated-balance').evaluate((element, before) => new Promise((resolveWait, reject) => {
    const deadline = Date.now() + 15000
    const check = () => {
      if (element.textContent !== before) resolveWait(true)
      else if (Date.now() > deadline) reject(new Error('Buyer simulated balance did not update'))
      else setTimeout(check, 100)
    }
    check()
  }), balanceBefore)
  await adminPage.screenshot({ path: resolve(resultsDirectory, 'admin-refunded.png'), fullPage: true })
  await sellerPage.screenshot({ path: resolve(resultsDirectory, 'seller-refunded.png'), fullPage: true })
  await buyerPage.screenshot({ path: resolve(resultsDirectory, 'buyer-refunded.png'), fullPage: true })

  stage = 'observer verification'

  const counts = await observerRows(`SELECT (SELECT count(*)::int FROM listings) AS listings, (SELECT count(*)::int FROM orders) AS orders`)
  assert.deepEqual(counts, [{ listings: 200, orders: 60 }])
  const statusCounts = await observerRows(`SELECT status, count(*)::int AS count FROM orders GROUP BY status ORDER BY status`)
  assert.ok(statusCounts.some((row) => row.status === 'expired'), JSON.stringify(statusCounts))
  const reputation = await observerRows(`SELECT rating, count(*)::int AS count FROM seller_reviews GROUP BY rating ORDER BY rating`)
  assert.deepEqual(reputation.map((row) => row.rating), [1, 2, 3, 4, 5])
  const seededCheckouts = await observerRows(`SELECT checkout_id, count(*)::int AS lines, count(DISTINCT seller_id)::int AS sellers, count(DISTINCT buyer_id)::int AS buyers FROM orders WHERE checkout_id IS NOT NULL GROUP BY checkout_id`)
  assert.equal(seededCheckouts.length, 3)
  assert.ok(seededCheckouts.every((row) => row.lines === 3 && row.sellers === 3 && row.buyers === 1))
  const systemExpiryEvents = await observerRows(`SELECT count(*)::int AS count FROM order_events WHERE operation = 'expire' AND actor_id IS NULL`)
  assert.ok(systemExpiryEvents[0].count > 0, JSON.stringify(systemExpiryEvents))
  const inventory = await observerRows(`SELECT availability, count(*)::int AS count FROM physical_inventory GROUP BY availability ORDER BY availability`)
  assert.ok(inventory.length >= 2)
  const digitalInventory = await observerRows(`SELECT availability, count(*)::int AS count FROM digital_inventory GROUP BY availability ORDER BY availability`)
  assert.ok(digitalInventory.some((row) => row.availability === 'reserved'), JSON.stringify(digitalInventory))
  assert.ok(digitalInventory.some((row) => row.availability === 'sold'), JSON.stringify(digitalInventory))
  assert.ok(digitalInventory.some((row) => row.availability === 'refund_hold'), JSON.stringify(digitalInventory))
  const partialDeliveries = await observerRows(`SELECT count(*)::int AS orders FROM (SELECT order_id FROM deliveries GROUP BY order_id HAVING count(*) >= 2) parts`)
  assert.ok(partialDeliveries[0].orders >= 2)
  const pendingPhysical = await observerRows(`SELECT count(*)::int AS count FROM orders o JOIN physical_inventory i ON i.listing_id = o.listing_id JOIN inventory_reservations r ON r.order_id = o.id WHERE o.status = 'pending_payment' AND i.availability = 'reserved' AND i.active_order_id = o.id AND r.state = 'active'`)
  assert.ok(pendingPhysical[0].count > 0, JSON.stringify(pendingPhysical))
  const pendingSingleDigital = await observerRows(`SELECT count(*)::int AS count FROM orders o JOIN digital_inventory i ON i.listing_id = o.listing_id WHERE o.status = 'pending_payment' AND i.availability = 'reserved' AND i.active_order_id = o.id`)
  assert.ok(pendingSingleDigital[0].count > 0, JSON.stringify(pendingSingleDigital))
  const targetInventory = await observerRows(`SELECT availability, active_order_id FROM physical_inventory WHERE listing_id = '${target.listingId}'::uuid`)
  assert.deepEqual(targetInventory, [{ availability: 'refund_hold', active_order_id: target.id }])
  const targetReservation = await observerRows(`SELECT state, closed_at IS NOT NULL AS closed FROM inventory_reservations WHERE order_id = '${target.id}'::uuid`)
  assert.deepEqual(targetReservation, [{ state: 'refunded', closed: true }])
  const targetRefund = await observerRows(`SELECT status, requested_by, approved_by, resolved_by, approved_at IS NOT NULL AS approved FROM refunds WHERE order_id = '${target.id}'::uuid`)
  const adminId = (await db.client.account.findUniqueOrThrow({ where: { loginName: adminAccount.loginName } })).id
  assert.deepEqual(targetRefund, [{ status: 'approved', requested_by: target.buyerId, approved_by: null, resolved_by: adminId, approved: true }])
  const targetSettlements = await observerRows(`SELECT s.operation, s.amount = o.price_amount AS amount_matches, s.currency = o.currency AS currency_matches FROM settlements s JOIN order_snapshots o ON o.order_id = s.order_id WHERE s.order_id = '${target.id}'::uuid ORDER BY s.operation`)
  assert.deepEqual(targetSettlements, [
    { operation: 'payment', amount_matches: true, currency_matches: true },
    { operation: 'refund', amount_matches: true, currency_matches: true }
  ])
  const deliveryViewRows = await observerRows(`SELECT * FROM deliveries WHERE order_id = '${target.id}'::uuid LIMIT 1`)
  assert.equal(deliveryViewRows.length, 1)
  assert.equal('reference' in deliveryViewRows[0], false)
  assert.equal('access_code' in deliveryViewRows[0], false)
  const newEvents = await observerRows(`SELECT operation, request_id FROM order_events WHERE order_id = '${target.id}'::uuid ORDER BY created_at, id OFFSET ${baselineEvents}`)
  assert.deepEqual(newEvents.map((event) => event.operation), ['issue', 'request_refund', 'counteroffer', 'resolve_refund'])
  const correlatedCommands = correlateOrderEvents(newEvents, commandResponses, requestLogs)
  stage = 'multi-item cart browser checkout and observer audit'
  const cartListings = await Promise.all(plan.listings.slice(62, 64).map((spec) =>
    db.client.listing.findFirstOrThrow({ where: { title: spec.title } })))
  for (const listing of cartListings) {
    await buyerPage.goto(`${origin}/zh-CN/listing/${listing.id}`)
    await buyerPage.getByTestId('acceptance-listing-status').getByText('在售').waitFor()
    await buyerPage.getByRole('button', { name: '加入购物车' }).click()
  }
  await buyerPage.goto(`${origin}/zh-CN/cart`)
  await buyerPage.getByRole('heading', { name: '购物车' }).waitFor()
  assert.equal(await buyerPage.locator('main article').count(), 2)
  await buyerPage.getByLabel('收件人').fill('V2 Cart Buyer')
  await buyerPage.getByLabel('联系方式').fill('13800000000')
  await buyerPage.getByLabel('收货地址').fill('V2 Cart Shipping Address')
  await buyerPage.screenshot({ path: resolve(resultsDirectory, 'cart-mobile.png'), fullPage: true })
  await buyerPage.getByRole('button', { name: '一起下单' }).click()
  await buyerPage.getByRole('heading', { name: '本次购买的订单' }).waitFor()
  const checkoutId = buyerPage.url().split('/').at(-1)
  assert.match(checkoutId, /^[0-9a-f-]{36}$/)
  assert.equal(await buyerPage.locator('main article').count(), 2)
  await buyerPage.setViewportSize({ width: 1280, height: 900 })
  await assertListingLayout(buyerPage)
  await buyerPage.screenshot({ path: resolve(resultsDirectory, 'checkout-desktop.png'), fullPage: true })
  const checkoutRows = await observerRows(`SELECT o.id, o.status, o.buyer_id, o.seller_id, s.currency FROM orders o JOIN order_snapshots s ON s.order_id = o.id WHERE o.checkout_id = '${checkoutId}'::uuid`)
  assert.equal(checkoutRows.length, 2)
  assert.ok(checkoutRows.every((row) => row.status === 'pending_payment' && row.buyer_id === target.buyerId))
  assert.equal(new Set(checkoutRows.map((row) => row.seller_id)).size, 2)
  assert.equal(new Set(checkoutRows.map((row) => row.currency)).size, 2)
  const afterCart = await observerRows(`SELECT count(*)::int AS orders FROM orders`)
  assert.deepEqual(afterCart, [{ orders: 62 }])
  stage = 'three-role product source review with a paused open order'
  const reviewListing = cartListings[0]
  const reviewOrder = await db.client.order.findFirstOrThrow({ where: {
    checkoutId, listingId: reviewListing.id
  } })
  const reviewSeller = await db.client.account.findUniqueOrThrow({
    where: { id: reviewListing.sellerId }
  })
  await buyerPage.goto(`${origin}/zh-CN/listing/${reviewListing.id}`)
  await buyerPage.getByLabel('请说明具体疑点').fill('V2 source evidence needs platform review')
  await buyerPage.getByRole('button', { name: '提交举报，等待管理员处理' }).click()
  await buyerPage.waitForURL(/\/zh-CN\/explore/)
  assert.equal((await db.client.listing.findUniqueOrThrow({
    where: { id: reviewListing.id }
  })).reviewPending, true)
  await adminPage.goto(`${origin}/zh-CN/me`)
  const reviewCard = adminPage.locator('article').filter({ hasText: reviewListing.title })
  await reviewCard.getByLabel('复核理由').fill('Source complaint requires seller response')
  await reviewCard.getByRole('button', { name: '暂停商品并冻结未完成订单' }).click()
  await reviewCard.getByRole('button', { name: '允许继续展示' }).waitFor()
  await adminPage.screenshot({ path: resolve(resultsDirectory, 'admin-review-paused.png'),
    fullPage: true })
  assert.ok((await db.client.order.findUniqueOrThrow({
    where: { id: reviewOrder.id }
  })).transactionPausedAt)
  await buyerPage.goto(`${origin}/zh-CN/me/orders/${reviewOrder.id}`)
  await buyerPage.screenshot({ path: resolve(resultsDirectory, 'buyer-review-paused.png'),
    fullPage: true })
  reviewSellerContext = await browser.newContext({ recordVideo: {
    dir: resolve(resultsDirectory, 'video-review-seller')
  } })
  await reviewSellerContext.tracing.start({ screenshots: true, snapshots: true, sources: true })
  const reviewSellerPage = await reviewSellerContext.newPage()
  attachBrowserErrorListeners(reviewSellerPage)
  await login(reviewSellerPage, reviewSeller.loginName, password)
  await reviewSellerPage.goto(`${origin}/zh-CN/me`)
  await reviewSellerPage.getByLabel('来源说明').fill('Original material made by this seller')
  await reviewSellerPage.getByLabel('创作过程说明').fill('Created from independent source files')
  await reviewSellerPage.getByRole('button', { name: '提交来源资料' }).click()
  await waitText(reviewSellerPage, '来源资料已提交')
  await reviewSellerPage.screenshot({ path: resolve(resultsDirectory, 'seller-source-response.png'),
    fullPage: true })
  await adminPage.reload()
  await reviewCard.getByLabel('复核理由').fill('Source response recorded; listing may continue')
  await reviewCard.getByRole('button', { name: '允许继续展示' }).click()
  await reviewCard.waitFor({ state: 'detached' })
  assert.equal((await db.client.order.findUniqueOrThrow({
    where: { id: reviewOrder.id }
  })).transactionPausedAt, null)
  const reviewActions = (await db.client.listingReviewEvent.findMany({
    where: { listingId: reviewListing.id }, orderBy: { createdAt: 'asc' }
  })).map((row) => row.action)
  assert.deepEqual(reviewActions, ['report', 'pause', 'source_response', 'resume'])
  const reviewOrderEvents = (await db.client.orderEvent.findMany({
    where: { orderId: reviewOrder.id, operation: { in: ['listing_review_pause', 'listing_review_resume'] } }
  })).map((row) => row.operation).sort()
  assert.deepEqual(reviewOrderEvents, ['listing_review_pause', 'listing_review_resume'])
  await adminPage.screenshot({ path: resolve(resultsDirectory, 'admin-review-resolved.png'),
    fullPage: true })
  assert.deepEqual(browserErrors, [], 'Browser emitted runtime or hydration errors')
  await writeFile(resolve(resultsDirectory, 'acceptance-summary.json'), `${JSON.stringify({ result: 'passed', listings: counts[0].listings, seededOrders: counts[0].orders, ordersAfterCart: afterCart[0].orders, seededCheckouts, checkoutId, checkoutRows, statusCounts, reputation, partialDeliveries, inventory, digitalInventory, targetOrderId: target.id, targetInventory, targetReservation, targetRefund, targetSettlements, newEvents, correlatedCommands, reviewListingId: reviewListing.id, reviewOrderId: reviewOrder.id, reviewActions, reviewOrderEvents, reviewRequests: requestLogs.filter((entry) => entry.route.startsWith('/api/listings/') && /report|review|source-response/.test(entry.route)) }, null, 2)}\n`)
  console.log(`PASS: V2 business data and edge-case journey; artifacts: ${resultsDirectory}`)
} catch (error) {
  console.error(`V2 E2E failed at ${stage}`)
  console.error(error)
  process.exitCode = 1
} finally {
  await Promise.allSettled([
    sellerContext?.tracing.stop({ path: resolve(resultsDirectory, 'seller-trace.zip') }),
    buyerContext?.tracing.stop({ path: resolve(resultsDirectory, 'buyer-trace.zip') }),
    adminContext?.tracing.stop({ path: resolve(resultsDirectory, 'admin-trace.zip') }),
    reviewSellerContext?.tracing.stop({ path: resolve(resultsDirectory, 'review-seller-trace.zip') })
  ])
  await Promise.allSettled([sellerContext?.close(), buyerContext?.close(), adminContext?.close(),
    reviewSellerContext?.close()])
  await browser?.close()
  if (frontend?.pid && frontend.exitCode === null) {
    try {
      process.kill(-frontend.pid, 'SIGTERM')
    } catch {
      // The process may already have exited.
    }
  }
  await rm(new URL(`../../frontend/.next-e2e-v2-${suffix}`, import.meta.url), {
    recursive: true,
    force: true
  })
  await rm(new URL(`../../frontend/tsconfig.e2e-v2-${suffix}.json`, import.meta.url), {
    force: true
  })
  await app?.close()
  await observer?.onModuleDestroy()
  if (observeSchemaCreated && admin) await admin.client.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${observeSchema}" CASCADE`)
  if (db) await db.close()
  if (observerRoleCreated && admin) await admin.client.$executeRawUnsafe(`DROP ROLE IF EXISTS "${observerRole}"`)
  if (runtimeRoleCreated && admin) await admin.client.$executeRawUnsafe(`DROP ROLE IF EXISTS "${runtimeRole}"`)
  await admin?.onModuleDestroy()
}
