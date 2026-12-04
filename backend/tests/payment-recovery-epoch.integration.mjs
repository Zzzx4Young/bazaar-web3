import test from 'node:test'
import { withTestCleanup } from './helpers/owned-database.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keccak256, stringToHex } from 'viem'
import { AuthService } from '../dist/auth/auth.service.js'
import { WalletAuthService } from '../dist/auth/wallet-auth.service.js'
import { readConfig } from '../dist/config.js'
import { PaymentIntentService } from '../dist/web3/payment-intent.service.js'
import { paymentDigest } from '../dist/web3/payment-signer.js'
import * as implementation from '../dist/web3/refund-recovery.service.js'
import { LocalPrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { setupPending, setupRefund, restored } from './helpers/payment-recovery-epoch.mjs'
const h = n => '0x' + n.toString(16).padStart(64, '0')
const id = (kind, value) => keccak256(stringToHex('bazaar:' + kind + ':' + value))

for (const operation of ['close', 'replace']) test(
  'W05 pending-payment real restore: old auth rejected; exact history can reconcile and ' + operation,
  { timeout: 120000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'bazaar-w05-'))
    const t = await setupPending({ witnessDirectory: root })
    let r, mainError
    try {
      const old = await t.create()
      const challenge = await t.wallets.createLoginChallenge(t.bw.address, '127.0.0.9')
      r = await restored(t, root)
      console.log(JSON.stringify({ event: 'w05_pending_restore', operation,
        orderId: old.orderId, intentId: old.intentId, stockId: old.permit.stockId,
        status: (await r.client.order.findUniqueOrThrow({ where: { id: old.orderId } })).status,
        originEpoch: t.security.epoch, currentEpoch: await t.security.ledger.recoveryEpoch() }))
      const auth = new AuthService(r.client, readConfig({ DATABASE_URL: t.db.url.toString() }), t.security.ledger)
      await assert.rejects(auth.authenticate('bazaar_session=' + t.user.token), /UNAUTHENTICATED/)
      const restoredChallenge = await r.client.walletChallenge.findUniqueOrThrow({ where: { id: challenge.id } })
      assert.ok(restoredChallenge.invalidatedAt)
      const wallets = new WalletAuthService(r.client, auth, t.security.ledger, {
        ...t.config, appOrigin: 'http://localhost:3000', assertEoa: async () => {}
      })
      await assert.rejects(wallets.verifyLogin(challenge.id, challenge.message,
        await t.bw.signMessage({ message: challenge.message }), '127.0.0.9'), /INVALID_CREDENTIALS/)
      const buyer = await r.client.account.findUniqueOrThrow({ where: { id: t.f.buyer } })
      const user = await auth.login(buyer.loginName, 'Virtual-T04-buyer-password', '127.0.0.3')
      const service = new PaymentIntentService(r.client, auth, t.payout, t.security.ledger,
        t.journal, t.signer, t.observer, t.config, async () => {}, t.now)
      t.setChain({ timestamp: old.permit.payDeadline })
      assert.equal((await service.read(user, old.intentId)).signature, old.signature)
      assert.equal((await service.reconcile(user, old.intentId)).status, 'expired')
      const [originalRecord] = await t.security.client.$queryRaw`SELECT "id","orderId","listingId","stockId","scope","digest","termsHash","recoveryEpoch","permit","previousIntentId" FROM "PaymentLedgerIntent" WHERE "id"=${old.intentId}::uuid`
      await assert.rejects(t.journal.authorize(originalRecord), /WALLET_UNAVAILABLE/)

      if (operation === 'replace') {
        const replaceKey = randomUUID()
        const next = await service.replaceIntent(user, old.orderId, replaceKey, old.intentId)
        assert.deepEqual(await service.replaceIntent(user, old.orderId, replaceKey, old.intentId), next)
        assert.notEqual(next.intentId, old.intentId)
        for (const field of ['buyer','seller','refundAddress','stockId','stockGeneration','previousOrderId','amountAtoms','commitmentHash'])
          assert.equal(next.permit[field], old.permit[field])
        const [issued] = await t.security.client.$queryRaw`SELECT "recoveryEpoch" FROM "PaymentLedgerIntent" WHERE "id"=${next.intentId}::uuid`
        assert.equal(issued.recoveryEpoch, await t.security.ledger.recoveryEpoch())
        assert.equal((await r.client.paymentOrderTerms.findUniqueOrThrow({ where: { orderId: old.orderId } })).recoveryEpoch, t.security.epoch)
        t.setChain({ timestamp: next.permit.payDeadline })
        assert.equal((await service.reconcile(user, next.intentId)).status, 'expired')
      }
      await service.closeOrder(user, old.orderId, randomUUID())
      assert.equal((await r.client.order.findUniqueOrThrow({ where: { id: old.orderId } })).status, 'cancelled')
      assert.equal((await r.client.testnetStock.findFirstOrThrow()).state, 'free')
      await t.security.witness.verify()
    } catch (error) { mainError = error }
    finally {
      await withTestCleanup(async () => { if (mainError) throw mainError }, [
        ['restored-resources', async () => r?.close()],
        ['source-resources', () => t.close()],
        ['test-root', () => rm(root, { recursive: true, force: true })]
      ])
    }
  })

test('W05 never-delivered Refunded real restore: independent exit precedes exact successor inventory',
  { timeout: 120000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'bazaar-w05-refund-'))
    const t = await setupRefund({ witnessDirectory: root })
    let r, mainError
    try {
      assert.equal(t.order.state, 'Refunded')
      assert.equal(t.order.deliveredAt, '0')
      r = await restored(t, root)
      // Exercise the actual validation/open gate before the refund worker.
      // This is an empty-object local fixture, not full recovery/RTO acceptance.
      await r.recovery.open(r.client, new LocalPrivateObjectStore(join(root, 'target')))
      const service = new implementation.RefundRecoveryService(r.client, t.observer, t.journal, t.exits)
      await assert.rejects(service.runOnce({ checkpoint: async stage => {
        if (stage === 'after-refund-ledger-commit') {
          assert.equal((await t.exitRows()).length, 1)
          assert.equal((await r.client.testnetStock.findFirstOrThrow()).state, 'protected')
          throw new Error('W05 fail after independent commit')
        }
      } }), /W05 fail after independent commit/)
      const exit = (await t.exitRows())[0]
      console.log(JSON.stringify({ event: 'w05_undelivered_refund', orderId: t.orderId,
        chainOrderId: t.terms.orderId, deliveredAt: t.order.deliveredAt,
        stockId: exit.stockId, generation: exit.generation, nextGeneration: exit.nextGeneration,
        originEpoch: exit.recoveryEpoch, currentEpoch: await t.security.ledger.recoveryEpoch(),
        basisHash: exit.basisHash, ledgerBeforeBusiness: true }))
      assert.equal(exit.recoveryEpoch, t.security.epoch)
      assert.equal(exit.neverRegistered, true)
      for (const patch of [
        { recoveryEpoch: randomUUID() }, { digest: h(99) },
        { termsHash: h(99) }, { previousIntentId: randomUUID() }
      ]) await assert.rejects(t.exits.record({ ...exit.evidence,
        record: { ...exit.evidence.record, ...patch } }))
      const basis = await r.client.chainSnapshot.findFirstOrThrow()
      await r.client.chainSnapshot.deleteMany()
      await assert.rejects(service.runOnce(), /refund accepted manifest missing/)
      assert.equal((await r.client.testnetStock.findFirstOrThrow()).state, 'protected')
      await r.client.chainSnapshot.create({ data: basis })
      const occupied = randomUUID()
      await r.client.order.create({ data: { id: occupied, listingId: t.f.listing.id,
        buyerId: t.f.buyer, sellerId: t.f.seller, settlementMode: 'testnet_escrow' } })
      await r.client.testnetStock.update({ where: { listingId: t.f.listing.id },
        data: { activeOrderId: occupied, state: 'reserved' } })
      assert.equal((await service.apply(exit)).status, 'superseded')
      assert.equal((await r.client.testnetStock.findFirstOrThrow()).activeOrderId, occupied)
      await r.client.testnetStock.update({ where: { listingId: t.f.listing.id },
        data: { activeOrderId: t.orderId, state: 'protected' } })
      assert.equal((await service.runOnce()).applied, 1)
      const stock = await r.client.testnetStock.findFirstOrThrow()
      assert.equal(stock.state, 'free')
      assert.equal(stock.generation, '1')
      assert.equal(stock.previousOrderId, t.terms.orderId)
      assert.equal(await r.client.refundInventoryTransition.count(), 1)
      assert.deepEqual((await t.exitRows())[0], exit)
      await t.security.witness.verify()
    } catch (error) { mainError = error }
    finally {
      await withTestCleanup(async () => { if (mainError) throw mainError }, [
        ['restored-resources', async () => r?.close()],
        ['source-resources', () => t.close()],
        ['test-root', () => rm(root, { recursive: true, force: true })]
      ])
    }
  })

test('W05 journal real restore: full historical match only; unknown old issuance and changed tuple/epoch rejected',
  { timeout: 120000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'bazaar-w05-authority-'))
    const t = await setupPending({ witnessDirectory: root })
    let r, mainError
    try {
      const old = await t.create()
      r = await restored(t, root)
      const [record] = await t.security.client.$queryRaw`SELECT "id","orderId","listingId","stockId","scope","digest","termsHash","recoveryEpoch","permit","previousIntentId" FROM "PaymentLedgerIntent" WHERE "id"=${old.intentId}::uuid`
      await t.journal.prepareReconciliation(record)
      const state = await t.observer.readIntent(record.permit)
      for (const forged of [
        { ...record, recoveryEpoch: randomUUID() },
        { ...record, digest: h(99) },
        { ...record, termsHash: h(99) },
        { ...record, stockId: h(99) },
        { ...record, orderId: randomUUID() },
        { ...record, previousIntentId: randomUUID() },
        { ...record, permit: { ...record.permit, buyer: '0x' + '7'.repeat(40), refundAddress: '0x' + '7'.repeat(40) } }
      ]) {
        await assert.rejects(t.journal.prepareReconciliation(forged), /WALLET_UNAVAILABLE/)
        await assert.rejects(t.journal.resolve(forged, 'invalid', state), /WALLET_UNAVAILABLE/)
        await assert.rejects(t.journal.bindOrderEpoch(forged, old.intentId), /WALLET_UNAVAILABLE/)
      }
      const unknown = { ...record, id: randomUUID(), previousIntentId: record.id }
      unknown.permit = { ...record.permit, intentId: id('intent', unknown.id) }
      unknown.digest = paymentDigest(unknown.permit)
      await assert.rejects(t.journal.authorize(unknown), /WALLET_UNAVAILABLE/)
      await assert.rejects(t.journal.prepareReconciliation(unknown), /WALLET_UNAVAILABLE/)
      await assert.rejects(t.journal.bindOrderEpoch(unknown, old.intentId), /WALLET_UNAVAILABLE/)
      await assert.rejects(t.journal.bindOrderEpoch(record, randomUUID()), /WALLET_UNAVAILABLE/)
      t.setChain({ timestamp: old.permit.payDeadline })
      await t.journal.resolve(record, 'invalid', await t.observer.readIntent(record.permit))
      await assert.rejects(t.journal.authorize(record), /WALLET_UNAVAILABLE/)
      // Even after invalidity, a caller cannot simply introduce another old-epoch signature.
      await assert.rejects(t.journal.authorize(unknown), /WALLET_UNAVAILABLE/)
      await assert.rejects(t.journal.bindOrderEpoch(unknown, old.intentId), /WALLET_UNAVAILABLE/)
      assert.equal((await t.security.client.$queryRaw`SELECT count(*)::int AS n FROM "PaymentLedgerIntent"`)[0].n, 1)
      await t.security.witness.run(tx => tx.$executeRaw`DELETE FROM "PaymentLedgerHead"`)
      await assert.rejects(t.journal.prepareReconciliation(record), /WALLET_UNAVAILABLE/)
      await assert.rejects(t.journal.resolve(record, 'invalid', state), /WALLET_UNAVAILABLE/)
      await t.security.witness.verify()
    } catch (error) { mainError = error }
    finally {
      await withTestCleanup(async () => { if (mainError) throw mainError }, [
        ['restored-resources', async () => r?.close()],
        ['source-resources', () => t.close()],
        ['test-root', () => rm(root, { recursive: true, force: true })]
      ])
    }
  })
