# Bazaar Frontend

[English](README.md) | [中文](README.cn.md)

Next.js 14 + React 18 + TypeScript web application for Bazaar Web3. All business data (accounts, listings, orders, reviews) is served from PostgreSQL through the standalone backend via the same-origin `/api` proxy (POST-only business API). When API calls fail, pages surface the error rather than falling back to demo data.

- **Full-Stack Startup**: [Root README](../README.md)
- **API Contract**: [backend/openapi/alpha.json](../backend/openapi/alpha.json)

---

## Routes & Capabilities

All routes are localized under `/zh-CN` and `/en`:

| Route | Capabilities |
|---|---|
| `/`, `/explore`, `/listing/[id]` | Curated marketplace, keyword/category filtering, multi-currency sorting, pagination, structured product commitments, pre-purchase confirmation, and listing reports |
| `/login`, `/register`, `/publish`, `/me` | Password / Google OAuth / email-code auth, SIWE wallet login, listing publishing & management, personal orders, and admin listing review queue |
| `/cart`, `/me/checkouts/[id]` | 2–5 item cross-seller cart and per-order checkout status |
| `/me/orders/[id]` | Payment, delivery, acceptance, disputes, refunds, reviews, and `settlementMode`-aware Web3 escrow panel |
| `/seller/[id]`, `/admin/disputes` | Public seller storefront (18/page, server `total`) & reputation; admin dispute resolution |
| `/wallet/reauth` | Dedicated locale-scoped completion page for Web3 wallet re-authentication |
| `/favorites`, `/notifications` | Browser-stored favorites verified against backend; notifications explicitly marked unavailable |

---

## Client State & Policies

- **Favorites**: Stored in `localStorage` and validated via `POST /api/listings/favorites/resolve` (delisted/invalid items are excluded). In-flight requests are deduplicated per ID set, capped at 100 IDs/batch and 2 concurrent batches (`src/lib/favorites-policy.ts`), and aborted when all subscribers unmount.
- **Cart**: Stored per account in `sessionStorage` with limits enforced in `src/lib/cart-policy.ts` (verified against backend OpenAPI by contract tests). Checkout creates orders atomically on the backend.
- **Order Polling & Idempotency**: Order detail pages poll live state only while authenticated and visible (`src/lib/refresh-policy.ts`), skipping overlapping polls and cancelling stale requests on navigation or session changes. Write commands retain server error codes, HTTP status, and `requestId`, and persist per-account `Idempotency-Key` entries in `sessionStorage` for safe retries without cross-account leakage.
- **Media & Commitments**: Listing cards render uploaded media with category placeholders on missing/failed images (no demo hide toggles). Legacy listings missing a structured commitment remain browsable but have purchase controls disabled based on backend eligibility fields. Chat is not connected and remains explicitly unavailable.

---

## Web3 Testnet UI (Opt-In)

Activated when the backend exposes `/api/web3/config` with `enabled=true`:

- **Listing Pricing**: `/publish` displays an optional `BZTEST` price field only for single-use digital files (positive decimal, up to 6 fractional digits; clearly labeled as a non-real-value test asset with no FX conversion).
- **Wallet Identity & Payout**: `/me` supports EOA connection, independent password/email/Google re-authentication (completing via `/wallet/reauth`), wallet binding/unbinding, and seller payout confirmation. Connecting a wallet does not authenticate a session; historical orders remain pinned to their original wallet.
- **Escrow Orders**: `/me/orders/[id]` switches by `settlementMode` to separate simulated and testnet escrow flows. The escrow panel tracks approval submission, approval confirmation, funding submission, funding confirmation, and backend finalized verification independently — never inferring payment failure from wallet rejection/timeout, and reconciling before retrying. Downloads, signed supplement versions, and dispute evidence use backend-authorized endpoints.

> **Stage Boundary**: Local browser flows (including real local API/PG/Garage/Docker checker/Anvil) are verified; real browser wallet extensions, Google OAuth production credentials, and public Sepolia verification remain pending. `viem` version is pinned to match `backend/`.

---

## Development

Requires **Node.js >= 22.12** and **npm 10.9.8**:

```bash
npm ci
npm run dev
```

- Opens at `http://localhost:3000/zh-CN`.
- Proxies `/api` to `BACKEND_ORIGIN` (default `http://127.0.0.1:3001`). The backend's `APP_ORIGIN` must match the browser origin. Each HTTP attempt generates an independent `X-Request-Id` UUID while explicit command retries reuse `Idempotency-Key`; the proxy rejects malformed `Connection` tokens (`400 INVALID_INPUT` from clients, `502 UNAVAILABLE` from upstreams) and passes normal application errors through.
- Login forms do not prefill credentials.
- Production build: `npm run build && npm run start`. **Stop `npm run dev` before building or running Alpha/V2 browser E2E** because both share `.next`.
- Code formatting: `npm run format`.

---

## Testing & Browser Acceptance

```bash
npm run check:frontend       # Typecheck, ESLint, Vitest unit/component tests, production build
npm run test:e2e:alpha       # Isolated PostgreSQL + Chromium Alpha journey
npm run test:e2e:v2          # Isolated 200-listing / 60-order V2 journey (artifacts in e2e-results-v2/)
npm run test:e2e:email       # Email-code registration & login flow (requires postgres-test)
npm run test:e2e:return-to   # Post-login returnTo redirect checks (mocked auth, no DB required)
```

### Web3 Browser E2E
These scripts use isolated build directories (`.next-t09` / `.next-t09-full`) separate from `.next`:

```bash
npm run test:e2e:web3              # Mocked API & EIP-1193 provider
npm run test:e2e:web3:local-chain  # Real local Anvil tx signing with mocked API
npm run test:e2e:web3:full         # Full local stack (real API, PG, Garage, Docker checker, Anvil)
```

Optional evidence output overrides: `T09_BROWSER_EVIDENCE_DIR` (for `web3` / `web3:local-chain`) and `T09_FULL_EVIDENCE_DIR` (for `web3:full`).
