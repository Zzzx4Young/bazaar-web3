// Test-only process. The parent owns the durable custody journal and signer.
import { DatabaseService } from '../../dist/database/database.service.js'
import { LedgerWitness, registerLedgerWitness } from '../../dist/auth/ledger-witness.js'
import { createWitnessCheckpointGuard } from '../../dist/auth/recovery-authority.js'
import { createEpochTransitionHandler } from '../../dist/auth/epoch-transition.js'

let nextId = 0
const replies = new Map()
process.on('message', (message) => {
  if (message.type !== 'reply') return
  const pending = replies.get(message.id)
  if (!pending) return
  replies.delete(message.id)
  if (message.error) pending.reject(new Error(message.error))
  else pending.resolve(message.result)
})
function rpc(action, receipt) {
  return new Promise((resolve, reject) => {
    const id = ++nextId
    replies.set(id, { resolve, reject })
    process.send({ type: 'request', id, action, receipt })
  })
}
async function pause(stage) {
  process.send({ type: 'stage', stage })
  await new Promise(() => {})
}
process.once('message', async (message) => {
  if (message.type !== 'start') throw new Error('Explicit test start required')
  const url = new URL(process.env.EPOCH_LEDGER_URL)
  const base = new URL(process.env.TEST_DATABASE_URL)
  if (
    base.hostname !== '127.0.0.1' ||
    !['postgres:', 'postgresql:'].includes(base.protocol) ||
    base.pathname !== '/bazaar_test' ||
    !base.port ||
    ['5432', '55432', '55433'].includes(base.port) ||
    url.host !== base.host ||
    url.protocol !== base.protocol ||
    url.pathname !== base.pathname ||
    url.username !== base.username ||
    url.password !== base.password ||
    !/^wl_[a-f0-9]{32}$/.test(url.searchParams.get('schema') ?? '')
  )
    throw new Error('Explicit owned epoch test schema required')
  const db = new DatabaseService(url.toString())
  try {
    await db.onModuleInit()
    const original = db.client.$transaction.bind(db.client)
    db.client.$transaction = async (work, options) => {
      const value = await original(async (tx) => {
        const result = await work(tx)
        if (message.stage === 'before-db-commit') await pause(message.stage)
        return result
      }, options)
      if (message.stage === 'after-db-commit') await pause(message.stage)
      return value
    }
    const witness = new LedgerWitness(
      db.client,
      message.ledgerId,
      message.directory,
      'wallet',
      createWitnessCheckpointGuard(message.checkpoint),
      message.publication
    )
    registerLedgerWitness(db.client, witness)
    if (message.action === 'verify') {
      await witness.verify()
      process.send({ type: 'verified' })
      return
    }
    const handler = createEpochTransitionHandler({
      witness,
      checkpoint: message.checkpoint,
      authorizationFile: message.authorizationFile,
      usedDirectory: message.usedDirectory,
      configurationVersion: 'C1',
      now: () => new Date(message.clock),
      consumption: {
        consume: (receipt) => rpc('consume', receipt),
        proof: (receipt) => rpc('proof', receipt)
      },
      checkpointHook: async (stage) => {
        if (stage === message.stage) await pause(stage)
      }
    })
    await handler.apply(message.plan)
    if (message.stage === 'after-apply') await pause(message.stage)
    process.send({ type: 'error', code: 'CHECKPOINT_NOT_REACHED' })
  } catch (error) {
    process.send({ type: 'error', code: error.code ?? error.name })
  } finally {
    await db.onModuleDestroy()
    process.disconnect()
  }
})
