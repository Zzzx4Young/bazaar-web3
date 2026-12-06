import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { keccak256, stringToHex } from 'viem'
import { testnetFixture } from './testnet.mjs'
import { isolatedPrivateLedger } from './private-ledger.mjs'
import { withTestCleanup, createOwnedDatabase } from './owned-database.mjs'
import { DatabaseService } from '../../dist/database/database.service.js'
import { hashPassword } from '../../dist/auth/password.js'
import { PaymentIntentService } from '../../dist/web3/payment-intent.service.js'
import { LocalPaymentSigner, paymentDigest, orderTermsDigest } from '../../dist/web3/payment-signer.js'
import { PostgresPaymentJournal } from '../../dist/web3/payment-journal.js'
import { chainScope, deploymentDigest } from '../../dist/web3/escrow-projector.js'
import * as implementation from '../../dist/web3/refund-recovery.service.js'
import * as ledgerImplementation from '../../dist/web3/refund-journal.js'
import { PrivateBackupService } from '../../dist/delivery-files/private-backup.js'
import { PrivateRecoveryService } from '../../dist/delivery-files/private-recovery.js'
import { LocalPrivateObjectStore } from '../../dist/delivery-files/object-store.js'
const h = n => '0x' + n.toString(16).padStart(64, '0')
const id = (kind, value) => keccak256(stringToHex('bazaar:' + kind + ':' + value))
export async function setupPending(securityOptions, businessUrl) {
  const t = await testnetFixture({}, securityOptions, businessUrl)
  await t.bind()
  await t.confirm()
  await t.price('1.000001')
  await t.db.client.accountCredential.create({
    data: { accountId: t.f.buyer, passwordHash: await hashPassword('Virtual-T04-buyer-password') }
  })
  const buyer = await t.db.client.account.findUniqueOrThrow({ where: { id: t.f.buyer } })
  const user = await t.auth.login(buyer.loginName, 'Virtual-T04-buyer-password', '127.0.0.3')
  const bw = privateKeyToAccount(generatePrivateKey()),
    key = randomUUID()
  const proof = await t.wallets.requestPasswordReauth(
    user,
    'Virtual-T04-buyer-password',
    'bind',
    bw.address,
    key,
    '127.0.0.3'
  )
  const c = await t.wallets.createActionChallenge(user, proof.id, 'bind', bw.address, key)
  await t.wallets.consumeActionChallenge(user, c.id, await bw.signTypedData(c.typedData))
  const signer = new LocalPaymentSigner(generatePrivateKey(), '0x' + 'a'.repeat(64))
  const journal = new PostgresPaymentJournal(t.security.client, t.security.id)
  let clock = Date.now(),
    timestamp = Math.floor(clock / 1000),
    state = 'None',
    revoked = false,
    available = true
  const observer = {
    async readIntent(permit) {
      if (!available) throw new Error('RPC unavailable')
      return {
        snapshot: {
          chainId: t.config.chainId,
          height: '10',
          hash: '0x' + 'b'.repeat(64),
          timestamp,
          verifiedBy: [t.config.rpcPrimary, t.config.rpcSecondary],
          verifiedAt: new Date(clock)
        },
        intentId: permit.intentId,
        orderId: permit.orderId,
        stockId: permit.stockId,
        orderState: state,
        intentRevoked: revoked,
        signerRevoked: false,
        orderTermsHash:
          state === 'None'
            ? null
            : (await t.db.client.paymentOrderTerms.findFirstOrThrow()).termsHash,
        stockGeneration: permit.stockGeneration,
        stockOccupant: state === 'None' ? '0x' + '0'.repeat(64) : permit.orderId
      }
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
  return {
    ...t,
    sellerUser: t.user,
    user,
    bw,
    service,
    signer,
    journal,
    observer,
    setChain: (patch) => {
      timestamp = patch.timestamp ?? timestamp
      clock = Math.max(clock, timestamp * 1000)
      state = patch.state ?? state
      revoked = patch.revoked ?? revoked
      available = patch.available ?? available
    },
    now: () => new Date(clock),
    advanceServer: (ms) => {
      clock += ms
    },
    create: (key = randomUUID(), options = {}) =>
      service.createOrder(user, key, { listingId: t.f.listing.id, version: 2 }, options)
  }
}

export async function setupRefund(securityOptions = {}, businessUrl) {
  assert.equal(
    typeof implementation.RefundRecoveryService,
    'function',
    'T08-R recovery service required'
  )
  const t = await testnetFixture({}, securityOptions, businessUrl)
  try {
    await t.bind()
    await t.confirm()
    await t.price('1.000001')
    const orderId = await t.create(),
      intentId = randomUUID()
    const deployment = {
      deploymentBlock: '0',
      escrowCodeHash: h(1),
      tokenCodeHash: h(2),
      administrator: '0x' + '3'.repeat(40),
      arbitrator: '0x' + '4'.repeat(40)
    }
    const config = { ...t.config, chainDeployment: deployment },
      scope = chainScope(config),
      fundedAt = 1700000000
    const terms = {
      orderId: id('order', orderId),
      stockId: h(20),
      stockGeneration: '0',
      previousOrderId: h(0),
      chainId: config.chainId,
      token: config.token,
      escrow: config.escrow,
      seller: t.w.address.toLowerCase(),
      buyer: '0x' + '5'.repeat(40),
      refundAddress: '0x' + '5'.repeat(40),
      amountAtoms: '1000001',
      commitmentHash: h(40)
    }
    const permit = {
      ...terms,
      schemaVersion: 1,
      intentId: id('intent', intentId),
      issuedAt: fundedAt - 1,
      payDeadline: fundedAt - 1 + 1800,
      signerKeyId: h(50)
    }
    const record = {
      id: intentId,
      orderId,
      listingId: t.f.listing.id,
      stockId: terms.stockId,
      scope,
      digest: paymentDigest(permit),
      termsHash: orderTermsDigest(terms),
      recoveryEpoch: t.security.epoch,
      permit,
      previousIntentId: null
    }
    await t.db.client.$transaction(async (tx) => {
      await tx.testnetStock.create({
        data: {
          listingId: t.f.listing.id,
          stockId: terms.stockId,
          generation: '0',
          previousOrderId: h(0),
          activeOrderId: orderId,
          lastOrderId: orderId,
          state: 'protected'
        }
      })
      await tx.paymentOrderTerms.create({
        data: {
          orderId,
          listingId: t.f.listing.id,
          stockId: terms.stockId,
          terms,
          termsHash: record.termsHash,
          recoveryEpoch: t.security.epoch,
          initialIntentId: intentId
        }
      })
      await tx.paymentIntent.create({
        data: { id: intentId, orderId, permit, digest: record.digest }
      })
      await tx.paymentIntentState.create({ data: { intentId, orderId, status: 'funded' } })
      await tx.order.update({ where: { id: orderId }, data: { status: 'refunded' } })
    })
    const journal = new PostgresPaymentJournal(t.security.client, t.security.id)
    await journal.authorize(record)
    const snapshot = {
      chainId: config.chainId,
      height: '200',
      hash: h(200),
      timestamp: fundedAt + 259210,
      verifiedBy: [config.rpcPrimary, config.rpcSecondary],
      verifiedAt: new Date()
    }
    const order = {
      orderId: terms.orderId,
      state: 'Refunded',
      buyer: terms.buyer,
      refundAddress: terms.buyer,
      seller: terms.seller,
      amountAtoms: terms.amountAtoms,
      stockId: terms.stockId,
      generation: '0',
      fundedAt: String(fundedAt),
      deliveredAt: '0',
      disputedAt: '0',
      credentialId: h(0),
      deliveryVersion: h(0),
      manifestCommitment: h(0),
      termsHash: record.termsHash
    }
    const event = (name, height, args) => ({
      name,
      args,
      height: String(height),
      blockHash: h(height),
      txHash: h(height + 1000),
      txIndex: '0',
      logIndex: '0'
    })
    const deposit = event('Deposited', 10, {
      orderId: terms.orderId,
      intentId: permit.intentId,
      stockId: terms.stockId,
      generation: '0',
      buyer: terms.buyer,
      refundAddress: terms.buyer,
      seller: terms.seller,
      token: terms.token,
      amountAtoms: terms.amountAtoms,
      timestamp: String(fundedAt),
      deliveryDeadline: String(fundedAt + 259200),
      termsHash: record.termsHash
    })
    const refund = event('Refunded', 190, {
      orderId: terms.orderId,
      recipient: terms.buyer,
      token: terms.token,
      amountAtoms: terms.amountAtoms,
      timestamp: String(fundedAt + 259200),
      reason: '2',
      reasonCommitment: h(0)
    })
    const globals = {
      outstanding: '0',
      totalDeposited: terms.amountAtoms,
      totalPaid: terms.amountAtoms,
      balance: '0',
      paused: false
    }
    await t.db.client.scanCheckpoint.create({
      data: {
        scope,
        configHash: deploymentDigest(config, deployment),
        deploymentBlock: 0n,
        height: 200n,
        hash: snapshot.hash,
        status: 'active',
        globals
      }
    })
    await t.db.client.chainBlock.create({
      data: {
        scope,
        height: 200n,
        hash: snapshot.hash,
        parentHash: h(199),
        timestamp: BigInt(snapshot.timestamp)
      }
    })
    await t.db.client.chainSnapshot.create({
      data: {
        scope,
        height: 200n,
        hash: snapshot.hash,
        ordersHash: 'a'.repeat(64),
        stocksHash: 'b'.repeat(64),
        globals
      }
    })
    await t.db.client.escrowProjection.create({
      data: {
        scope,
        chainOrderId: terms.orderId,
        businessOrderId: orderId,
        state: 'Refunded',
        stockId: terms.stockId,
        amountAtoms: terms.amountAtoms,
        data: order,
        height: 200n,
        blockHash: snapshot.hash
      }
    })
    await t.db.client.chainStockProjection.create({
      data: {
        scope,
        stockId: terms.stockId,
        occupant: terms.orderId,
        generation: '0',
        status: 'refundable_unregistered',
        height: 200n,
        blockHash: snapshot.hash
      }
    })
    for (const e of [deposit, refund])
      await t.db.client.chainEvent.create({
        data: { ...e, scope, height: BigInt(e.height), txIndex: 0n, logIndex: 0n }
      })
    let available = true
    const observer = {
      config,
      deployment,
      async readVerifiedSnapshot() {
        if (!available) throw new Error('RPC fault')
        return snapshot
      },
      async verifyDeployment() {},
      async atHeight(height) {
        return { ...snapshot, height, hash: h(Number(height)) }
      },
      async readOrder() {
        return { ...order }
      },
      async call(name) {
        return name === 'stockOccupant' ? terms.orderId : 0n
      },
      async scanAndVerify() {
        return {
          from: '0',
          snapshot,
          blocks: [],
          events: [deposit, refund],
          orders: [{ ...order }],
          stocks: [{ stockId: terms.stockId, occupant: terms.orderId, generation: '0' }],
          globals
        }
      }
    }
    const exits = new ledgerImplementation.RefundJournal(t.security.client, t.security.id)
    const service = new implementation.RefundRecoveryService(t.db.client, observer, journal, exits)
    return {
      ...t,
      config,
      scope,
      orderId,
      intentId,
      terms,
      record,
      journal,
      exits,
      service,
      observer,
      order,
      snapshot,
      deposit,
      refund,
      available: (value) => {
        available = value
      },
      stock: () =>
        t.db.client.testnetStock.findUniqueOrThrow({ where: { listingId: t.f.listing.id } }),
      exitRows: () => t.security.client.$queryRaw`SELECT * FROM "PaymentLedgerRefundExit"`
    }
  } catch (e) {
    await t.close()
    throw e
  }
}


// Real encrypted pg_dump/pg_restore and registered wallet/private witnesses.
// No source database, restore implementation, journal or payment service is stubbed.
// Chain observations remain deterministic test substitutes, as in the owning suites.
export async function restored(t, root) {
  const p = await isolatedPrivateLedger()
  let target, owned
  const name = 'bazaar_web3_restore_' + randomUUID().replaceAll('-', '')
  const dropWhenIdle = async () => {
    if (!owned) return
    // Only the captured CREATE capability can drop; keep its cluster/OID/owner
    // and zero-session checks intact. Waiting grants no authority over sessions.
    for (let attempt = 0; attempt < 40; attempt++) {
      const sessions = await t.security.client.$queryRaw`
        SELECT backend_type AS "backendType" FROM pg_stat_activity WHERE datname=${name}`
      if (sessions.some(s => s.backendType !== 'autovacuum worker')) {
        if (attempt >= 8)
          throw new Error('Owned W05 restore still has client or foreign sessions')
        await new Promise(resolve => setTimeout(resolve, 250))
        continue
      }
      if (!sessions.length) {
        try { return await owned.drop() }
        catch (error) {
          if (error.message !== 'Owned database still has sessions; disconnect fixture clients first') throw error
        }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    throw new Error('Owned W05 restore did not become idle; left intact')
  }
  const cleanup = () => [
    ['restore-client', async () => target?.onModuleDestroy()],
    ['owned-restore-database', dropWhenIdle],
    ['private-ledger', () => p.close()]
  ]
  try {
    await mkdir(join(root, 'backup'), { mode: 0o700 })
    await mkdir(join(root, 'source'), { mode: 0o700 })
    await mkdir(join(root, 'target'), { mode: 0o700 })
    const store = new LocalPrivateObjectStore(join(root, 'source'))
    const backup = new PrivateBackupService(t.db.client, t.db.url, store, p.ledger,
      randomBytes(32), join(root, 'backup'))
    const manifest = await backup.create()
    owned = await createOwnedDatabase(t.db, name)
    const [created] = await t.security.client.$queryRaw`
      SELECT d.datname AS database,d.oid::text AS oid,d.datdba::text AS owner,
        c.system_identifier::text AS cluster FROM pg_database d CROSS JOIN pg_control_system() c
      WHERE d.datname=${name}`
    console.log(JSON.stringify({ event: 'owned_w05_database_created', ...created }))
    const url = new URL(t.db.url)
    url.pathname = '/' + name
    target = new DatabaseService(url.toString())
    await target.onModuleInit()
    const recovery = new PrivateRecoveryService(backup, t.security.witness, t.config, t.observer)
    const result = await recovery.restoreIsolated(manifest.id, target.client, url,
      new LocalPrivateObjectStore(join(root, 'target')))
    assert.deepEqual(result.missing, [])
    assert.notEqual(await t.security.ledger.recoveryEpoch(), t.security.epoch)
    assert.equal((await target.client.privateRecoveryState.findUniqueOrThrow({
      where: { singleton: true } })).status, 'isolated')
    await t.security.witness.verify()
    await p.ledger.verify()
    return { client: target.client, recovery,
      close: () => withTestCleanup(async () => {}, cleanup()) }
  } catch (e) {
    return withTestCleanup(async () => { throw e }, cleanup())
  }
}
