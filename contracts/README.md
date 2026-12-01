# Bazaar Local Testnet Escrow Contracts

[English](README.md) | [中文](README.cn.md)

Local candidate smart contracts for Bazaar Web3 testnet escrow. **Not yet deployed to Sepolia** — no real assets, production multisig, or public RPC acceptance is claimed here. Contract tests and backend signature-refusal checks are separate layers of evidence and do not substitute for each other.

- **Backend Integration**: [backend/README.md](../backend/README.md)

---

## Toolchain & Dependencies

- **Runtime**: Node.js >= 22.12, npm 10.9.8.
- **Compiler & Test Framework**: Foundry/Forge `1.5.0` and Anvil `1.5.0` (installed locally via npm without modifying global tools), Solidity `0.8.30`, EVM `Prague`.
- **Contract Libraries**: OpenZeppelin Contracts `5.4.0`, Safe Contracts `1.4.1` (pinned in `package-lock.json`).
- **Verified `solc` Bootstrap**: `scripts/bootstrap-solc.mjs` downloads the official Linux x86_64 Solidity binary, verifies its pinned SHA-256 before execution, and stores it in the ignored `.tools/` directory. Other platforms must supply a verified compiler explicitly.
- **Peer Dependency Policy**: `.npmrc` pins `legacy-peer-deps=true` scoped solely to `contracts/`. This package consumes Safe `1.4.1` Solidity sources only (without its unused ethers JS peer or solc JS CLI); signing uses `viem` and compilation uses verified native `solc`/Forge. Unused JS dependency graphs have been removed (`npm audit` reports zero alerts; historical dependency review evidence is preserved in `../docs/superpowers/handoffs/2026-11-16-independent-stage-review/historical-evidence/2026-11-09-t08-dependency-review.md`).

---

## Build, Vectors & Testing

`EscrowVectors.t.sol` consumes live backend-generated EIP-712 vectors rather than handwritten permits. Export vectors from `backend/` before running the Forge suite:

```bash
cd contracts
npm ci
npm run tools:solc
mkdir -p .tmp
npm run vectors:addresses

cd ../backend
npm run build
node scripts/with-web3-test-db.mjs node ../contracts/scripts/export-t04-vectors.mjs

cd ../contracts
npm test
npm run test:mutations
```

- **Vector Export**: Runs against the isolated `55435` test PostgreSQL with random business/security schemas, exercising real `PaymentIntentService` issuance, payout confirmation, and wallet binding (never reads `.env` or touches the dev DB). Ephemeral test keys stay in-process; `.tmp/t04-vectors.json` and `service-refusals.json` are local test artifacts only.
- **Mutation Testing**: `npm run test:mutations` injects 8 known regressions in an isolated `/tmp` copy to confirm the behavioral suite fails on each mutation. It verifies test sensitivity and does not replace a security audit.
- **Local Anvil Harness**: `backend/tests/helpers/local-escrow.mjs` launches local Anvil `1.5.0` (loopback only) with fresh Safe/guard and escrow fixtures for backend integration tests. Dual RPC proxies pointing at the same local Anvil do not prove independent RPC providers.

---

## Contracts & Protocol Rules

- **`BazaarTestToken` (`BZTEST`)**: 6-decimal fixed-supply ERC-20 minted once at construction — no further minting, transfer fees, rebasing, or upgradeability.
- **`BazaarEscrow`**: Non-upgradeable escrow bound to one token, an admin address, and an immutable arbitrator address (admin and arbitrator must be distinct). Funding fixes buyer, refund address, seller, token, amount, commitment hash, and inventory tuple; only the designated EOA may fund or revoke. Settlement and refund are mutually exclusive and pay only the fixed recipient. ERC-20 approval alone does not constitute payment.
- **EIP-712 Alignment**: `PaymentPermit` matches `backend/src/web3/payment-signer.ts` (domain `Bazaar Testnet Escrow`, version `1`, `chainId`, `verifyingContract`, identical `orderTermsHash` ABI tuple). `DeliveryPermit.deliveryVersion` is a `bytes32` commitment.
- **Inventory Generations**: Stable `stockId` starts at `generation = 0`, `previousOrderId = 0`. Only an undelivered refund permits a successor order at `generation + 1`; delivered refunds and settled orders cannot be resold, and old orders can never be re-funded or re-registered.

### Deadlines (EVM Block Time)

| Action | Rule |
|---|---|
| Funding | `1800s` from permit issuance (`now < deadline`) |
| First Delivery Registration | `259200s` (3 days) from funding (rejected at/after deadline) |
| Acceptance / Dispute | `604800s` (7 days) from first valid registration (dispute `<`, timeout settlement `>=`) |
| Multisig Resolution / Timeout Refund | `604800s` (7 days) from on-chain dispute (resolution `<`, timeout refund `>=`) |

Pausing blocks new funding only — it never blocks revocation, delivery, disputes, or existing exits. Deadlines do not auto-execute transactions. First delivery registration (`credentialId`, `deliveryVersion`, `manifestCommitment`) is permanent and never erased by refunds.

---

## Local Multisig & Guard

Test fixtures deploy real **Safe 1.4.1** singleton/proxy instances for two separate 2-of-3 multisigs (admin and arbitrator), with no payment/delivery signers among members, no setup delegatecall, no fallback handler, and no enabled modules.

- **`LockedSafeGuard`** blocks all Safe self-calls and delegatecalls, preventing owner/threshold/module/fallback/guard changes.
- This is a minimal local governance fixture, not an approved production key-recovery policy: member rotation is disabled under this guard, and if members are lost, open disputes fall back to the 7-day timeout refund while new orders require a fresh deployment. Real key custody, independence, and governance must be finalized before any public deployment.

---

## Verification Scope & Boundaries

- **Verified locally**: Cross-package `PaymentPermit` encoding, fund/revoke ordering races, fixed terms, cross-chain/cross-contract replay protection, inventory generations, strict deadline boundaries, permanent delivery registration, key rotation/revocation, pause/timeout exits, transfer-failure rollback, and balance/single-payout invariants.
- **Not verified here**: Public Sepolia deployment, independent production multisig governance, token distribution, dual-provider finalized indexing, real browser wallets, and full disaster recovery.
