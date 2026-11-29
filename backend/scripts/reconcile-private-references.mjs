import { lifecycleRuntime } from './private-lifecycle-runtime.mjs'
import { reconcilePrivateReferences } from '../dist/delivery-files/lifecycle-references.js'
export async function runReferenceReconciliation(runtime) {
  const result = await reconcilePrivateReferences(
    runtime.source.client,
    runtime.config.web3,
    runtime.ledger
  )
  console.log(JSON.stringify(result))
  if (result.conflicts.length) throw new Error('Private reference reconciliation incomplete')
  return result
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  if (process.argv.length !== 3 || process.argv[2] !== '--once')
    throw new Error('Explicit --once required')
  const runtime = await lifecycleRuntime()
  try {
    await runReferenceReconciliation(runtime)
  } finally {
    await runtime.close()
  }
}
