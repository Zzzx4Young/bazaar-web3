import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { hashPassword } from '../dist/auth/password.js'
import { testnetFixture } from './helpers/testnet.mjs'
import { PaymentIntentService } from '../dist/web3/payment-intent.service.js'
import { LocalPaymentSigner } from '../dist/web3/payment-signer.js'
import { PostgresPaymentJournal } from '../dist/web3/payment-journal.js'
import { CheckpointPaymentObserver } from '../dist/web3/payment-observer.js'
import { ChainVerificationError } from '../dist/web3/chain-observer.js'
import { chainScope, deploymentDigest, lockChain } from '../dist/web3/escrow-projector.js'
import { transact } from '../dist/database/transaction.js'
import { paymentDigest } from '../dist/web3/payment-signer.js'
import { keccak256, stringToHex } from 'viem'

const DEPLOYMENT = {
  deploymentBlock: '0',
  escrowCodeHash: '0x' + '1'.repeat(64),
  tokenCodeHash: '0x' + '2'.repeat(64),
  administrator: '0x' + '3'.repeat(40),
  arbitrator: '0x' + '4'.repeat(40)
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function setup(options = {}) {
  const t = await testnetFixture(options.withDeployment ? { chainDeployment: DEPLOYMENT } : {})
  await t.bind()
  await t.confirm()
  await t.price('1.000001')
  await t.db.client.accountCredential.create({
    data: { accountId: t.f.buyer, passwordHash: await hashPassword('Virtual-T04-buyer-password') }
  })
  const buyer = await t.db.client.account.findUniqueOrThrow({ where: { id: t.f.buyer } })
  const user = await t.auth.login(buyer.loginName, 'Virtual-T04-buyer-password', '127.0.0.3')
  const bw = privateKeyToAccount(generatePrivateKey())
  const bindKey = randomUUID()
  const proof = await t.wallets.requestPasswordReauth(
    user,
    'Virtual-T04-buyer-password',
    'bind',
    bw.address,
    bindKey,
    '127.0.0.3'
  )
  const c = await t.wallets.createActionChallenge(user, proof.id, 'bind', bw.address, bindKey)
  await t.wallets.consumeActionChallenge(user, c.id, await bw.signTypedData(c.typedData))

  const signer = new LocalPaymentSigner(generatePrivateKey(), '0x' + 'a'.repeat(64))
  const journal = new PostgresPaymentJournal(t.security.client, t.security.id)
  let clock = Date.now()
  let timestamp = Math.floor(clock / 1000)
  let state = 'None'
  let revoked = false
  let height = '10'
  let hash = '0x' + 'b'.repeat(64)

  const snapshot = () => ({
    chainId: t.config.chainId,
    height,
    hash,
    timestamp,
    verifiedBy: [t.config.rpcPrimary, t.config.rpcSecondary],
    verifiedAt: new Date(clock)
  })

  if (options.withDeployment) {
    await t.db.client.scanCheckpoint.create({
      data: {
        scope: chainScope(t.config),
        configHash: deploymentDigest(t.config, DEPLOYMENT),
        deploymentBlock: 0n,
        height: BigInt(height),
        hash,
        status: 'active',
        globals: { paused: false }
      }
    })
  }

  const readObservation = async (permit, snap = snapshot()) => ({
    snapshot: snap,
    intentId: permit.intentId,
    orderId: permit.orderId,
    stockId: permit.stockId,
    orderState: state,
    intentRevoked: revoked,
    signerRevoked: false,
    orderTermsHash:
      state === 'None'
        ? null
        : (
            await t.db.client.paymentOrderTerms.findFirstOrThrow({
              where: { terms: { path: ['orderId'], equals: permit.orderId } }
            })
          ).termsHash,
    stockGeneration: permit.stockGeneration,
    stockOccupant: state === 'None' ? '0x' + '0'.repeat(64) : permit.orderId
  })

  const observer = options.useCheckpointObserver
    ? new CheckpointPaymentObserver(t.db.client, {
        config: t.config,
        deployment: DEPLOYMENT,
        readVerifiedSnapshot: async () => snapshot(),
        atHeight: async () => snapshot(),
        readIntent: async (permit, head) => readObservation(permit, head)
      })
    : {
        async readIntent(permit) {
          return readObservation(permit)
        }
      }

  const service = new PaymentIntentService(
    t.db.client,
    t.auth,
    t.payout,
    t.security.ledger,
    journal,
    signer,
    observer,
    t.config,
    async () => {},
    () => new Date(clock)
  )

  const createListing = async (amount = '2.000000') => {
    const base = await t.db.client.listing.findUniqueOrThrow({ where: { id: t.f.listing.id } })
    const listing = await t.db.client.listing.create({
      data: {
        sellerId: t.f.seller,
        type: base.type,
        title: 'Concurrent Listing ' + randomUUID().slice(0, 8),
        description: base.description,
        category: base.category,
        priceAmount: base.priceAmount,
        currency: base.currency,
        licenseDescription: base.licenseDescription,
        contentVersion: base.contentVersion,
        commitmentVersion: base.commitmentVersion,
        commitment: base.commitment
      }
    })
    await t.db.client.digitalInventory.create({ data: { listingId: listing.id } })
    return t.listings.edit(t.f.seller, listing.id, listing.version, {
      testnetPriceAmount: amount
    })
  }

  return {
    ...t,
    user,
    bw,
    service,
    signer,
    journal,
    observer,
    createListing,
    setChain: (patch) => {
      timestamp = patch.timestamp ?? timestamp
      clock = Math.max(clock, timestamp * 1000)
      state = patch.state ?? state
      revoked = patch.revoked ?? revoked
      height = patch.height ?? height
      hash = patch.hash ?? hash
    },
    create: (listing = t.f.listing, version = 2, key = randomUUID()) =>
      service.createOrder(user, key, { listingId: listing.id, version })
  }
}

test('P0-1: lock-free RPC read does not hold chain advisory lock or block concurrent orders', async () => {
  const t = await setup({ withDeployment: true })
  try {
    const listingB = await t.createListing('3.000000')
    const orderA = await t.create()
    t.setChain({ revoked: true })

    const entered = deferred()
    const release = deferred()
    const baseRead = t.observer.readIntent.bind(t.observer)
    t.observer.readIntent = async (permit, tx) => {
      assert.equal(tx, undefined, 'Phase 2 observer.readIntent must not receive a DB transaction')
      if (permit.intentId === orderA.permit.intentId) {
        // Prove the chain advisory lock is free during RPC wait.
        await transact(
          t.db.client,
          async (innerTx) => {
            await lockChain(innerTx, chainScope(t.config))
          },
          { maxAttempts: 1, lockTimeoutMs: 200 }
        )
        entered.resolve()
        await release.promise
      }
      return baseRead(permit)
    }

    const reconcileA = t.service.reconcile(t.user, orderA.intentId)
    await entered.promise

    // While order A is stalled in RPC, order B can create, read, and reconcile freely.
    const orderB = await t.create(listingB, listingB.version)
    const readB = await t.service.read(t.user, orderB.intentId)
    assert.equal(readB.intentId, orderB.intentId)
    const reconciledB = await t.service.reconcile(t.user, orderB.intentId)
    assert.equal(reconciledB.status, 'revoked')

    release.resolve()
    const reconciledA = await reconcileA
    assert.equal(reconciledA.status, 'revoked')
  } finally {
    await t.close()
  }
})

for (const mode of ['delayed-return', 'stale-head-error']) {
  test(`P0-2a: concurrent same-key replaceIntent replays cleanly (${mode})`, async () => {
    const t = await setup()
    try {
      const a = await t.create()
      t.setChain({ revoked: true })
      await t.service.reconcile(t.user, a.intentId)

      const baseRead = t.observer.readIntent.bind(t.observer)
      const secondEntered = deferred()
      const firstDone = deferred()
      let calls = 0

      t.observer.readIntent = async (permit) => {
        const n = ++calls
        if (n === 1) {
          await secondEntered.promise
          return baseRead(permit)
        }
        secondEntered.resolve()
        await firstDone.promise
        if (mode === 'stale-head-error') {
          throw new ChainVerificationError('unavailable', 'payment observer behind accepted progress')
        }
        return baseRead(permit)
      }

      const key = randomUUID()
      const p1 = t.service.replaceIntent(t.user, a.orderId, key, a.intentId).then((res) => {
        firstDone.resolve()
        return res
      })
      const p2 = t.service.replaceIntent(t.user, a.orderId, key, a.intentId)

      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(r1.intentId, r2.intentId)
      assert.deepEqual(r1.permit, r2.permit)
      assert.equal(await t.db.client.paymentIntent.count({ where: { orderId: a.orderId } }), 2)
    } finally {
      await t.close()
    }
  })

  test(`P0-2b: concurrent same-key closeOrder replays cleanly (${mode})`, async () => {
    const t = await setup()
    try {
      const a = await t.create()
      t.setChain({ revoked: true })
      await t.service.reconcile(t.user, a.intentId)

      const baseRead = t.observer.readIntent.bind(t.observer)
      const secondEntered = deferred()
      const firstDone = deferred()
      let calls = 0

      t.observer.readIntent = async (permit) => {
        const n = ++calls
        if (n === 1) {
          await secondEntered.promise
          return baseRead(permit)
        }
        secondEntered.resolve()
        await firstDone.promise
        if (mode === 'stale-head-error') {
          throw new ChainVerificationError('unavailable', 'complete finalized projection pending')
        }
        return baseRead(permit)
      }

      const key = randomUUID()
      const p1 = t.service.closeOrder(t.user, a.orderId, key).then((res) => {
        firstDone.resolve()
        return res
      })
      const p2 = t.service.closeOrder(t.user, a.orderId, key)

      const [r1, r2] = await Promise.all([p1, p2])
      assert.deepEqual(r1, { orderId: a.orderId, status: 'cancelled' })
      assert.deepEqual(r2, { orderId: a.orderId, status: 'cancelled' })
      assert.equal(
        (await t.db.client.order.findUniqueOrThrow({ where: { id: a.orderId } })).status,
        'cancelled'
      )
      assert.equal((await t.db.client.testnetStock.findFirstOrThrow()).state, 'free')
    } finally {
      await t.close()
    }
  })
}

for (const op of ['reconcile', 'replace', 'close']) {
  test(`P0-3: session revocation during Phase 2 RPC wait rejects ${op} with UNAUTHENTICATED and zero business DB writes`, async () => {
    const t = await setup()
    try {
      const a = await t.create()
      t.setChain({ revoked: true })
      if (op !== 'reconcile') {
        await t.service.reconcile(t.user, a.intentId)
      }

      const baseRead = t.observer.readIntent.bind(t.observer)
      t.observer.readIntent = async (permit) => {
        const obs = await baseRead(permit)
        await t.db.client.session.update({
          where: { tokenHash: t.user.tokenHash },
          data: { revokedAt: new Date() }
        })
        return obs
      }

      if (op === 'reconcile') {
        await assert.rejects(t.service.reconcile(t.user, a.intentId), /UNAUTHENTICATED/)
        const st = await t.db.client.paymentIntentState.findUniqueOrThrow({
          where: { intentId: a.intentId }
        })
        assert.equal(st.status, 'issued')
        assert.equal(st.verification, null)
      } else if (op === 'replace') {
        await assert.rejects(
          t.service.replaceIntent(t.user, a.orderId, randomUUID(), a.intentId),
          /UNAUTHENTICATED/
        )
        assert.equal(await t.db.client.paymentIntent.count(), 1)
        assert.equal(await t.db.client.paymentIntentRequest.count(), 0)
      } else {
        await assert.rejects(
          t.service.closeOrder(t.user, a.orderId, randomUUID()),
          /UNAUTHENTICATED/
        )
        assert.equal(
          (await t.db.client.order.findUniqueOrThrow({ where: { id: a.orderId } })).status,
          'pending_payment'
        )
        assert.equal((await t.db.client.testnetStock.findFirstOrThrow()).activeOrderId, a.orderId)
        assert.equal(
          (await t.db.client.digitalInventory.findUniqueOrThrow({ where: { listingId: t.f.listing.id } }))
            .availability,
          'reserved'
        )
        assert.equal(await t.db.client.paymentIntentRequest.count(), 0)
      }
    } finally {
      await t.close()
    }
  })
}

test('P0-3b: session revocation + Phase 2 RPC failure during reconcile rejects with UNAUTHENTICATED and does not mark reconciling', async () => {
  const t = await setup()
  try {
    const a = await t.create()
    t.setChain({ revoked: true })

    t.observer.readIntent = async () => {
      await t.db.client.session.update({
        where: { tokenHash: t.user.tokenHash },
        data: { revokedAt: new Date() }
      })
      throw new Error('transient rpc failure during reconcile')
    }

    await assert.rejects(t.service.reconcile(t.user, a.intentId), /UNAUTHENTICATED/)
    const st = await t.db.client.paymentIntentState.findUniqueOrThrow({
      where: { intentId: a.intentId }
    })
    assert.equal(st.status, 'issued')
    assert.equal(st.verification, null)
  } finally {
    await t.close()
  }
})

for (const op of ['reconcile', 'replace', 'close']) {
  for (const drift of ['checkpoint-height', 'checkpoint-configHash', 'checkpoint-isolated', 'recovery-epoch']) {
    test(`P0-4: ${drift} mutation during Phase 2 RPC wait rejects ${op} Phase 3 commit with zero unintended DB writes`, async () => {
      const t = await setup({ withDeployment: true, useCheckpointObserver: true })
      try {
        const a = await t.create()
        t.setChain({ revoked: true })
        if (op !== 'reconcile') {
          await t.service.reconcile(t.user, a.intentId)
        }
        const scope = chainScope(t.config)

        const baseRead = t.observer.readIntent.bind(t.observer)
        t.observer.readIntent = async (permit) => {
          const obs = await baseRead(permit)
          if (drift === 'checkpoint-height') {
            await t.db.client.scanCheckpoint.update({
              where: { scope },
              data: { height: 11n, hash: '0x' + 'c'.repeat(64) }
            })
          } else if (drift === 'checkpoint-configHash') {
            await t.db.client.scanCheckpoint.update({
              where: { scope },
              data: { configHash: '9'.repeat(64) }
            })
          } else if (drift === 'checkpoint-isolated') {
            await t.db.client.scanCheckpoint.update({
              where: { scope },
              data: { status: 'isolated' }
            })
          } else if (drift === 'recovery-epoch') {
            const nextEpoch = randomUUID()
            await t.security.client.$executeRaw`UPDATE "WalletLedgerMeta" SET "recoveryEpoch" = ${nextEpoch}::uuid`
            // Keep session aligned with the new epoch so this specifically exercises
            // the Phase 3 preparedEpoch !== currentEpoch guard.
            await t.db.client.session.update({
              where: { tokenHash: t.user.tokenHash },
              data: { recoveryEpoch: nextEpoch }
            })
          }
          return obs
        }

        if (op === 'reconcile') {
          await assert.rejects(t.service.reconcile(t.user, a.intentId), /WALLET_UNAVAILABLE/)
          const st = await t.db.client.paymentIntentState.findUniqueOrThrow({
            where: { intentId: a.intentId }
          })
          assert.equal(st.status, 'issued')
          assert.equal(st.verification, null)
        } else if (op === 'replace') {
          await assert.rejects(
            t.service.replaceIntent(t.user, a.orderId, randomUUID(), a.intentId),
            /WALLET_UNAVAILABLE/
          )
          assert.equal(
            await t.db.client.paymentIntent.count({ where: { orderId: a.orderId } }),
            1
          )
          assert.equal(await t.db.client.paymentIntentRequest.count(), 0)
          assert.equal(
            (await t.db.client.order.findUniqueOrThrow({ where: { id: a.orderId } })).status,
            'pending_payment'
          )
          assert.equal(
            (await t.db.client.testnetStock.findFirstOrThrow()).activeOrderId,
            a.orderId
          )
        } else {
          await assert.rejects(
            t.service.closeOrder(t.user, a.orderId, randomUUID()),
            /WALLET_UNAVAILABLE/
          )
          assert.equal(
            (await t.db.client.order.findUniqueOrThrow({ where: { id: a.orderId } })).status,
            'pending_payment'
          )
          const stock = await t.db.client.testnetStock.findFirstOrThrow()
          assert.equal(stock.activeOrderId, a.orderId)
          assert.equal(stock.state, 'reserved')
          assert.equal(
            (
              await t.db.client.digitalInventory.findUniqueOrThrow({
                where: { listingId: t.f.listing.id }
              })
            ).availability,
            'reserved'
          )
          assert.equal(await t.db.client.paymentIntentRequest.count(), 0)
        }
      } finally {
        await t.close()
      }
    })
  }
}

test('P0-4b: escrowProjection drift during Phase 2 RPC wait rejects funded reconcile with zero business DB writes', async () => {
  const t = await setup({ withDeployment: true, useCheckpointObserver: true })
  try {
    const a = await t.create()
    t.setChain({ state: 'Funded', revoked: false })
    const scope = chainScope(t.config)
    const terms = await t.db.client.paymentOrderTerms.findUniqueOrThrow({
      where: { orderId: a.orderId }
    })

    await t.db.client.escrowProjection.create({
      data: {
        scope,
        chainOrderId: a.permit.orderId,
        businessOrderId: a.orderId,
        height: 10n,
        blockHash: '0x' + 'b'.repeat(64),
        state: 'Funded',
        amountAtoms: a.permit.amountAtoms,
        stockId: a.permit.stockId,
        data: {
          orderId: a.permit.orderId,
          state: 'Funded',
          buyer: a.permit.buyer,
          refundAddress: a.permit.refundAddress,
          seller: a.permit.seller,
          amountAtoms: a.permit.amountAtoms,
          stockId: a.permit.stockId,
          generation: a.permit.stockGeneration,
          termsHash: terms.termsHash
        }
      }
    })

    const baseRead = t.observer.readIntent.bind(t.observer)
    t.observer.readIntent = async (permit) => {
      const obs = await baseRead(permit)
      await t.db.client.escrowProjection.update({
        where: { scope_chainOrderId: { scope, chainOrderId: a.permit.orderId } },
        data: { state: 'Refunded' }
      })
      return obs
    }

    await assert.rejects(t.service.reconcile(t.user, a.intentId), /WALLET_UNAVAILABLE/)
    const st = await t.db.client.paymentIntentState.findUniqueOrThrow({
      where: { intentId: a.intentId }
    })
    assert.equal(st.status, 'issued')
    assert.equal(st.verification, null)
  } finally {
    await t.close()
  }
})

test('P0-5: replaceIntent replay never promotes an unknown pre-restore intent to the current recovery epoch', async () => {
  const t = await setup()
  try {
    const a = await t.create()
    t.setChain({ revoked: true })
    await t.service.reconcile(t.user, a.intentId)

    // Rotate recovery epoch (simulating post-restore epoch) and issue a fresh session.
    const nextEpoch = randomUUID()
    await t.security.client.$executeRaw`UPDATE "WalletLedgerMeta" SET "recoveryEpoch" = ${nextEpoch}::uuid`
    const buyer = await t.db.client.account.findUniqueOrThrow({ where: { id: t.f.buyer } })
    const postRestoreUser = await t.auth.login(
      buyer.loginName,
      'Virtual-T04-buyer-password',
      '127.0.0.4'
    )

    // Plant an unknown pre-restore intent row and a matching idempotency replay record.
    const unknownId = randomUUID()
    const unknownPermit = {
      ...a.permit,
      intentId: keccak256(stringToHex('bazaar:intent:' + unknownId))
    }
    await t.db.client.paymentIntent.create({
      data: {
        id: unknownId,
        orderId: a.orderId,
        previousIntentId: a.intentId,
        permit: unknownPermit,
        digest: paymentDigest(unknownPermit)
      }
    })
    await t.db.client.paymentIntentState.create({
      data: { intentId: unknownId, orderId: a.orderId, status: 'issued' }
    })
    const replayKey = randomUUID()
    const { requestHash } = await import('../dist/orders/order-idempotency.js')
    await t.db.client.paymentIntentRequest.create({
      data: {
        actorId: postRestoreUser.account.id,
        operation: 'replace',
        key: replayKey,
        requestHash: requestHash({ orderId: a.orderId, oldId: a.intentId }),
        intentId: unknownId
      }
    })

    // Replaying must NOT pass replacementEpoch and must reject the unknown pre-restore intent.
    await assert.rejects(
      t.service.replaceIntent(postRestoreUser, a.orderId, replayKey, a.intentId),
      /WALLET_UNAVAILABLE/
    )
    const promoted = await t.security.client.$queryRaw`
      SELECT "id" FROM "PaymentLedgerIntent" WHERE "id" = ${unknownId}::uuid
    `
    assert.equal(promoted.length, 0)
  } finally {
    await t.close()
  }
})
