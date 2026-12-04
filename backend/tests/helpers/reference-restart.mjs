import { referenceUrls } from './reference-resources.mjs'
import { DatabaseService } from '../../dist/database/database.service.js'
import { PrivateLifecycleLedger } from '../../dist/delivery-files/deletion-ledger.js'
import { runReferenceReconciliation } from '../../scripts/reconcile-private-references.mjs'
const { business, privateUrl } = referenceUrls()
const source = new DatabaseService(business.toString()),
  db = new DatabaseService(privateUrl.toString())
try {
  await source.onModuleInit()
  await db.onModuleInit()
  const ledger = new PrivateLifecycleLedger(
    db.client,
    process.env.REFERENCE_LEDGER_ID,
    process.env.REFERENCE_WITNESS
  )
  await ledger.verify()
  await runReferenceReconciliation({
    source,
    ledger,
    config: { web3: JSON.parse(process.env.REFERENCE_CONFIG) }
  })
} finally {
  await source.onModuleDestroy()
  await db.onModuleDestroy()
}
