import test from 'node:test'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { authorizedCliFixture } from './helpers/authorized-cli.mjs'
import { randomUUID } from 'node:crypto'
import { keccak256, stringToHex } from 'viem'
import { paymentDigest } from '../dist/web3/payment-signer.js'
import { AuthService } from '../dist/auth/auth.service.js'
import { WalletAuthService } from '../dist/auth/wallet-auth.service.js'
import { readConfig } from '../dist/config.js'
import { PaymentIntentService } from '../dist/web3/payment-intent.service.js'
import { PostgresPaymentJournal } from '../dist/web3/payment-journal.js'
import { RefundJournal } from '../dist/web3/refund-journal.js'
import { RefundRecoveryService } from '../dist/web3/refund-recovery.service.js'
import { PrivateRecoveryService } from '../dist/delivery-files/private-recovery.js'
import { LocalPrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { setupPending, setupRefund } from './helpers/payment-recovery-epoch.mjs'

for (const publication of [false, true]) {
  test(`W04 signed CLI pending-payment: prepare before signing, expired refusal, same-run completion and fresh guard (publication=${publication})`, async (t) => {
    let issued, terms, challenge
    const f = await authorizedCliFixture(t, {
      seed: setupPending,
      publication,
      sourceReady: async (source) => {
        issued = await source.seed.create()
        challenge = await source.seed.wallets.createLoginChallenge(
          source.seed.bw.address,
          '127.0.0.9'
        )
        terms = await source.db.client.paymentOrderTerms.findUniqueOrThrow({
          where: { orderId: issued.orderId }
        })
        assert.equal(
          (await source.db.client.order.findUniqueOrThrow({ where: { id: issued.orderId } }))
            .status,
          'pending_payment'
        )
        const [independent] = await source.wallet.client
          .$queryRaw`SELECT "id" FROM "PaymentLedgerIntent" WHERE "id"=${issued.intentId}::uuid`
        assert.equal(independent.id, issued.intentId)
      }
    })
    await assert.rejects(readFile(f.signer), { code: 'EACCES' })
    await assert.rejects(readFile(f.pins.privateKeyFile), { code: 'EACCES' })
    await assert.rejects(readFile(f.ownerFile), { code: 'EACCES' })
    const unauthorized = await f.command(['--confirm-isolated-restore', f.backup.id])
    assert.equal(unauthorized.code, 1, unauthorized.output)
    assert.match(unauthorized.output, /AUTHORIZED_RESTORE_REQUIRED_USE_PREPARE_COMPLETE/)
    const [untouched] = await f.restored.target.client
      .$queryRaw`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=${f.db.schema}`
    assert.equal(untouched.n, 0)
    const malformedUrl = await f.command(
      ['--prepare-authorized-restore', f.backup.id, f.planFile, f.unsignedFile],
      {
        PRIVATE_RESTORE_DATABASE_URL_FILE: await f.put(
          'malformed-target-url',
          'postgresql://fixture:W04_SYNTHETIC_INVALID_URL_CANARY@['
        )
      }
    )
    assert.equal(malformedUrl.code, 1)
    assert.doesNotMatch(malformedUrl.output, /W04_SYNTHETIC_INVALID_URL_CANARY/)
    assert.match(malformedUrl.output, /AUTHORIZED_RESTORE_TARGET_URL/)
    const before = await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8')
    const started = Date.now()
    const prepared = await f.prepare()
    assert.equal(prepared.code, 0, prepared.output)
    const plan = await f.readPlan()
    assert.equal(plan.runId, f.runId)
    assert.equal(plan.backupId, f.backup.id)
    const gate = await f.restored.target.client.privateRecoveryState.findUniqueOrThrow({
      where: { singleton: true }
    })
    assert.equal(gate.status, 'isolated')
    assert.equal(gate.runId, f.runId)
    const original = await f.restored.target.client.paymentOrderTerms.findUniqueOrThrow({
      where: { orderId: issued.orderId }
    })
    assert.equal(original.recoveryEpoch, terms.recoveryEpoch)
    const epoch = async () =>
      (await f.wallet.client.$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta"`)[0]
        .recoveryEpoch
    assert.equal(await epoch(), terms.recoveryEpoch)
    assert.equal(await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8'), before)
    assert.deepEqual(await f.journalNames(), [])
    const unsigned = await f.readUnsigned()
    assert.ok(Date.parse(unsigned.issuedAt) >= started)
    assert.equal(Date.parse(unsigned.expiresAt) - Date.parse(unsigned.issuedAt), 300000)
    const material = await readFile(f.unsignedFile, 'utf8')
    const repeatedPrepare = await f.prepare()
    assert.equal(repeatedPrepare.code, 1, repeatedPrepare.output)
    assert.match(repeatedPrepare.output, /AUTHORIZED_RESTORE_MATERIAL_EXISTS/)
    const wrongRun = await f.command([
      '--complete-authorized-restore',
      randomUUID(),
      f.planFile,
      f.grantFile
    ])
    assert.equal(wrongRun.code, 1, wrongRun.output)
    const wrongSchema = new URL(f.restored.url)
    wrongSchema.searchParams.set('schema', 'public')
    const protectedSchema = await f.complete({
      PRIVATE_RESTORE_DATABASE_URL_FILE: await f.put('wrong-schema-url', wrongSchema.toString())
    })
    assert.equal(protectedSchema.code, 1, protectedSchema.output)
    assert.equal(await epoch(), terms.recoveryEpoch)
    assert.equal(f.requests(), 0)

    const expiredNow = Date.now()
    await f.signGrant((payload) => ({
      ...payload,
      issuedAt: new Date(expiredNow - 360000).toISOString(),
      expiresAt: new Date(expiredNow - 60000).toISOString()
    }))
    const expired = await f.complete()
    assert.equal(expired.code, 1, expired.output)
    assert.equal(await epoch(), terms.recoveryEpoch)
    assert.deepEqual(await f.journalNames(), [])
    assert.deepEqual(await readdir(f.used), [])
    assert.equal(
      await readFile(f.unsignedFile, 'utf8'),
      material,
      'no silent renewal of the issued unsigned material'
    )
    await f.signGrant((payload) => payload, 'bazaar-recovery-document-v1\n')
    const wrongPurpose = await f.complete()
    assert.equal(wrongPurpose.code, 1, wrongPurpose.output)
    assert.equal(f.journalNames().length, 0)
    assert.equal(f.requests(), 0)
    // Explicit external custodian signature of the originally prepared material.
    await f.signGrant()
    const completed = await f.complete()
    assert.equal(completed.code, 0, completed.output)
    assert.equal(await epoch(), plan.newEpoch)
    assert.equal(
      (
        await f.restored.target.client.privateRecoveryState.findUniqueOrThrow({
          where: { singleton: true }
        })
      ).status,
      'isolated'
    )
    assert.equal((await f.journalNames()).length, 1)
    assert.equal((await readdir(f.used)).length, 1)
    const [count] = await f.wallet.client
      .$queryRaw`SELECT count(*)::int AS n FROM "WalletLedgerEvent" WHERE "payload"->>'kind'='signed-epoch-transition-v1'`
    assert.equal(count.n, 1)
    const committedHead = await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8')
    // Clock substitution tests historical proof after expiry without waiting ten
    // wall-clock minutes; no production clock hook or grant rewrite is used.
    const clockFile = join(f.root, 'future-clock.mjs')
    await writeFile(
      clockFile,
      `const D=Date;globalThis.Date=class extends D{constructor(...a){super(...(a.length?a:[D.now()+600000]))}static now(){return D.now()+600000}}`,
      { mode: 0o600 }
    )
    await rm(f.grantFile)
    const future = { NODE_OPTIONS: '--import=' + clockFile }
    const retry = await f.complete(future)
    assert.equal(retry.code, 0, retry.output)
    assert.equal(await epoch(), plan.newEpoch)
    assert.equal(
      await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8'),
      committedHead
    )
    assert.equal((await f.journalNames()).length, 1)
    const next = await f.command(['--reconcile-references', f.runId], future)
    assert.equal(next.code, 0, next.output)
    assert.match(next.output, /references-reconciled/)
    // Follow-up real services use a fresh client with the unchanged pinned guard.
    const security = await f.guardedWallet(),
      client = f.restored.target.client
    const auth = new AuthService(
      client,
      readConfig({ DATABASE_URL: f.restored.url.toString() }),
      security.ledger
    )
    await assert.rejects(
      auth.authenticate('bazaar_session=' + f.seed.user.token),
      /UNAUTHENTICATED/
    )
    assert.ok(
      (await client.walletChallenge.findUniqueOrThrow({ where: { id: challenge.id } }))
        .invalidatedAt
    )
    const wallets = new WalletAuthService(client, auth, security.ledger, {
      ...security.config,
      appOrigin: 'http://localhost:3000',
      assertEoa: async () => {}
    })
    await assert.rejects(
      wallets.verifyLogin(
        challenge.id,
        challenge.message,
        await f.seed.bw.signMessage({ message: challenge.message }),
        '127.0.0.9'
      ),
      /INVALID_CREDENTIALS/
    )
    const buyer = await client.account.findUniqueOrThrow({ where: { id: f.seed.f.buyer } })
    const user = await auth.login(buyer.loginName, 'Virtual-T04-buyer-password', '127.0.0.3')
    const journal = new PostgresPaymentJournal(security.client, f.wallet.id)
    const service = new PaymentIntentService(
      client,
      auth,
      f.seed.payout,
      security.ledger,
      journal,
      f.seed.signer,
      f.seed.observer,
      f.seed.config,
      async () => {},
      f.seed.now
    )
    f.seed.setChain({ timestamp: issued.permit.payDeadline })
    assert.equal((await service.read(user, issued.intentId)).signature, issued.signature)
    assert.equal((await service.reconcile(user, issued.intentId)).status, 'expired')
    const replacementKey = randomUUID()
    const replacement = await service.replaceIntent(
      user,
      issued.orderId,
      replacementKey,
      issued.intentId
    )
    assert.deepEqual(
      await service.replaceIntent(user, issued.orderId, replacementKey, issued.intentId),
      replacement
    )
    for (const field of [
      'buyer',
      'seller',
      'refundAddress',
      'stockId',
      'stockGeneration',
      'previousOrderId',
      'amountAtoms',
      'commitmentHash'
    ])
      assert.equal(replacement.permit[field], issued.permit[field])
    assert.deepEqual(
      await client.paymentOrderTerms.findUniqueOrThrow({ where: { orderId: issued.orderId } }),
      terms
    )
    const [newIntent] = await security.client
      .$queryRaw`SELECT "recoveryEpoch" FROM "PaymentLedgerIntent" WHERE "id"=${replacement.intentId}::uuid`
    assert.equal(newIntent.recoveryEpoch, plan.newEpoch)
    const [oldRecord] = await security.client
      .$queryRaw`SELECT "id","orderId","listingId","stockId","scope","digest","termsHash","recoveryEpoch","permit","previousIntentId" FROM "PaymentLedgerIntent" WHERE "id"=${issued.intentId}::uuid`
    await assert.rejects(journal.authorize(oldRecord), /WALLET_UNAVAILABLE/)
    const unknown = { ...oldRecord, id: randomUUID(), previousIntentId: oldRecord.id }
    unknown.permit = {
      ...oldRecord.permit,
      intentId: keccak256(stringToHex('bazaar:intent:' + unknown.id))
    }
    unknown.digest = paymentDigest(unknown.permit)
    await assert.rejects(journal.authorize(unknown), /WALLET_UNAVAILABLE/)
    await assert.rejects(journal.prepareReconciliation(unknown), /WALLET_UNAVAILABLE/)
    f.seed.setChain({ timestamp: replacement.permit.payDeadline })
    assert.equal((await service.reconcile(user, replacement.intentId)).status, 'expired')
    await service.closeOrder(user, issued.orderId, randomUUID())
    assert.equal(
      (await client.order.findUniqueOrThrow({ where: { id: issued.orderId } })).status,
      'cancelled'
    )
    assert.equal((await client.testnetStock.findFirstOrThrow()).state, 'free')
    await security.witness.verify()
  })
}

// A lost acknowledgement must never cause a second authorization operation.
for (const reply of ['hold', 'lost', 'malformed']) {
  test(`custodian pipe ${reply} leaves a single spent/hold attempt`, async () => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { createPipeEpochConsumption } from './scripts/authorized-restore-runtime.mjs'
      const receipt = { nonce:'00000000-0000-0000-0000-000000000001' }
      const c = createPipeEpochConsumption({ fd: 3 })
      for (let i=0;i<2;i++) {
        try { await c.consume(receipt); process.exitCode=2 }
        catch(e) { if(e.message!=='AUTHORIZED_RESTORE_CUSTODIAN_HOLD') throw e }
      }
    `
      ],
      { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }
    )
    let requests = 0,
      output = ''
    child.stderr.on('data', (b) => {
      output += b
    })
    child.stdio[3].on('data', () => {
      requests++
      if (reply === 'lost') child.stdio[3].destroy()
      else child.stdio[3].end(reply === 'hold' ? '{"status":"hold"}\n' : '{invalid}\n')
    })
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    assert.equal(code, 0, output)
    assert.equal(requests, 1)
  })
}

test('W04 real custodian spent nonce survives lost acknowledgement and explicit CLI retry', async (t) => {
  const f = await authorizedCliFixture(t)
  const [old] = await f.wallet.client.$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta"`
  assert.equal((await f.prepare()).code, 0)
  await f.signGrant()
  const failed = await f.complete({}, { dropResponse: true })
  assert.equal(failed.code, 1, failed.output)
  assert.equal(f.requests(), 1, 'no implicit authorization retry')
  assert.equal(f.journalNames().length, 1)
  assert.ok(
    f.custodyNames().length > 0,
    'independent signed proof is durable despite lost response'
  )
  assert.deepEqual(await readdir(f.used), [])
  assert.equal(
    (await f.wallet.client.$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta"`)[0]
      .recoveryEpoch,
    old.recoveryEpoch
  )
  const retry = await f.complete()
  assert.equal(retry.code, 1, retry.output)
  assert.equal(f.requests(), 2, 'only the explicit fresh CLI attempt sends one more request')
  assert.equal(f.journalNames().length, 1)
  assert.equal(
    (
      await f.wallet.client
        .$queryRaw`SELECT count(*)::int AS n FROM "WalletLedgerEvent" WHERE "payload"->>'kind'='signed-epoch-transition-v1'`
    )[0].n,
    0
  )
  assert.equal(
    (
      await f.restored.target.client.privateRecoveryState.findUniqueOrThrow({
        where: { singleton: true }
      })
    ).status,
    'isolated'
  )
})

test('W04 committed epoch resumes interrupted business projection without grant or another rotation', async (t) => {
  const f = await authorizedCliFixture(t, {
    seed: setupPending,
    sourceReady: async (f) => {
      await f.seed.create()
    }
  })
  assert.equal((await f.prepare()).code, 0)
  const client = f.restored.target.client
  await client.$executeRawUnsafe(
    `CREATE FUNCTION cli_projection_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'CLI_PROJECTION_INTERRUPTED'; END $$`
  )
  await client.$executeRawUnsafe(
    `CREATE TRIGGER cli_projection_fail BEFORE UPDATE ON "WalletIdentity" FOR EACH ROW EXECUTE FUNCTION cli_projection_fail()`
  )
  await f.signGrant()
  const failed = await f.complete()
  assert.equal(failed.code, 1, failed.output)
  const plan = await f.readPlan()
  assert.equal(
    (await f.wallet.client.$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta"`)[0]
      .recoveryEpoch,
    plan.newEpoch
  )
  const head = await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8')
  assert.equal(f.journalNames().length, 1)
  assert.equal((await readdir(f.used)).length, 1)
  await client.$executeRawUnsafe(`DROP TRIGGER cli_projection_fail ON "WalletIdentity"`)
  await client.$executeRawUnsafe(`DROP FUNCTION cli_projection_fail()`)
  await rm(f.grantFile)
  const retry = await f.complete()
  assert.equal(retry.code, 0, retry.output)
  assert.equal(await readFile(join(f.env.WEB3_SECURITY_WITNESS_DIR, 'head.json'), 'utf8'), head)
  assert.equal(f.requests(), 1)
  assert.equal(f.journalNames().length, 1)
  assert.equal(await client.session.count({ where: { revokedAt: null } }), 0)
})

test('W04 CLI never-delivered Refunded: independent exit commits before exact next-generation projection', async (t) => {
  const f = await authorizedCliFixture(t, { seed: setupRefund })
  assert.equal(f.seed.order.state, 'Refunded')
  assert.equal(f.seed.order.deliveredAt, '0')
  assert.deepEqual(await f.seed.exitRows(), [])
  assert.equal((await f.prepare()).code, 0)
  await f.signGrant()
  const completed = await f.complete()
  assert.equal(completed.code, 0, completed.output)
  const security = await f.guardedWallet(),
    client = f.restored.target.client
  // The restore remains isolated. Follow-up recovery validation uses the real
  // service and explicit deterministic chain observations, not Sepolia RPC.
  const recovery = new PrivateRecoveryService(
    f.backupService,
    security.witness,
    f.seed.config,
    f.seed.observer
  )
  await recovery.open(client, new LocalPrivateObjectStore(join(f.root, 'objects')))
  const journal = new PostgresPaymentJournal(security.client, f.wallet.id)
  const exits = new RefundJournal(security.client, f.wallet.id)
  const service = new RefundRecoveryService(client, f.seed.observer, journal, exits)
  await assert.rejects(
    service.runOnce({
      checkpoint: async (stage) => {
        if (stage === 'after-refund-ledger-commit') {
          assert.equal((await f.seed.exitRows()).length, 1)
          assert.equal((await client.testnetStock.findFirstOrThrow()).state, 'protected')
          throw new Error('CLI_REFUND_AFTER_INDEPENDENT_COMMIT')
        }
      }
    }),
    /CLI_REFUND_AFTER_INDEPENDENT_COMMIT/
  )
  const exit = (await f.seed.exitRows())[0]
  assert.equal(exit.neverRegistered, true)
  assert.equal(exit.nextGeneration, '1')
  const occupied = randomUUID()
  await client.order.create({
    data: {
      id: occupied,
      listingId: f.seed.f.listing.id,
      buyerId: f.seed.f.buyer,
      sellerId: f.seed.f.seller,
      settlementMode: 'testnet_escrow'
    }
  })
  await client.testnetStock.update({
    where: { listingId: f.seed.f.listing.id },
    data: { activeOrderId: occupied, state: 'reserved' }
  })
  assert.equal((await service.apply(exit)).status, 'superseded')
  assert.equal((await client.testnetStock.findFirstOrThrow()).activeOrderId, occupied)
  await client.testnetStock.update({
    where: { listingId: f.seed.f.listing.id },
    data: { activeOrderId: f.seed.orderId, state: 'protected' }
  })
  assert.equal((await service.runOnce()).applied, 1)
  const stock = await client.testnetStock.findFirstOrThrow()
  assert.equal(stock.state, 'free')
  assert.equal(stock.generation, '1')
  assert.equal(stock.previousOrderId, f.seed.terms.orderId)
  assert.equal(await client.refundInventoryTransition.count(), 1)
  assert.deepEqual((await f.seed.exitRows())[0], exit)
  await security.witness.verify()
})
