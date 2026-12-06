import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { keccak256, stringToHex } from 'viem'
import { DomainError } from '../dist/common/domain-error.js'
import { PaymentIntentService } from '../dist/web3/payment-intent.service.js'
import { orderTermsDigest, paymentDigest } from '../dist/web3/payment-signer.js'
import { orderTerms, web3Policy } from '../dist/web3/web3-policy.js'

const BUYER_WALLET = '0x1111111111111111111111111111111111111111'
const SELLER_WALLET = '0x2222222222222222222222222222222222222222'
const ESCROW = '0x3333333333333333333333333333333333333333'
const TOKEN = '0x4444444444444444444444444444444444444444'
const SIGNER_KEY_ID = '0x' + 'a'.repeat(64)
const ZERO_BYTES32 = '0x' + '0'.repeat(64)
const RPC_PRIMARY = 'http://127.0.0.1:18545'
const RPC_SECONDARY = 'http://127.0.0.1:18546'

function identifier(kind, id) {
  return keccak256(stringToHex(`bazaar:${kind}:${id}`))
}

function createHarness(options = {}) {
  const accountId = randomUUID()
  const listingId = randomUUID()
  const orderId = randomUUID()
  const intentId = randomUUID()
  const stockId = '0x' + '5'.repeat(64)
  let epoch = randomUUID()
  const nowMs = Date.now()
  const issuedAt = Math.floor(nowMs / 1000)

  const terms = orderTerms({
    orderId: identifier('order', orderId),
    stockId,
    stockGeneration: '0',
    previousOrderId: ZERO_BYTES32,
    chainId: 31337,
    escrow: ESCROW,
    token: TOKEN,
    amountAtoms: '1000000',
    buyer: BUYER_WALLET,
    refundAddress: BUYER_WALLET,
    seller: SELLER_WALLET,
    commitmentHash: '0x' + '6'.repeat(64)
  })
  const termsHash = orderTermsDigest(terms)
  const permit = {
    ...terms,
    schemaVersion: 1,
    intentId: identifier('intent', intentId),
    issuedAt,
    payDeadline: issuedAt + web3Policy.paymentSeconds,
    signerKeyId: SIGNER_KEY_ID
  }
  const digest = paymentDigest(permit)

  const state = {
    sessionRevoked: false,
    intentExists: true,
    intentStatus: options.initialStatus ?? 'issued',
    verification: options.initialStatus === 'revoked' ? { verified: true } : null,
    orderStatus: 'pending_payment',
    stockActiveOrderId: orderId,
    stockState: 'reserved',
    writes: {
      intentStateUpdate: 0,
      intentStateUpdateMany: 0,
      intentCreate: 0,
      orderUpdate: 0,
      stockUpdate: 0,
      inventoryUpdate: 0,
      requestCreate: 0
    },
    lockQueries: []
  }

  const authRecord = {
    token: 'test-token',
    tokenHash: 'test-token-hash',
    account: { id: accountId, role: 'participant', status: 'active' }
  }

  const makeTx = () => ({
    $queryRaw: async (strings) => {
      state.lockQueries.push(strings.join('?'))
      return []
    },
    session: {
      findUnique: async () =>
        state.sessionRevoked
          ? {
              tokenHash: authRecord.tokenHash,
              accountId,
              revokedAt: new Date(),
              expiresAt: new Date(nowMs + 60_000),
              recoveryEpoch: epoch,
              authMethod: 'password'
            }
          : {
              tokenHash: authRecord.tokenHash,
              accountId,
              revokedAt: null,
              expiresAt: new Date(nowMs + 60_000),
              recoveryEpoch: epoch,
              authMethod: 'password'
            }
    },
    account: {
      findUnique: async () => ({ id: accountId, role: 'participant', status: 'active' })
    },
    order: {
      findUnique: async () => ({
        id: orderId,
        buyerId: accountId,
        listingId,
        status: state.orderStatus,
        settlementMode: 'testnet_escrow'
      }),
      findUniqueOrThrow: async () => ({
        id: orderId,
        buyerId: accountId,
        listingId,
        status: state.orderStatus,
        settlementMode: 'testnet_escrow'
      }),
      update: async () => {
        state.writes.orderUpdate++
      }
    },
    paymentIntent: {
      findUnique: async ({ where }) =>
        state.intentExists && where.id === intentId
          ? { id: intentId, orderId, previousIntentId: null, permit, digest }
          : null,
      findMany: async () =>
        state.intentExists
          ? [{ id: intentId, orderId, previousIntentId: null, permit, digest }]
          : [],
      create: async () => {
        state.writes.intentCreate++
      }
    },
    paymentOrderTerms: {
      findUnique: async () => ({
        orderId,
        listingId,
        stockId,
        terms,
        termsHash,
        recoveryEpoch: epoch,
        initialIntentId: intentId
      })
    },
    testnetOrderSnapshot: {
      findUnique: async () => ({
        orderId,
        amountAtoms: '1000000',
        sellerWallet: SELLER_WALLET
      })
    },
    testnetStock: {
      findUnique: async () => ({
        listingId,
        stockId,
        generation: '0',
        previousOrderId: ZERO_BYTES32,
        activeOrderId: state.stockActiveOrderId,
        state: state.stockState
      }),
      findUniqueOrThrow: async () => ({
        listingId,
        stockId,
        generation: '0',
        previousOrderId: ZERO_BYTES32,
        activeOrderId: state.stockActiveOrderId,
        state: state.stockState
      }),
      update: async () => {
        state.writes.stockUpdate++
      }
    },
    paymentIntentState: {
      findUnique: async () => ({
        intentId,
        orderId,
        status: state.intentStatus,
        verification: state.verification
      }),
      findUniqueOrThrow: async () => ({
        intentId,
        orderId,
        status: state.intentStatus,
        verification: state.verification
      }),
      count: async () =>
        ['issued', 'cancellation_pending', 'reconciling', 'funded'].includes(state.intentStatus)
          ? 1
          : 0,
      update: async ({ data }) => {
        state.writes.intentStateUpdate++
        state.intentStatus = data.status
      },
      updateMany: async ({ where, data }) => {
        state.writes.intentStateUpdateMany++
        if (where.status.in.includes(state.intentStatus)) {
          state.intentStatus = data.status
        }
        return { count: 1 }
      }
    },
    paymentIntentRequest: {
      findUnique: async () => null,
      create: async () => {
        state.writes.requestCreate++
      }
    },
    digitalInventory: {
      update: async () => {
        state.writes.inventoryUpdate++
      }
    }
  })

  const tx = makeTx()
  const client = {
    ...tx,
    $transaction: async (fn) => fn(tx)
  }

  const auth = {
    authenticate: async () => {
      if (state.sessionRevoked) throw new DomainError('UNAUTHENTICATED')
      return authRecord
    }
  }

  const wallets = {
    recoveryEpoch: async () => epoch
  }

  const journal = {
    prepareReconciliation: async () => {},
    resolve: async () => {}
  }

  const verifiedRevokedObservation = () => ({
    snapshot: {
      chainId: 31337,
      height: '10',
      hash: '0x' + 'b'.repeat(64),
      timestamp: issuedAt,
      verifiedBy: [RPC_PRIMARY, RPC_SECONDARY],
      verifiedAt: new Date(nowMs)
    },
    intentId: permit.intentId,
    orderId: permit.orderId,
    stockId: permit.stockId,
    orderState: 'None',
    intentRevoked: true,
    signerRevoked: false,
    orderTermsHash: null,
    stockGeneration: '0',
    stockOccupant: ZERO_BYTES32
  })

  const observer = {
    readIntent: async () => verifiedRevokedObservation(),
    assertObservedSnapshot: async () => {}
  }

  const config = {
    chainId: 31337,
    escrow: ESCROW,
    token: TOKEN,
    rpcPrimary: RPC_PRIMARY,
    rpcSecondary: RPC_SECONDARY
  }

  const service = new PaymentIntentService(
    client,
    auth,
    {},
    wallets,
    journal,
    { keyId: SIGNER_KEY_ID, sign: async () => '0x' + '1'.repeat(130) },
    observer,
    config,
    async () => {},
    () => new Date(nowMs)
  )

  return {
    service,
    authRecord,
    orderId,
    intentId,
    state,
    observer,
    verifiedRevokedObservation,
    rotateEpoch: () => {
      epoch = randomUUID()
    }
  }
}

test('GAP-B1-01: reconcile Phase 2 catch does not mark reconciling when session was revoked', async () => {
  const h = createHarness({ initialStatus: 'issued' })
  h.observer.readIntent = async () => {
    h.state.sessionRevoked = true
    throw new Error('rpc down during reconcile')
  }

  await assert.rejects(h.service.reconcile(h.authRecord, h.intentId), /UNAUTHENTICATED/)
  assert.equal(h.state.intentStatus, 'issued')
  assert.equal(h.state.writes.intentStateUpdateMany, 0)
  assert.equal(h.state.writes.intentStateUpdate, 0)
})

test('GAP-B1-01: reconcile Phase 2 catch acquires lockOrder before marking reconciling', async () => {
  const h = createHarness({ initialStatus: 'issued' })
  h.observer.readIntent = async () => {
    h.state.lockQueries.length = 0
    throw new Error('rpc down during reconcile')
  }

  await assert.rejects(h.service.reconcile(h.authRecord, h.intentId), /WALLET_UNAVAILABLE/)
  assert.equal(h.state.intentStatus, 'reconciling')
  assert.equal(h.state.writes.intentStateUpdateMany, 1)
  assert.ok(
    h.state.lockQueries.some((q) => q.includes('FROM "Order"') && q.includes('FOR UPDATE')),
    'fallback reconciling transition must acquire Order row lock'
  )
})

test('GAP-B1-01: reconcile Phase 3 re-validates record() before writing paymentIntentState', async () => {
  const h = createHarness({ initialStatus: 'issued' })
  h.observer.readIntent = async () => {
    const obs = h.verifiedRevokedObservation()
    h.state.intentExists = false
    return obs
  }

  await assert.rejects(h.service.reconcile(h.authRecord, h.intentId), /NOT_FOUND/)
  assert.equal(h.state.writes.intentStateUpdate, 0)
  assert.equal(h.state.intentStatus, 'issued')
})

for (const op of ['replace', 'close']) {
  for (const drift of ['recovery-epoch', 'checkpoint-drift']) {
    test(`GAP-B1-02: ${op} Phase 3 rejects ${drift} with WALLET_UNAVAILABLE and zero writes`, async () => {
      const h = createHarness({ initialStatus: 'revoked' })
      h.observer.readIntent = async () => {
        const obs = h.verifiedRevokedObservation()
        if (drift === 'recovery-epoch') {
          h.rotateEpoch()
        }
        return obs
      }
      if (drift === 'checkpoint-drift') {
        h.observer.assertObservedSnapshot = async () => {
          throw new DomainError('WALLET_UNAVAILABLE')
        }
      }

      if (op === 'replace') {
        await assert.rejects(
          h.service.replaceIntent(h.authRecord, h.orderId, randomUUID(), h.intentId),
          /WALLET_UNAVAILABLE/
        )
      } else {
        await assert.rejects(
          h.service.closeOrder(h.authRecord, h.orderId, randomUUID()),
          /WALLET_UNAVAILABLE/
        )
      }

      assert.equal(h.state.writes.intentCreate, 0)
      assert.equal(h.state.writes.orderUpdate, 0)
      assert.equal(h.state.writes.stockUpdate, 0)
      assert.equal(h.state.writes.inventoryUpdate, 0)
      assert.equal(h.state.writes.requestCreate, 0)
    })
  }
}
