import { referenceUrls } from './reference-resources.mjs'
import { DatabaseService } from '../../dist/database/database.service.js'
import { PrivateLifecycleLedger } from '../../dist/delivery-files/deletion-ledger.js'
import { DownloadService } from '../../dist/delivery-files/download.service.js'
import { EvidenceService } from '../../dist/evidence/evidence.service.js'
import {
  DeliveryPermitService,
  deliveryTypedData
} from '../../dist/delivery-files/delivery-permit.service.js'
import { SupplementPublicationService } from '../../dist/delivery-files/supplement-publication.service.js'
import { LocalPrivateObjectStore } from '../../dist/delivery-files/object-store.js'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { Buffer } from 'node:buffer'
import { writeSync } from 'node:fs'
const { business, privateUrl } = referenceUrls()
const source = new DatabaseService(business.toString()),
  db = new DatabaseService(privateUrl.toString())
try {
  await source.onModuleInit()
  await db.onModuleInit()
  const config = JSON.parse(process.env.REFERENCE_CONFIG),
    input = JSON.parse(process.env.REFERENCE_INPUT)
  const ledger = new PrivateLifecycleLedger(
    db.client,
    process.env.REFERENCE_LEDGER_ID,
    process.env.REFERENCE_WITNESS
  )
  await ledger.verify()
  const append = ledger.append.bind(ledger)
  ledger.append = async (kind, ...args) => {
    if (kind === input.kind) {
      writeSync(1, 'committed reference reached independent append\n')
      process.kill(process.pid, 'SIGKILL')
    }
    return append(kind, ...args)
  }
  const store = new LocalPrivateObjectStore(process.env.REFERENCE_STORE)
  const downloads = new DownloadService(
    source.client,
    config,
    store,
    'http://localhost:9999',
    Buffer.alloc(32, 8),
    undefined,
    ledger
  )
  const evidence = new EvidenceService(source.client, config, downloads, ledger)
  if (input.kind === 'evidence')
    await evidence.submitEvidence(
      input.orderId,
      input.actorId,
      { text: 'crash', consent: true },
      input.key
    )
  if (input.kind === 'review')
    await evidence[input.action + 'Review'](input.orderId, input.actorId, input.key)
  if (input.kind === 'delivery') {
    const account = privateKeyToAccount(generatePrivateKey())
    const signer = {
      keyId: '0x' + '6'.repeat(64),
      address: account.address.toLowerCase(),
      sign: (p) => account.signTypedData(deliveryTypedData(p, config))
    }
    const service = new DeliveryPermitService(
      source.client,
      config,
      store,
      signer,
      { verifySigner: async () => true },
      undefined,
      ledger
    )
    await service.issueDeliveryPermit(input.orderId, input.versionId, input.actorId, input.key)
  }
  if (input.kind === 'publication')
    await new SupplementPublicationService(
      source.client,
      config,
      store,
      undefined,
      ledger
    ).publishSupplement(
      input.orderId,
      input.versionId,
      input.authorizationId,
      input.signature,
      input.actorId
    )
  throw new Error('Crash boundary was not reached')
} finally {
  await source.onModuleDestroy()
  await db.onModuleDestroy()
}
