# Bazaar Backend

[English](README.md) | [中文](README.cn.md)

Standalone NestJS/Fastify + Prisma/PostgreSQL API service for Bazaar Web3. It handles authentication, listings, media storage, cart and single-item orders, simulated settlement, delivery, disputes/refunds, seller reviews, audit logs, and an opt-in Web3 testnet escrow subsystem (disabled by default).

- **API Contract**: [openapi/alpha.json](openapi/alpha.json)
- **Full-Stack Startup**: [Root README](../README.md)
- **Capacity & HA**: [CAPACITY.md](CAPACITY.md) · [STANDARDIZATION.md](STANDARDIZATION.md) · [infra/HA.md](../infra/HA.md)

---

## Quick Start

Requires **Node.js >= 22.12** and **npm 10.9.8**. For full-stack local development, prefer `./start.sh` from the repository root or `infra/compose.alpha.yaml`.

To run the API standalone against a prepared `bazaar_dev` PostgreSQL database (with separate migration credentials in `.tmp/i7-migrate.env` and least-privilege runtime credentials in `.env` — never use admin/migration roles for runtime):

```bash
npm ci
npm run build
env DATABASE_RUNTIME_ROLE=bazaar_runtime node --env-file-if-exists=.tmp/i7-migrate.env scripts/deploy-migrations.mjs
npm start
```

The service listens on `127.0.0.1:3001` by default. Container image build and rollback procedures are documented in local `docs/ops/api-deployment-runbook.md`.

---

## Configuration

### HTTP, Security & Health
- **Health Checks**: `POST /api/health/live` (process liveness) and `POST /api/health/ready` (database readiness; rejects read-only/standby sessions).
- **Request Security**: Browser requests must match `APP_ORIGIN` (default `http://localhost:3000`). Mutating requests require a valid session cookie and CSRF token. Every response includes `X-Request-Id`.
- **Rate Limiting & Proxy Trust**: Per-IP and per-account 1-minute rate limits are stored atomically in PostgreSQL (shared across instances); password hashing is capped at 2 concurrent operations per instance. `TRUSTED_PROXY_CIDRS` is off by default; Next.js `/api` rewrites do not sanitize `X-Forwarded-For` and must not be treated as a trusted proxy in production.

### Database & Resilience
- **Connection**: Provide `DATABASE_URL` or `DATABASE_URL_FILE` (mutually exclusive). Do not embed timeout parameters (`statement_timeout`, `options`, `connectionTimeoutMillis`, `query_timeout`) in the URL; timeouts are enforced by `src/database/database-policy.ts`.
- **Pool & Admission**:
  - `DB_POOL_MAX` (default `5`, range `1–100`; `10` per API instance is required for the 500 req/s HA failover profile in [CAPACITY.md](CAPACITY.md))
  - `DB_CONNECT_TIMEOUT_MS` (`3000`), `DB_IDLE_TIMEOUT_MS` (`10000`), `DB_STATEMENT_TIMEOUT_MS` (`3000`)
  - `API_MAX_IN_FLIGHT` (default `200`, range `1–10000`; returns `503 / OVERLOADED` with `retryable=true`)
- **Outage Handling**: Connection loss or read-only demotion returns `503 / DATABASE_UNAVAILABLE` (`retryable=true`) without leaking SQL or connection details. Write retries must reuse the original `Idempotency-Key`; idempotent replay passes through the synchronous commit barrier without creating duplicate orders.

### Authentication
- **Password**: Pre-provisioned accounts via `scripts/provision-accounts.mjs`.
- **Google OAuth**: Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET_FILE`, and register `${APP_ORIGIN}/api/auth/google/callback`. Identities bind by `sub` (never auto-merged by email).
- **Email Verification Codes**: 6-digit codes, 5-minute TTL, HMAC-SHA256 stored in PostgreSQL. Production currently has no mail sender (`EMAIL_UNAVAILABLE`). Local development via `./start.sh` supports a local dev inbox:
  ```bash
  node scripts/read-dev-email-code.mjs --email your.name@gmail.com --purpose register # or login | bind | wallet_reauth
  ```
- **Identity Audit**: Run `npm run auth:check-claims` before deployment or after identity migrations to verify `GmailClaim` consistency without exposing addresses or codes.

### Listings, Media & Pricing
- **Structured Commitments**: Controlled by `LISTING_COMMITMENT_POLICY`:
  - `compat` (default): Legacy clients omitting `commitment` can publish, but listings are marked `purchaseEligible=false` (`missing_commitment`) until completed.
  - `enforce`: Rejects new listings without a valid commitment (`INVALID_INPUT`). Roll back by switching back to `compat` and restarting.
  - Commitments are snapshotted into `OrderSnapshot` at checkout and immutable thereafter.
- **Media Storage (Dual Garage)**: Sellers upload to a `hot` Garage instance (validated by actual bytes). Completed order images archive to a `cold` instance after `ORDER_IMAGE_ARCHIVE_AFTER_DAYS` (default `90`, scan interval `ORDER_IMAGE_ARCHIVE_SCAN_SECONDS=60`) via `archive-worker` or `npm run archive:media` (`-- --loop`). Local dual-container Garage does not validate cross-AZ HA.
- **Pricing & Expiry**: Multi-currency sorting uses real Coinbase FX snapshots (1-hour TTL; set `NODE_USE_ENV_PROXY=1` on Node >= 22.21 if behind an HTTP proxy). Single-currency sorting compares raw amounts directly. Pending-payment Alpha orders older than 30 minutes are expired every minute (100/batch) to release reserved stock.

---

## Local Accounts and V2 Seed Data

Account provisioning and seeding require migration credentials (`.tmp/i7-migrate.env`) and only accept loopback PostgreSQL:

```bash
# Provision accounts from a 0600 JSON file: [{"loginName","displayName","password"}] (password 15–128 chars)
SEED_ACCOUNTS_FILE=.tmp/accounts.json node --env-file-if-exists=.tmp/i7-migrate.env scripts/provision-accounts.mjs

# Reset password (revokes existing sessions): {"loginName","password"}
SEED_ACCOUNTS_FILE=.tmp/reset.json node --env-file-if-exists=.tmp/i7-migrate.env scripts/provision-accounts.mjs --reset-password

# Seed V2 dataset (14 accounts, 200 listings, 60 orders, 3 cross-seller carts, reviews)
V2_SEED_PASSWORD=<private-password> npm run seed:v2
```

Legacy V2 data repair utilities (preview first, append `--apply` to commit):
- `node --env-file-if-exists=.tmp/i7-migrate.env scripts/repair-v2-categories.mjs`
- `node --env-file-if-exists=.tmp/i7-migrate.env scripts/repair-v2-unreserved-orders.mjs`

---

## Database Observation & Testing

### Read-Only Observer (`bazaar_observer`)
```bash
npm run db:observer:setup   # First-time local setup
npm run db:observer:grant   # Refresh 19 masked views after migrations
npm run db:psql             # Connects as read-only observer (pass -- runtime or -- migrate if needed)
```

### Core Verification
Start the isolated test database (`127.0.0.1:55432/bazaar_test`) from the repository root first:
```bash
sudo docker compose -f infra/compose.yaml --profile test up -d --wait postgres-test
```

Then run from `backend/`:
```bash
npm run check:backend                         # Build, typecheck, lint, unit tests
node scripts/with-test-db.mjs npm run test:db # PostgreSQL integration tests (isolated random schemas)
```

### Capacity & HA Verification
- `npm run test:capacity` / `npm run test:capacity:ha` — Load and synchronous primary/standby failover tests (see [CAPACITY.md](CAPACITY.md)).
- `npm run test:postgres-ha:auto` / `npm run test:postgres-ha:gateway` / `npm run test:watchdog:required` — Patroni automatic failover, dual DB proxy failover, and watchdog checks (see [infra/HA.md](../infra/HA.md)).

---

## Web3 Testnet Escrow (Opt-In)

Disabled by default. Enabling requires explicit configuration: `WEB3_ENABLED=1`, `WEB3_CHAIN_ID=11155111` (only tests allow `WEB3_PROFILE=local` / `31337`; mainnet is rejected), `WEB3_TOKEN_ADDRESS`, `WEB3_ESCROW_ADDRESS`, two independent RPCs (`WEB3_RPC_PRIMARY`, `WEB3_RPC_SECONDARY`), `WEB3_SECURITY_LEDGER_ID`, `WEB3_SECURITY_LEDGER_URL_FILE`, `WEB3_PAYMENT_SIGNER_FILE` (`0600`), and `WEB3_CHAIN_DEPLOYMENT_FILE`.

### Subsystems
| Subsystem | Key Endpoints / Entrypoints | Core Rules & Boundaries |
|---|---|---|
| **Wallet Identity & Payout** | `/api/auth/wallet/*`, `/api/web3/payout/confirm`, `/api/web3/payout/reconcile`, `/api/web3/listings/:id/price` | EOA-only dual-RPC verification; binding/unbinding and payout confirmation require independent re-auth (`password`, `google_oidc`, or `email_code`) and purpose-specific EIP-712 signatures; SIWE is login-only. |
| **Payment Intents & Indexer** | `/api/web3/orders`, `/api/web3/payment-intents/*`, `scripts/run-chain-indexer.mjs` | Single-item digital files priced in `BZTEST` (uint256 atomic units, max 6 decimals). Atomic stock reservation + immutable `TestnetOrderSnapshot` + EIP-712 `PaymentPermit`. Reconciliation requires finalized-block agreement; never trusts client-reported chain state. |
| **Private Files & Scanner** | `/api/web3/private-files/*`, `scripts/run-private-upload-gateway.mjs`, `scripts/run-file-check-worker.mjs`, `file-checker/` | Separate upload gateway (Bearer token, no cookies). Allows PDF/PNG/JPEG (`20 MB`) and ZIP (`500 MB`). Structural + ClamAV checks run in a networkless, read-only container (`4 GB` RAM no-swap, `2.2 GB` tmpfs, `1` CPU, `32` PIDs, `120s` wall; `checkConcurrency` 1–2). |
| **Independent Ledgers, Witness & Recovery** | `security-ledger/`, `publication-outbox/`, `scripts/provision-wallet-ledger.mjs`, `scripts/provision-private-ledger.mjs`, `scripts/initialize-ledger-witness.mjs`, `scripts/run-checkpoint-publisher.mjs`, `scripts/backup-web3-state.mjs`, `scripts/restore-web3-state.mjs` | Wallet and private-file lifecycle ledgers live outside business DB migrations/backups, protected by a persistent witness directory (`WEB3_SECURITY_WITNESS_DIR`) and Ed25519 signed checkpoints. Supports 90/180-day retention, AES-256-GCM backups (14-day TTL), isolated restore, and verified opening declarations. Note: `run-checkpoint-publisher.mjs` is a standalone custodian daemon that runs when `WEB3_PUBLICATION_CUSTODY_CONFIG_FILE` is set and `WEB3_ENABLED` is unset or `'1'`; set `WEB3_ENABLED=0` (any value other than `'1'`) to explicitly disable it (`PUBLICATION_DAEMON_DISABLED`). |

### Local Web3 Verification
Uses a dedicated disposable PostgreSQL instance (`bazaar-web3-web3-local`, port `55435`) and never touches the `5432` dev database:

```bash
# Build scanner image (required for private-file/full E2E)
sudo docker build -t bazaar-web3-private-check:t05 file-checker

# Core Web3 foundation & integration suites
node scripts/with-web3-test-db.mjs node --test tests/web3-foundation.integration.mjs
node scripts/with-web3-test-db.mjs node --test --test-concurrency=1 tests/payment-intent.integration.mjs

# Full local browser E2E (real API, PG, Garage, Docker checker, local Anvil)
npm run test:e2e:web3:full

# Recovery publication & service suites
npm run test:recovery:publication
npm run test:recovery:services
```

### Protected Recovery & Request Telemetry Notes
- **Protected two-phase recovery**: When signed wallet checkpoints are configured, the legacy `--confirm-isolated-restore` entry point is rejected. Run `--prepare-authorized-restore BACKUP_UUID PLAN_FILE UNSIGNED_FILE` first; after the custodian reviews and issues a one-shot epoch-transition grant (max 300s TTL), run `--complete-authorized-restore RUN_UUID PLAN_FILE GRANT_FILE`. `WEB3_EPOCH_RESTORE_CONFIG_FILE` holds restore-readable binding metadata (no custody private key); consumption proofs are obtained over inherited `fd 3` from a distinct-UID custodian process.
- **Request tracing vs. command idempotency**: The backend always generates a fresh UUID v4 for `X-Application-Request-Id` / `X-Request-Id` independent of `Idempotency-Key`. The Next.js `/api` route handler overwrites `X-Forwarded-For` to `127.0.0.1` and attaches a proxy UUID; `./start.sh` and browser fixtures explicitly set `TRUSTED_PROXY_CIDRS=127.0.0.1/32` while other deployments default to untrusted (`proxyRequestId: null`).

> **Stage Boundary**: Web3 escrow is verified in local isolated environments only. Public Sepolia deployment, real external RPC/wallet extensions, independent off-host custody, and full RPO/RTO (`targetsMet=false`) remain pending. Historical local evidence bundles are preserved in local `docs/superpowers/handoffs/` (for example `docs/superpowers/handoffs/2026-11-16-independent-stage-review/historical-evidence/`).

---

## Directory Layout

- `src/` — NestJS modules, controllers, domain services, policies, and Web3 implementation
- `prisma/migrations/` — Append-only business database migrations (never rewrite applied migrations)
- `security-ledger/` & `publication-outbox/` — Standalone SQL schemas for independent Web3 security ledgers
- `file-checker/` — Isolated scanner container and control fixtures ([file-checker/control/README.md](file-checker/control/README.md))
- `openapi/` — Tracked OpenAPI contract (`alpha.json`)
- `scripts/` — Migration, seeding, observer, backup/restore, capacity, and HA runner scripts
- `tests/` — Unit (`*.test.mjs`) and PostgreSQL integration (`*.integration.mjs`) tests
