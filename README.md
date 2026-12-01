# Bazaar Web3

**English** | [简体中文](README.cn.md)

A curated peer-to-peer marketplace for **pre-owned physical goods** and **digital content**, built with Next.js 14, NestJS/Fastify, Prisma, and PostgreSQL.

Bazaar Web3 pairs a bilingual marketplace experience with **structured product commitments**, **immutable order snapshots**, **end-to-end fulfillment & dispute resolution**, and an **optional Web3 testnet escrow & private file delivery** track.

---

## Key Highlights

- **Dual-Format Marketplace (Physical & Digital)**
  Curated browsing, search, category/type/currency filtering, pagination, multi-currency reference price sorting backed by live FX snapshots, seller storefronts, and full `en` / `zh-CN` localization.
- **Structured Product Commitments & Trust Review**
  Sellers declare structured condition, defect, delivery, and licensing commitments when publishing. Every order freezes an immutable snapshot of listing facts, commitments, and media at checkout. Community reporting, admin review pauses, edit freezes on listings under review, and idempotent affected-order resolution protect active trades.
- **Complete Trade, Fulfillment & Dispute Lifecycle**
  Single-item purchase and atomic 2–5 item cross-seller cart checkout, strict 30-minute payment timeout with automatic inventory release, physical/digital & staged delivery, buyer acceptance, structured disputes with seller counteroffers, direct admin adjudication (refund or release), and verified post-order seller ratings.
- **Flexible Account & Identity Security**
  Password sign-in, configurable Google OAuth (Gmail), local dev email-code registration and sign-in, explicit identity linking, session rotation & revocation, CSRF/Origin enforcement, and buyer/seller/admin roles.
- **Web3 Testnet Escrow & Private Digital Delivery *(Experimental, Disabled by Default)***
  Optional Sepolia testnet smart-contract escrow (BZTEST test token) for single-item digital file trades, featuring independent wallet identity binding, dual-RPC finalized state verification, isolated private file uploads scanned by ClamAV, and short-lived capability downloads.
- **Transactional & Operational Reliability**
  PostgreSQL-backed ACID transactions, idempotent order commands, least-privilege runtime database roles, append-only migrations, hot/cold object storage archival (Garage), and automated full-stack Chromium E2E acceptance in [CI](.github/workflows/ci.yml).

---

## Feature Matrix

| Area | Current Capabilities |
|---|---|
| **Accounts & Auth** | Preset password login, configurable Google Gmail sign-in/sign-up, local dev email-code sign-in/sign-up, explicit identity linking, session rotation/revocation, CSRF & Origin protection, buyer/seller/admin roles |
| **Listings & Catalog** | Curated storefront UI; publish, edit, withdraw/republish, and filter (`published` / `withdrawn` / `all`); search, pagination, and multi-currency reference price sorting; structured physical & digital commitments, reporting, and admin review queue |
| **Orders & Checkout** | Single-item purchase and atomic 2–5 item cross-seller cart checkout; immutable order, commitment, and media snapshots; simulated payment & balances; 30-minute payment timeout & stock release; review-triggered trade pause & idempotent resolution |
| **Fulfillment & Disputes** | Physical/digital delivery, staged/partial delivery, buyer acceptance, issue reporting, refund requests, seller counteroffers, admin adjudication (refund/release), and physical stock restoration |
| **Reviews** | Verified buyer-to-seller ratings after order completion and public seller scorecards |
| **Web3 Testnet *(Opt-in)*** | Feature-flagged Sepolia / BZTEST order escrow, wallet binding & re-authentication, dual-RPC finalized verification, ClamAV-scanned private file delivery, and on-chain dispute guidance (see [Backend](backend/README.md) & [Contracts](contracts/README.md)) |

---

## Current Stage & Boundaries

Bazaar Web3 is currently at the **Internal Alpha / V2** stage, with **Web3 Testnet Escrow** merged behind a default-off feature flag:

- **Source of truth**: Accounts, listings, orders, settlements, and reviews are persisted in PostgreSQL. Favorites are stored locally in the browser and validated against public listings; carts are scoped per account in the current browser session.
- **Payments & balances**: Alpha marketplace transactions use **simulated payments and simulated balances**—real-money payment rails are not integrated.
- **Media & archival**: Listing images use local dual-instance Garage object storage, with completed order snapshots archived to cold storage by completion time.
- **Auth & messaging limits**: Google OAuth requires environment credentials; email-code registration/login uses a local development inbox (production email delivery is not yet wired, and endpoints default to unavailable). Notifications and real-time chat are not yet open.
- **Commitment rollout**: Legacy listings without structured commitments remain browsable but cannot be purchased; publish validation defaults to `compat` (see [Backend README](backend/README.md) for switching to `enforce`).
- **Web3 scope**: The testnet escrow and private-file delivery path is **disabled by default** and scoped strictly to Sepolia test assets (`BZTEST`). It is separate from Alpha simulated orders and is **not approved for real funds or public production deployment**.

---

## Quick Start

**Prerequisites**: Node.js `>=22.12`, npm `10.9.8`, Docker Engine & Compose (accessible by the current user or via passwordless `sudo docker`).

### Option 1: Host Development (Persistent Dev Database)

If your host environment (`backend/.env`, `backend/.tmp/i7-migrate.env`, and `npm ci` in both packages) is already prepared:

```bash
./start.sh
```

`start.sh` initializes missing local secrets, starts PostgreSQL and hot/cold Garage containers, builds the backend, deploys migrations, launches the archive worker, API, and frontend in the background, and verifies health, explore, and search endpoints. Logs are written to `.tmp/start.log`.

- `./stop.sh`: stops the frontend, backend, and archive worker started by `./start.sh` (keeps PostgreSQL and Garage running).
- `./down.sh`: runs `stop.sh` and stops dev PostgreSQL and Garage containers while preserving named volumes and credentials (leaves `postgres-test` untouched).

### Option 2: Full Containerized Alpha Stack

To run an isolated full Compose stack with its own database volume:

```bash
bash infra/scripts/init-secrets.sh
node infra/scripts/bootstrap-garage.mjs
docker compose -f infra/compose.alpha.yaml up -d --build --wait
```

Open `http://localhost:3000/en` or `http://localhost:3000/zh-CN`.
Account provisioning and V2 sample data instructions are documented in [Infra README](infra/README.md) and [Backend README](backend/README.md). Stop with `docker compose -f infra/compose.alpha.yaml down` (volumes are preserved by default).

---

## Verification & CI

The [CI workflow](.github/workflows/ci.yml) runs frontend checks (`verify`), backend build/lint/unit + ops script tests (`backend`), split PostgreSQL integration suites (`database-a` / `database-b`), isolated production-build Chromium journeys (`alpha`), and Web3/private-file suites (`web3`, `private-files`).

Run local checks:

```bash
# Frontend: typecheck, lint, Vitest, and production build
cd frontend
npm ci
npm run check:frontend

# Backend: Prisma generate, build, typecheck, lint, unit & ops tests
cd ../backend
npm ci
npm run check:backend
npm run test:ops

# Full-stack V2 Chromium E2E (requires Docker + Chromium)
cd ../frontend
npm run test:e2e:v2
```

---

## Project Structure & Documentation

- [Frontend README](frontend/README.md) — Next.js 14 pages, i18n catalogs, client state, and frontend scripts.
- [Backend README](backend/README.md) — NestJS/Fastify API, Prisma schema & roles, seeding, and integration suites.
- [Infrastructure README](infra/README.md) — Docker Compose stacks, Kubernetes manifests, backups, and HA notes.
- [OpenAPI Contract](backend/openapi/alpha.json) — Machine-readable API request/response schemas.
- [Contracts README](contracts/README.md) — Local testnet escrow smart contracts, Safe multisig guard, and Forge/mutation suites.
- [Contributing Guide](CONTRIBUTING.md) — Engineering scope, coding conventions, and acceptance commands.

> Note: `docs/` is a Git-ignored local workspace for planning documents and historical evidence snapshots.
