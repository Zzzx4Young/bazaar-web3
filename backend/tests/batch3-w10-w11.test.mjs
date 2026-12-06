import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { WalletAuthService } from '../dist/auth/wallet-auth.service.js'
import {
  assertFreshDeliveryProjection,
  defaultCheckpointFreshnessMs
} from '../dist/delivery-files/authorization.js'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const escrow = '0x' + '22'.repeat(20)
const wallet = '0x' + '11'.repeat(20)
const epoch = randomUUID()
const now = new Date('2026-12-04T12:00:00.000Z')

function walletAuthFixture({ credential = null, emailIdentity = null, googleIdentity = null, challenge }) {
  const accountId = challenge.accountId
  const token = 'a'.repeat(43)
  const tokenHash = hash(token)
  challenge.sessionHash = tokenHash
  const auth = {
    token,
    tokenHash,
    account: { id: accountId, status: 'active', role: 'participant' },
    createdAt: now,
    authMethod: 'password',
    authenticatedAt: now
  }
  const tx = {
    $queryRaw: async () => [],
    account: { findUnique: async () => auth.account },
    session: {
      findUnique: async () => ({
        tokenHash,
        accountId,
        revokedAt: null,
        expiresAt: new Date(now.getTime() + 60_000),
        recoveryEpoch: epoch
      })
    },
    walletChallenge: {
      findUnique: async ({ where }) => (where.id === challenge.id ? challenge : null),
      update: async () => challenge,
      create: async ({ data }) => ({ id: randomUUID(), ...data })
    },
    walletIdentity: {
      findUnique: async () => null
    },
    accountCredential: {
      findUnique: async () => credential
    },
    accountIdentity: {
      findUnique: async ({ where }) => {
        const provider = where.accountId_provider?.provider
        if (provider === 'email') return emailIdentity
        if (provider === 'google') return googleIdentity
        return null
      }
    }
  }
  const client = {
    ...tx,
    $transaction: async (fn) => fn(tx)
  }
  const authService = {
    authenticate: async () => auth
  }
  const ledger = {
    recoveryEpoch: async () => epoch,
    read: async () => ({
      accountId,
      chainId: 11155111,
      address: null,
      bindingVersion: 0,
      revision: '0',
      recoveryEpoch: epoch,
      pendingOperationId: null
    }),
    assertProjection: async () => ({
      accountId,
      chainId: 11155111,
      address: null,
      bindingVersion: 0,
      revision: '0',
      recoveryEpoch: epoch,
      pendingOperationId: null
    }),
    prepare: async () => {
      throw new Error('prepare must not be called when snapshot verification fails')
    }
  }
  const service = new WalletAuthService(client, authService, ledger, {
    chainId: 11155111,
    escrow,
    appOrigin: 'http://localhost:3000',
    assertEoa: async () => {},
    now: () => now
  })
  return { service, auth }
}

test('W10: createActionChallenge rejects password proof after credential hash rotation', async () => {
  const challenge = {
    id: randomUUID(),
    accountId: randomUUID(),
    chainId: 11155111,
    kind: 'reauth',
    purpose: 'bind',
    wallet,
    bindingVersion: 0,
    recoveryEpoch: epoch,
    sessionHash: '',
    requestHash: hash('req'),
    payload: { source: 'password', credentialHash: hash('old-hash'), escrow },
    createdAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    consumedAt: null,
    invalidatedAt: null,
    result: null
  }
  const { service, auth } = walletAuthFixture({
    credential: { accountId: challenge.accountId, passwordHash: 'new-hash' },
    challenge
  })
  await assert.rejects(
    service.createActionChallenge(auth, challenge.id, 'bind', wallet, randomUUID()),
    /INVALID_CREDENTIALS/
  )
})

test('W10: createActionChallenge rejects email proof after email identity replacement', async () => {
  const verifiedAt = new Date('2026-12-04T11:00:00.000Z')
  const identityId = randomUUID()
  const challenge = {
    id: randomUUID(),
    accountId: randomUUID(),
    chainId: 11155111,
    kind: 'reauth',
    purpose: 'bind',
    wallet,
    bindingVersion: 0,
    recoveryEpoch: epoch,
    sessionHash: '',
    requestHash: hash('req'),
    payload: {
      source: 'email_code',
      identityId,
      email: 'old@gmail.com',
      identityVerifiedAt: verifiedAt.toISOString(),
      escrow
    },
    createdAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    consumedAt: null,
    invalidatedAt: null,
    result: null
  }
  const { service, auth } = walletAuthFixture({
    emailIdentity: {
      id: identityId,
      accountId: challenge.accountId,
      provider: 'email',
      subject: 'new@gmail.com',
      email: 'new@gmail.com',
      verifiedAt: new Date('2026-12-04T11:59:00.000Z')
    },
    challenge
  })
  await assert.rejects(
    service.createActionChallenge(auth, challenge.id, 'bind', wallet, randomUUID()),
    /INVALID_CREDENTIALS/
  )
})

test('W10: consumeActionChallenge rejects action challenge after Google identity replacement', async () => {
  const verifiedAt = new Date('2026-12-04T11:00:00.000Z')
  const identityId = randomUUID()
  const challenge = {
    id: randomUUID(),
    accountId: randomUUID(),
    chainId: 11155111,
    kind: 'action',
    purpose: 'unbind',
    wallet,
    bindingVersion: 0,
    recoveryEpoch: epoch,
    sessionHash: '',
    requestHash: hash('req'),
    payload: {
      source: 'google_oidc',
      identityId,
      subject: 'google-sub-1',
      identityVerifiedAt: verifiedAt.toISOString(),
      escrow
    },
    createdAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    consumedAt: null,
    invalidatedAt: null,
    result: null
  }
  const { service, auth } = walletAuthFixture({
    googleIdentity: {
      id: identityId,
      accountId: challenge.accountId,
      provider: 'google',
      subject: 'google-sub-2',
      email: 'replaced@gmail.com',
      verifiedAt: new Date('2026-12-04T11:59:00.000Z')
    },
    challenge
  })
  await assert.rejects(
    service.consumeActionChallenge(auth, challenge.id),
    /INVALID_CREDENTIALS/
  )
})

test('W11: assertFreshDeliveryProjection enforces checkpoint freshness and private ledger refund finality', async () => {
  const config = {
    chainId: 11155111,
    escrow,
    token: '0x' + '33'.repeat(20)
  }
  const orderId = randomUUID()
  const makeContext = (state, ageMs) => ({
    order: { id: orderId },
    state: { state },
    cursor: { updatedAt: new Date(now.getTime() - ageMs) }
  })
  const emptyLedger = { find: async () => null }
  const refundedLedger = { find: async () => ({ payload: { state: 'Refunded' } }) }

  // Fresh Delivered without Refunded ledger record passes
  await assertFreshDeliveryProjection(
    makeContext('Delivered', defaultCheckpointFreshnessMs - 1000),
    config,
    now,
    emptyLedger
  )

  // Stale Delivered and Disputed reject with WALLET_UNAVAILABLE
  await assert.rejects(
    assertFreshDeliveryProjection(
      makeContext('Delivered', defaultCheckpointFreshnessMs + 1),
      config,
      now,
      emptyLedger
    ),
    /WALLET_UNAVAILABLE/
  )
  await assert.rejects(
    assertFreshDeliveryProjection(
      makeContext('Disputed', defaultCheckpointFreshnessMs + 60_000),
      config,
      now,
      emptyLedger
    ),
    /WALLET_UNAVAILABLE/
  )

  // Stale Released passes when not refunded in ledger
  await assertFreshDeliveryProjection(
    makeContext('Released', defaultCheckpointFreshnessMs + 3_600_000),
    config,
    now,
    emptyLedger
  )

  // Refunded terminal record in PrivateLifecycleLedger always rejects with STATE_CONFLICT
  await assert.rejects(
    assertFreshDeliveryProjection(makeContext('Delivered', 1000), config, now, refundedLedger),
    /STATE_CONFLICT/
  )
  await assert.rejects(
    assertFreshDeliveryProjection(makeContext('Released', 1000), config, now, refundedLedger),
    /STATE_CONFLICT/
  )
})
