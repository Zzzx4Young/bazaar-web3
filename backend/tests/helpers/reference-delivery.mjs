import { randomUUID } from 'node:crypto'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { retentionFixture } from './retention.mjs'
import {
  DeliveryPermitService,
  deliveryTypedData
} from '../../dist/delivery-files/delivery-permit.service.js'
import { SupplementPublicationService } from '../../dist/delivery-files/supplement-publication.service.js'
export async function referenceDeliveryFixture() {
  const t = await retentionFixture({
    state: 'Funded',
    fundedAt: String(Math.floor(Date.now() / 1000)),
    deliveredAt: '0'
  })
  const account = privateKeyToAccount(generatePrivateKey())
  const signer = {
    keyId: '0x' + '6'.repeat(64),
    address: account.address.toLowerCase(),
    sign: (p) => account.signTypedData(deliveryTypedData(p, t.config))
  }
  const permits = new DeliveryPermitService(
    t.db.client,
    t.config,
    t.store,
    signer,
    { verifySigner: async () => true },
    undefined,
    t.p.ledger
  )
  const publication = new SupplementPublicationService(
    t.db.client,
    t.config,
    t.store,
    undefined,
    t.p.ledger
  )
  const first = async () => {
    const v = await t.version(),
      r = await permits.issueDeliveryPermit(t.orderId, v.id, t.f.seller, randomUUID())
    const state = {
      ...t.state,
      state: 'Delivered',
      deliveredAt: String(Math.floor(Date.now() / 1000)),
      credentialId: r.permit.credentialId,
      deliveryVersion: r.permit.deliveryVersion,
      manifestCommitment: r.permit.manifestCommitment
    }
    await t.db.client.escrowProjection.updateMany({ data: { state: 'Delivered', data: state } })
    return { v, r }
  }
  return { ...t, permits, publication, first }
}
