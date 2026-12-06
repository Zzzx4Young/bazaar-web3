import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, readdir, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { keccak256, stringToHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { authorizedCliFixture } from './helpers/authorized-cli.mjs'
import { setupPending } from './helpers/payment-recovery-epoch.mjs'
import { AuthService } from '../dist/auth/auth.service.js'
import { WalletAuthService } from '../dist/auth/wallet-auth.service.js'
import { readConfig } from '../dist/config.js'
import { PaymentIntentService } from '../dist/web3/payment-intent.service.js'
import { PostgresPaymentJournal } from '../dist/web3/payment-journal.js'
import { RefundJournal } from '../dist/web3/refund-journal.js'
import { RefundRecoveryService } from '../dist/web3/refund-recovery.service.js'
import { PrivateRecoveryService } from '../dist/delivery-files/private-recovery.js'
import { GaragePrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { DownloadService } from '../dist/delivery-files/download.service.js'
import { EvidenceService } from '../dist/evidence/evidence.service.js'
import { chainScope, deploymentDigest } from '../dist/web3/escrow-projector.js'
import { fileManifest, commitment, bytes32 } from '../dist/delivery-files/authorization.js'
import { deliveryTypedData } from '../dist/delivery-files/delivery-signing.js'
import { reconcilePrivateReferences } from '../dist/delivery-files/lifecycle-references.js'

const zero = '0x' + '0'.repeat(64)
const h = (n) => '0x' + n.toString(16).padStart(64, '0')
const chainIdHash = (kind, value) => keccak256(stringToHex('bazaar:' + kind + ':' + value))
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

const garageConfig =
  process.env.PRIVATE_GARAGE_ENDPOINT &&
  process.env.PRIVATE_GARAGE_BUCKET &&
  process.env.PRIVATE_GARAGE_RESTORE_BUCKET &&
  process.env.PRIVATE_GARAGE_ACCESS_KEY_ID &&
  process.env.PRIVATE_GARAGE_SECRET_KEY
    ? {
        endpoint: process.env.PRIVATE_GARAGE_ENDPOINT,
        bucket: process.env.PRIVATE_GARAGE_BUCKET,
        restoreBucket: process.env.PRIVATE_GARAGE_RESTORE_BUCKET,
        accessKeyId: process.env.PRIVATE_GARAGE_ACCESS_KEY_ID,
        secretAccessKey: process.env.PRIVATE_GARAGE_SECRET_KEY
      }
    : null

async function createDigitalListing(source, title) {
  const { db, seed } = source
  const template = await db.client.listing.findUniqueOrThrow({ where: { id: seed.f.listing.id } })
  const listing = await db.client.listing.create({
    data: {
      sellerId: seed.f.seller,
      title,
      description: title + ' fixture',
      category: template.category,
      type: 'digital',
      saleMode: 'one_off',
      priceAmount: '10',
      currency: template.currency,
      publicationStatus: 'published',
      licenseDescription: template.licenseDescription,
      contentVersion: template.contentVersion,
      commitment: template.commitment,
      commitmentVersion: template.commitmentVersion,
      version: 1
    }
  })
  await db.client.digitalInventory.create({ data: { listingId: listing.id } })
  const priced = await seed.listings.edit(seed.f.seller, listing.id, 1, {
    testnetPriceAmount: '1.000001'
  })
  return { ...listing, version: priced.version }
}

async function seedOrderWithTerms(source, listing, _label, orderStatus) {
  const { db, seed } = source
  const created = await seed.service.createOrder(seed.user, randomUUID(), {
    listingId: listing.id,
    version: listing.version
  })
  const orderId = created.orderId
  const intentId = created.intentId
  const termsRow = await db.client.paymentOrderTerms.findUniqueOrThrow({ where: { orderId } })
  const terms = termsRow.terms
  await db.client.$transaction(async (tx) => {
    await tx.order.update({ where: { id: orderId }, data: { status: orderStatus } })
    await tx.paymentIntentState.update({ where: { intentId }, data: { status: 'funded' } })
    await tx.testnetStock.update({
      where: { listingId: listing.id },
      data: { state: 'protected' }
    })
    if (orderStatus === 'completed') {
      await tx.digitalInventory.update({
        where: { listingId: listing.id },
        data: { availability: 'sold', version: { increment: 1 } }
      })
    }
  })
  return {
    orderId,
    intentId,
    chainOrderId: terms.orderId,
    stockId: terms.stockId,
    terms,
    termsHash: termsRow.termsHash,
    permit: created.permit,
    listing
  }
}

async function uploadReadyObjectToGarage(source, { orderId, ownerId, purpose, filename, contentType, bytes }) {
  const uploadId = randomUUID()
  const checkId = randomUUID()
  const versionId = randomUUID()
  const objectKey = `objects/${ownerId}/${uploadId}`
  const hash = sha256(bytes)
  const receipt = await source.sourceStore.putOnce(
    objectKey,
    Readable.from([bytes]),
    bytes.length,
    contentType
  )
  assert.equal(receipt.sha256, hash)
  assert.equal(receipt.bytes, bytes.length)

  await source.db.client.privateUpload.create({
    data: {
      id: uploadId,
      accountId: ownerId,
      orderId,
      purpose,
      key: randomUUID(),
      requestHash: sha256(Buffer.from(uploadId)),
      tokenHash: sha256(Buffer.from('tok-' + uploadId)),
      filename,
      contentType,
      declaredBytes: bytes.length,
      actualBytes: bytes.length,
      sha256: hash,
      objectKey,
      status: 'ready',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
      checkId
    }
  })
  await source.db.client.privateFileCheck.create({
    data: { id: checkId, uploadId, report: { status: 'clean' } }
  })
  await source.db.client.privateFileVersion.create({
    data: {
      id: versionId,
      uploadId,
      orderId,
      ownerId,
      purpose,
      objectKey,
      objectVersion: uploadId,
      sha256: hash,
      byteSize: bytes.length,
      contentType,
      filename,
      checkId
    }
  })
  return { uploadId, checkId, versionId, objectKey, sha256: hash, bytes, filename, contentType }
}

test('GAP-B2-01 / T08 / T10 / A20 / A26-A28: 4-order combined real PG + Garage + UID-separated CLI + independent gateway recovery', async (t) => {
  assert.ok(garageConfig, 'Run via scripts/with-private-file-test.mjs with PRIVATE_GARAGE_RESTORE_BUCKET set')

  let pendingIssued, pendingTerms, pendingChallenge
  let undeliveredRefund, releasedOrder, deliveredRefund
  let releasedV1, releasedV2, deliveredObj, evidenceObj, evidenceRowId
  let observedOrders = new Map()
  let deployment

  const f = await authorizedCliFixture(t, {
    seed: setupPending,
    garage: garageConfig,
    sourceReady: async (source) => {
      const { db, p, seed } = source
      const scope = chainScope(seed.config)
      // 1. Pending payment order (from setupPending) — create before seeding chainCheckpoint/projections
      pendingIssued = await seed.create()
      pendingChallenge = await seed.wallets.createLoginChallenge(seed.bw.address, '127.0.0.9')
      pendingTerms = await db.client.paymentOrderTerms.findUniqueOrThrow({
        where: { orderId: pendingIssued.orderId }
      })
      assert.equal(
        (await db.client.order.findUniqueOrThrow({ where: { id: pendingIssued.orderId } })).status,
        'pending_payment'
      )

      // Create orders 2, 3, 4 via real PaymentIntentService before creating scanCheckpoint
      const undeliveredListing = await createDigitalListing(source, 'Order2 Undelivered Refund')
      undeliveredRefund = await seedOrderWithTerms(source, undeliveredListing, 'undelivered-refund', 'refunded')
      const releasedListing = await createDigitalListing(source, 'Order3 Released Exact Version')
      releasedOrder = await seedOrderWithTerms(source, releasedListing, 'released-exact', 'completed')
      const deliveredListing = await createDigitalListing(source, 'Order4 Delivered Refunded')
      deliveredRefund = await seedOrderWithTerms(source, deliveredListing, 'delivered-refund', 'refunded')
      await db.client.digitalInventory.update({
        where: { listingId: deliveredListing.id },
        data: { availability: 'refund_hold', version: { increment: 1 } }
      })

      deployment = {
        deploymentBlock: '0',
        escrowCodeHash: h(1),
        tokenCodeHash: h(2),
        administrator: '0x' + '3'.repeat(40),
        arbitrator: '0x' + '4'.repeat(40)
      }
      seed.config.chainDeployment = deployment
      const depDigest = deploymentDigest(seed.config, deployment)

      await db.client.privateFileGlobal.upsert({
        where: { singleton: true },
        create: { singleton: true, policyHash: sha256(Buffer.from('local-policy')) },
        update: {}
      })
      await db.client.scanCheckpoint.create({
        data: {
          scope,
          deploymentBlock: 0n,
          height: 10n,
          hash: h(13),
          configHash: depDigest,
          status: 'active',
          globals: {
            outstanding: '0',
            totalDeposited: '3000003',
            totalPaid: '3000003',
            balance: '0',
            paused: false
          },
          updatedAt: new Date()
        }
      })

      // 2. Undelivered Refunded order projection + chain block/snapshot/stock/events
      const undeliveredFundedAt = 100
      const undeliveredObs = {
        orderId: undeliveredRefund.chainOrderId,
        state: 'Refunded',
        buyer: undeliveredRefund.terms.buyer,
        refundAddress: undeliveredRefund.terms.refundAddress,
        seller: undeliveredRefund.terms.seller,
        amountAtoms: undeliveredRefund.terms.amountAtoms,
        stockId: undeliveredRefund.stockId,
        generation: '0',
        fundedAt: String(undeliveredFundedAt),
        deliveredAt: '0',
        disputedAt: '0',
        credentialId: zero,
        deliveryVersion: zero,
        manifestCommitment: zero,
        termsHash: undeliveredRefund.termsHash
      }
      const makeChainEvent = (name, height, args) => ({
        name,
        args,
        height: String(height),
        blockHash: h(height),
        txHash: h(height + 1000),
        txIndex: '0',
        logIndex: '0'
      })
      const undeliveredDepositEv = makeChainEvent('Deposited', 5, {
        orderId: undeliveredRefund.chainOrderId,
        intentId: undeliveredRefund.permit.intentId,
        stockId: undeliveredRefund.stockId,
        generation: '0',
        buyer: undeliveredRefund.terms.buyer,
        refundAddress: undeliveredRefund.terms.refundAddress,
        seller: undeliveredRefund.terms.seller,
        token: undeliveredRefund.terms.token,
        amountAtoms: undeliveredRefund.terms.amountAtoms,
        timestamp: String(undeliveredFundedAt),
        deliveryDeadline: String(undeliveredFundedAt + 259200),
        termsHash: undeliveredRefund.termsHash
      })
      const undeliveredRefundEv = makeChainEvent('Refunded', 9, {
        orderId: undeliveredRefund.chainOrderId,
        recipient: undeliveredRefund.terms.buyer,
        token: undeliveredRefund.terms.token,
        amountAtoms: undeliveredRefund.terms.amountAtoms,
        timestamp: String(undeliveredFundedAt + 259200),
        reason: '2',
        reasonCommitment: zero
      })
      observedOrders.set(undeliveredRefund.chainOrderId, undeliveredObs)
      observedOrders.set('__undeliveredEvents', [undeliveredDepositEv, undeliveredRefundEv])
      await db.client.chainBlock.create({
        data: {
          scope,
          height: 10n,
          hash: h(13),
          parentHash: h(12),
          timestamp: 110n
        }
      })
      await db.client.chainSnapshot.create({
        data: {
          scope,
          height: 10n,
          hash: h(13),
          ordersHash: 'a'.repeat(64),
          stocksHash: 'b'.repeat(64),
          globals: {
            outstanding: '0',
            totalDeposited: '3000003',
            totalPaid: '3000003',
            balance: '0',
            paused: false
          }
        }
      })
      await db.client.escrowProjection.create({
        data: {
          scope,
          chainOrderId: undeliveredRefund.chainOrderId,
          businessOrderId: undeliveredRefund.orderId,
          stockId: undeliveredRefund.stockId,
          amountAtoms: undeliveredRefund.terms.amountAtoms,
          state: 'Refunded',
          data: undeliveredObs,
          height: 10n,
          blockHash: h(13),
          downloadEnabled: false
        }
      })
      await db.client.chainStockProjection.create({
        data: {
          scope,
          stockId: undeliveredRefund.stockId,
          occupant: undeliveredRefund.chainOrderId,
          generation: '0',
          status: 'refundable_unregistered',
          height: 10n,
          blockHash: h(13)
        }
      })
      for (const ev of [undeliveredDepositEv, undeliveredRefundEv]) {
        await db.client.chainEvent.create({
          data: { ...ev, scope, height: BigInt(ev.height), txIndex: 0n, logIndex: 0n }
        })
      }

      // 3. Released order with TWO real Garage versions: V1 (registered exact version) and V2 (unregistered)
      releasedV1 = await uploadReadyObjectToGarage(source, {
        orderId: releasedOrder.orderId,
        ownerId: seed.f.seller,
        purpose: 'delivery',
        filename: 'exact-v1.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4\nExact Registered V1 Payload ' + releasedOrder.orderId + '\n%%EOF\n')
      })
      releasedV2 = await uploadReadyObjectToGarage(source, {
        orderId: releasedOrder.orderId,
        ownerId: seed.f.seller,
        purpose: 'delivery',
        filename: 'unregistered-v2.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4\nUnregistered V2 Payload MUST NOT BE SERVED\n%%EOF\n')
      })
      const v1CredId = chainIdHash('cred', releasedV1.versionId)
      const v1DelivVer = bytes32(releasedV1.versionId)
      const v1VersionRow = await db.client.privateFileVersion.findUniqueOrThrow({
        where: { id: releasedV1.versionId }
      })
      const v1Salt = 'a'.repeat(64)
      const v1Manifest = fileManifest(v1VersionRow)
      const v1Commit = commitment(v1Manifest, v1Salt)
      const deliverySigner = privateKeyToAccount(generatePrivateKey())
      const v1Permit = {
        schemaVersion: 1,
        credentialId: v1CredId,
        orderId: releasedOrder.chainOrderId,
        seller: releasedOrder.terms.seller,
        deliveryVersion: v1DelivVer,
        manifestCommitment: v1Commit,
        issuedAt: '100',
        expiresAt: '9999999999',
        signerKeyId: h(77)
      }
      const v1Sig = await deliverySigner.signTypedData(deliveryTypedData(v1Permit, seed.config))
      const v1MappingId = randomUUID()
      await db.client.deliveryMapping.create({
        data: {
          id: v1MappingId,
          orderId: releasedOrder.orderId,
          actorId: seed.f.seller,
          key: randomUUID(),
          versionId: releasedV1.versionId,
          chainId: seed.config.chainId,
          escrow: seed.config.escrow,
          chainOrderId: releasedOrder.chainOrderId,
          credentialId: v1CredId,
          deliveryVersion: v1DelivVer,
          manifestCommitment: v1Commit,
          salt: v1Salt,
          manifest: v1Manifest,
          permit: v1Permit
        }
      })
      await db.client.deliverySignature.create({
        data: {
          mappingId: v1MappingId,
          signerAddress: deliverySigner.address.toLowerCase(),
          signature: v1Sig
        }
      })
      const releasedObs = {
        orderId: releasedOrder.chainOrderId,
        state: 'Released',
        buyer: releasedOrder.terms.buyer,
        refundAddress: releasedOrder.terms.refundAddress,
        seller: releasedOrder.terms.seller,
        amountAtoms: releasedOrder.terms.amountAtoms,
        stockId: releasedOrder.stockId,
        generation: '0',
        fundedAt: '100',
        deliveredAt: '101',
        disputedAt: '0',
        credentialId: v1CredId,
        deliveryVersion: v1DelivVer,
        manifestCommitment: v1Commit,
        termsHash: releasedOrder.termsHash
      }
      observedOrders.set(releasedOrder.chainOrderId, releasedObs)
      await db.client.escrowProjection.create({
        data: {
          scope,
          chainOrderId: releasedOrder.chainOrderId,
          businessOrderId: releasedOrder.orderId,
          stockId: releasedOrder.stockId,
          amountAtoms: releasedOrder.terms.amountAtoms,
          state: 'Released',
          data: releasedObs,
          height: 10n,
          blockHash: h(13),
          downloadEnabled: false
        }
      })
      await p.ledger.append('terminal', releasedOrder.chainOrderId, {
        scope,
        orderId: releasedOrder.orderId,
        chainOrderId: releasedOrder.chainOrderId,
        state: 'Released',
        height: '10'
      })

      // 4. Delivered Refunded order with delivery version + real Garage evidence attachment
      deliveredObj = await uploadReadyObjectToGarage(source, {
        orderId: deliveredRefund.orderId,
        ownerId: seed.f.seller,
        purpose: 'delivery',
        filename: 'refunded-delivery.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4\nDelivered Then Refunded MUST DENY NEW GRANTS\n%%EOF\n')
      })
      evidenceObj = await uploadReadyObjectToGarage(source, {
        orderId: deliveredRefund.orderId,
        ownerId: seed.f.buyer,
        purpose: 'evidence',
        filename: 'buyer-evidence.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4\nBuyer Dispute Evidence Attachment ' + deliveredRefund.orderId + '\n%%EOF\n')
      })
      const delivCredId = chainIdHash('cred', deliveredObj.versionId)
      const delivVer = bytes32(deliveredObj.versionId)
      const delivVersionRow = await db.client.privateFileVersion.findUniqueOrThrow({
        where: { id: deliveredObj.versionId }
      })
      const delivSalt = 'b'.repeat(64)
      const delivManifest = fileManifest(delivVersionRow)
      const delivCommit = commitment(delivManifest, delivSalt)
      const delivPermit = {
        schemaVersion: 1,
        credentialId: delivCredId,
        orderId: deliveredRefund.chainOrderId,
        seller: deliveredRefund.terms.seller,
        deliveryVersion: delivVer,
        manifestCommitment: delivCommit,
        issuedAt: '100',
        expiresAt: '9999999999',
        signerKeyId: h(78)
      }
      const delivSig = await deliverySigner.signTypedData(deliveryTypedData(delivPermit, seed.config))
      const delivMappingId = randomUUID()
      await db.client.deliveryMapping.create({
        data: {
          id: delivMappingId,
          orderId: deliveredRefund.orderId,
          actorId: seed.f.seller,
          key: randomUUID(),
          versionId: deliveredObj.versionId,
          chainId: seed.config.chainId,
          escrow: seed.config.escrow,
          chainOrderId: deliveredRefund.chainOrderId,
          credentialId: delivCredId,
          deliveryVersion: delivVer,
          manifestCommitment: delivCommit,
          salt: delivSalt,
          manifest: delivManifest,
          permit: delivPermit
        }
      })
      await db.client.deliverySignature.create({
        data: {
          mappingId: delivMappingId,
          signerAddress: deliverySigner.address.toLowerCase(),
          signature: delivSig
        }
      })
      const deliveredRefundObs = {
        orderId: deliveredRefund.chainOrderId,
        state: 'Refunded',
        buyer: deliveredRefund.terms.buyer,
        refundAddress: deliveredRefund.terms.refundAddress,
        seller: deliveredRefund.terms.seller,
        amountAtoms: deliveredRefund.terms.amountAtoms,
        stockId: deliveredRefund.stockId,
        generation: '0',
        fundedAt: '100',
        deliveredAt: '101',
        disputedAt: '102',
        credentialId: delivCredId,
        deliveryVersion: delivVer,
        manifestCommitment: delivCommit,
        termsHash: deliveredRefund.termsHash
      }
      observedOrders.set(deliveredRefund.chainOrderId, deliveredRefundObs)
      await db.client.escrowProjection.create({
        data: {
          scope,
          chainOrderId: deliveredRefund.chainOrderId,
          businessOrderId: deliveredRefund.orderId,
          stockId: deliveredRefund.stockId,
          amountAtoms: deliveredRefund.terms.amountAtoms,
          state: 'Refunded',
          data: deliveredRefundObs,
          height: 10n,
          blockHash: h(13),
          downloadEnabled: false
        }
      })
      evidenceRowId = randomUUID()
      await db.client.evidenceRecord.create({
        data: {
          id: evidenceRowId,
          orderId: deliveredRefund.orderId,
          submitterId: seed.f.buyer,
          key: randomUUID(),
          text: 'Dispute evidence with attachment',
          versionId: evidenceObj.versionId
        }
      })
      await p.ledger.append('terminal', deliveredRefund.chainOrderId, {
        scope,
        orderId: deliveredRefund.orderId,
        chainOrderId: deliveredRefund.chainOrderId,
        state: 'Refunded',
        height: '10'
      })
      const recInit = await reconcilePrivateReferences(db.client, seed.config, p.ledger)
      assert.deepEqual(recInit.conflicts, [])
    }
  })

  // Step 1: Verify UID separation & refusal of unauthorized restore
  await assert.rejects(readFile(f.signer), { code: 'EACCES' })
  const unauth = await f.command(['--confirm-isolated-restore', f.backup.id])
  assert.equal(unauth.code, 1, unauth.output)
  assert.match(unauth.output, /AUTHORIZED_RESTORE_REQUIRED_USE_PREPARE_COMPLETE/)

  // Step 2: --prepare-authorized-restore (writes real PG + real Garage restore bucket in isolated state)
  const prepared = await f.prepare()
  assert.equal(prepared.code, 0, prepared.output)
  const plan = await f.readPlan()
  const client = f.restored.target.client
  assert.equal(
    (await client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } })).status,
    'isolated'
  )

  // Step 3: Access denied before recovery completion — gateway refuses to bind while isolated
  const blockedGateway = f.start('run-private-upload-gateway.mjs', [], {
    DATABASE_URL_FILE: await f.put('restored-db-url', f.restored.url.toString()),
    PRIVATE_FILE_CONFIG_FILE: f.restored.recoveryEnv.PRIVATE_RESTORE_FILE_CONFIG_FILE
  })
  const gwTimer = setTimeout(() => blockedGateway.child.kill('SIGTERM'), 6000)
  try {
    const res = await blockedGateway.done
    assert.equal(res.code, 1, res.output)
    assert.match(res.output, /Recovery database remains isolated/)
    assert.doesNotMatch(res.output, /gateway ready/)
  } finally {
    clearTimeout(gwTimer)
  }

  // Step 4: Interrupted --complete-authorized-restore (projection trigger interrupts after epoch commit) -> idempotent resume
  await client.$executeRawUnsafe(
    `CREATE FUNCTION combined_resume_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'COMBINED_PROJECTION_INTERRUPTED'; END $$`
  )
  await client.$executeRawUnsafe(
    `CREATE TRIGGER combined_resume_fail BEFORE UPDATE ON "WalletIdentity" FOR EACH ROW EXECUTE FUNCTION combined_resume_fail()`
  )
  await f.signGrant()
  const interrupted = await f.complete()
  assert.equal(interrupted.code, 1, interrupted.output)
  assert.equal(
    (await f.wallet.client.$queryRaw`SELECT "recoveryEpoch" FROM "WalletLedgerMeta"`)[0].recoveryEpoch,
    plan.newEpoch
  )
  assert.equal(f.journalNames().length, 1)
  assert.equal((await readdir(f.used)).length, 1)

  // Resume without a second custodian authorization or second epoch rotation
  await client.$executeRawUnsafe(`DROP TRIGGER combined_resume_fail ON "WalletIdentity"`)
  await client.$executeRawUnsafe(`DROP FUNCTION combined_resume_fail()`)
  await rm(f.grantFile)
  const resumed = await f.complete()
  assert.equal(resumed.code, 0, resumed.output)
  assert.equal(f.requests(), 1, 'resumed completion must not consume a second grant')
  assert.equal(f.journalNames().length, 1)
  assert.equal(await client.session.count({ where: { revokedAt: null } }), 0)

  // Step 5: --reconcile-references (seed a committed evidence tail row, verify drained once & idempotent)
  const tailEvidenceId = randomUUID()
  await client.evidenceRecord.create({
    data: {
      id: tailEvidenceId,
      orderId: deliveredRefund.orderId,
      submitterId: f.seed.f.seller,
      key: randomUUID(),
      text: 'Committed seller response tail'
    }
  })
  assert.equal(await f.p.ledger.find('evidence', tailEvidenceId), null)
  const rec1 = await f.command(['--reconcile-references', f.runId])
  assert.equal(rec1.code, 0, rec1.output)
  assert.match(rec1.output, /references-reconciled/)
  assert.equal((await f.p.ledger.find('evidence', tailEvidenceId)).payload.orderId, deliveredRefund.orderId)
  const evidenceCountAfter1 = (await f.p.ledger.records('evidence')).length
  const rec2 = await f.command(['--reconcile-references', f.runId])
  assert.equal(rec2.code, 0, rec2.output)
  assert.equal((await f.p.ledger.records('evidence')).length, evidenceCountAfter1)

  // Step 6: Open recovery using real Garage restore store & deterministic chain observer
  const security = await f.guardedWallet()
  const restoreStore = new GaragePrivateObjectStore({
    endpoint: garageConfig.endpoint,
    bucket: garageConfig.restoreBucket,
    accessKeyId: garageConfig.accessKeyId,
    secretAccessKey: garageConfig.secretAccessKey
  })
  const recoveryObserver = {
    deployment,
    readVerifiedSnapshot: async () => ({
      chainId: f.seed.config.chainId,
      height: '10',
      hash: h(13),
      timestamp: 110,
      verifiedBy: [f.seed.config.rpcPrimary, f.seed.config.rpcSecondary],
      verifiedAt: new Date()
    }),
    verifyDeployment: async () => {},
    readOrder: async (chainOrderId) => {
      const found = observedOrders.get(chainOrderId)
      if (!found) throw new Error('Unexpected chainOrderId: ' + chainOrderId)
      return found
    }
  }
  const recoveryService = new PrivateRecoveryService(
    f.backupService,
    security.witness,
    f.seed.config,
    recoveryObserver
  )
  await recoveryService.open(client, restoreStore)
  assert.equal(
    (await client.privateRecoveryState.findUniqueOrThrow({ where: { singleton: true } })).status,
    'active'
  )
  await client.scanCheckpoint.updateMany({ data: { updatedAt: new Date() } })

  // Start real independent streaming gateway pointed at restored DB + restored Garage bucket
  const gwProc = await f.gateway({
    DATABASE_URL_FILE: await f.put('restored-db-active-url', f.restored.url.toString()),
    PRIVATE_FILE_CONFIG_FILE: f.restored.recoveryEnv.PRIVATE_RESTORE_FILE_CONFIG_FILE
  })

  try {
    // =========================================================================
    // ORDER 1: Pending payment (session/challenge invalidation, reconcile, idempotent replace)
    // =========================================================================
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
      (await client.walletChallenge.findUniqueOrThrow({ where: { id: pendingChallenge.id } }))
        .invalidatedAt
    )
    const wallets = new WalletAuthService(client, auth, security.ledger, {
      ...security.config,
      appOrigin: 'http://localhost:3000',
      assertEoa: async () => {}
    })
    await assert.rejects(
      wallets.verifyLogin(
        pendingChallenge.id,
        pendingChallenge.message,
        await f.seed.bw.signMessage({ message: pendingChallenge.message }),
        '127.0.0.9'
      ),
      /INVALID_CREDENTIALS/
    )
    const buyerAccount = await client.account.findUniqueOrThrow({ where: { id: f.seed.f.buyer } })
    const buyerSession = await auth.login(buyerAccount.loginName, 'Virtual-T04-buyer-password', '127.0.0.3')
    const paymentJournal = new PostgresPaymentJournal(security.client, f.wallet.id)
    const paymentService = new PaymentIntentService(
      client,
      auth,
      f.seed.payout,
      security.ledger,
      paymentJournal,
      f.seed.signer,
      f.seed.observer,
      f.seed.config,
      async () => {},
      f.seed.now
    )
    f.seed.setChain({ timestamp: pendingIssued.permit.payDeadline })
    assert.equal((await paymentService.read(buyerSession, pendingIssued.intentId)).signature, pendingIssued.signature)
    assert.equal((await paymentService.reconcile(buyerSession, pendingIssued.intentId)).status, 'expired')
    const replaceKey = randomUUID()
    const replaced = await paymentService.replaceIntent(
      buyerSession,
      pendingIssued.orderId,
      replaceKey,
      pendingIssued.intentId
    )
    assert.deepEqual(
      await paymentService.replaceIntent(buyerSession, pendingIssued.orderId, replaceKey, pendingIssued.intentId),
      replaced
    )
    assert.deepEqual(
      await client.paymentOrderTerms.findUniqueOrThrow({ where: { orderId: pendingIssued.orderId } }),
      pendingTerms
    )

    // =========================================================================
    // ORDER 2: Undelivered Refunded (independent exit receipt, release once, occupied successor stays protected)
    // =========================================================================
    const refundJournal = new RefundJournal(security.client, f.wallet.id)
    const refundSnapshot = {
      chainId: f.seed.config.chainId,
      height: '10',
      hash: h(13),
      timestamp: 110,
      verifiedBy: [f.seed.config.rpcPrimary, f.seed.config.rpcSecondary],
      verifiedAt: new Date()
    }
    const refundObserver = {
      ...recoveryObserver,
      config: f.seed.config,
      readVerifiedSnapshot: async () => refundSnapshot,
      atHeight: async (height) => ({
        ...refundSnapshot,
        height,
        hash: Number(height) === 10 ? h(13) : h(Number(height))
      }),
      readOrder: async (chainOrderId) => observedOrders.get(chainOrderId),
      call: async (name) => (name === 'stockOccupant' ? undeliveredRefund.chainOrderId : 0n),
      scanAndVerify: async () => ({
        from: '0',
        snapshot: refundSnapshot,
        blocks: [],
        events: observedOrders.get('__undeliveredEvents'),
        orders: [observedOrders.get(undeliveredRefund.chainOrderId)],
        stocks: [{ stockId: undeliveredRefund.stockId, occupant: undeliveredRefund.chainOrderId, generation: '0' }],
        globals: {
          outstanding: '0',
          totalDeposited: undeliveredRefund.terms.amountAtoms,
          totalPaid: undeliveredRefund.terms.amountAtoms,
          balance: '0',
          paused: false
        }
      })
    }
    const refundService = new RefundRecoveryService(client, refundObserver, paymentJournal, refundJournal)
    // First test occupied successor protection: simulate an already-occupied successor order
    const occupiedOrderId = randomUUID()
    await client.order.create({
      data: {
        id: occupiedOrderId,
        listingId: undeliveredRefund.listing.id,
        buyerId: f.seed.f.buyer,
        sellerId: f.seed.f.seller,
        settlementMode: 'testnet_escrow'
      }
    })
    await client.testnetStock.update({
      where: { listingId: undeliveredRefund.listing.id },
      data: { activeOrderId: occupiedOrderId, state: 'reserved' }
    })
    // Record independent exit receipt first via runOnce checkpoint or direct journal? Let's restore original activeOrderId to record exit, then test occupied successor, then release once!
    await client.testnetStock.update({
      where: { listingId: undeliveredRefund.listing.id },
      data: { activeOrderId: undeliveredRefund.orderId, state: 'protected' }
    })
    await assert.rejects(
      refundService.runOnce({
        checkpoint: async (stage) => {
          if (stage === 'after-refund-ledger-commit') throw new Error('COMBINED_REFUND_AFTER_EXIT')
        }
      }),
      /COMBINED_REFUND_AFTER_EXIT/
    )
    const exits = await security.client.$queryRaw`SELECT * FROM "PaymentLedgerRefundExit" WHERE "chainOrderId"=${undeliveredRefund.chainOrderId}`
    assert.equal(exits.length, 1)
    assert.equal(exits[0].neverRegistered, true)
    assert.equal(exits[0].nextGeneration, '1')

    // Occupied successor must stay protected (superseded)
    await client.testnetStock.update({
      where: { listingId: undeliveredRefund.listing.id },
      data: { activeOrderId: occupiedOrderId, state: 'reserved' }
    })
    assert.equal((await refundService.apply(exits[0])).status, 'superseded')
    assert.equal(
      (await client.testnetStock.findUniqueOrThrow({ where: { listingId: undeliveredRefund.listing.id } })).activeOrderId,
      occupiedOrderId
    )

    // Now restore original activeOrderId and release successor generation ONCE
    await client.testnetStock.update({
      where: { listingId: undeliveredRefund.listing.id },
      data: { activeOrderId: undeliveredRefund.orderId, state: 'protected' }
    })
    assert.equal((await refundService.runOnce()).applied, 1)
    const releasedStock = await client.testnetStock.findUniqueOrThrow({
      where: { listingId: undeliveredRefund.listing.id }
    })
    assert.equal(releasedStock.state, 'free')
    assert.equal(releasedStock.generation, '1')
    assert.equal(releasedStock.previousOrderId, undeliveredRefund.chainOrderId)
    assert.equal(
      (await client.digitalInventory.findUniqueOrThrow({ where: { listingId: undeliveredRefund.listing.id } })).availability,
      'available'
    )
    assert.equal(await client.refundInventoryTransition.count(), 1)
    // Second runOnce must not release a second time
    assert.equal((await refundService.runOnce()).applied, 0)
    assert.equal(
      (await client.testnetStock.findUniqueOrThrow({ where: { listingId: undeliveredRefund.listing.id } })).generation,
      '1'
    )

    // =========================================================================
    // ORDER 3: Released (buyer gets ONLY exact registered V1 via real gateway, SHA-256 matches backup; V2 denied)
    // =========================================================================
    // Refresh scanCheckpoint updatedAt so W11 freshness check passes
    await client.scanCheckpoint.updateMany({ data: { updatedAt: new Date() } })
    const downloadService = new DownloadService(
      client,
      f.seed.config,
      restoreStore,
      f.origin,
      f.key,
      () => new Date(),
      f.p.ledger
    )
    const v1Grant = await downloadService.authorizeDownload(
      releasedOrder.orderId,
      releasedV1.versionId,
      f.seed.f.buyer
    )
    const v1Res = await fetch(v1Grant.url)
    assert.equal(v1Res.status, 200)
    const v1Downloaded = Buffer.from(await v1Res.arrayBuffer())
    assert.equal(sha256(v1Downloaded), releasedV1.sha256)
    assert.deepEqual(v1Downloaded, releasedV1.bytes)

    // Unregistered V2 MUST be rejected
    await assert.rejects(
      downloadService.authorizeDownload(releasedOrder.orderId, releasedV2.versionId, f.seed.f.buyer),
      /FILE_UNAVAILABLE|FORBIDDEN|CONFLICT/
    )

    // =========================================================================
    // ORDER 4: Delivered Refunded (new delivery grant rejected; authorized evidence readable & SHA-256 matches)
    // =========================================================================
    await assert.rejects(
      downloadService.authorizeDownload(deliveredRefund.orderId, deliveredObj.versionId, f.seed.f.buyer),
      /ORDER_REFUNDED|CONFLICT|FILE_UNAVAILABLE/
    )
    const evidenceService = new EvidenceService(client, f.seed.config, downloadService, f.p.ledger)
    const buyerEvidenceList = await evidenceService.readEvidence(deliveredRefund.orderId, f.seed.f.buyer)
    assert.ok(buyerEvidenceList.evidence.some((r) => r.id === evidenceRowId))
    assert.ok(buyerEvidenceList.evidence.some((r) => r.id === tailEvidenceId))

    const evidenceGrant = await evidenceService.authorizeEvidenceAttachment(
      deliveredRefund.orderId,
      evidenceRowId,
      f.seed.f.buyer
    )
    const evRes = await fetch(evidenceGrant.url)
    assert.equal(evRes.status, 200)
    const evDownloaded = Buffer.from(await evRes.arrayBuffer())
    assert.equal(sha256(evDownloaded), evidenceObj.sha256)
    assert.deepEqual(evDownloaded, evidenceObj.bytes)

    // Non-participant MUST be rejected from reading evidence
    const stranger = await client.account.create({
      data: { loginName: 'stranger-' + randomUUID().slice(0, 8), displayName: 'Stranger' }
    })
    await assert.rejects(
      evidenceService.readEvidence(deliveredRefund.orderId, stranger.id),
      /FORBIDDEN|NOT_FOUND/
    )

    await security.witness.verify()
    console.log(
      JSON.stringify({
        event: 'four_order_combined_recovery_passed',
        runId: f.runId,
        backupId: f.backup.id,
        newEpoch: plan.newEpoch,
        orders: {
          pendingPayment: { orderId: pendingIssued.orderId, replacedIntentId: replaced.intentId },
          undeliveredRefunded: { orderId: undeliveredRefund.orderId, generation: releasedStock.generation },
          released: { orderId: releasedOrder.orderId, v1Sha256: releasedV1.sha256, v2Denied: true },
          deliveredRefunded: {
            orderId: deliveredRefund.orderId,
            deliveryDenied: true,
            evidenceSha256: evidenceObj.sha256
          }
        }
      })
    )
  } finally {
    await gwProc.stop()
  }
})
