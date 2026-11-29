import { connect } from './database.mjs'
import { AuthService } from '../../dist/auth/auth.service.js'
import { PostgresWalletSecurityLedger } from '../../dist/auth/postgres-wallet-security-ledger.js'
import { PostgresPaymentJournal } from '../../dist/web3/payment-journal.js'
import { PaymentIntentService } from '../../dist/web3/payment-intent.service.js'
import { readConfig } from '../../dist/config.js'
import { safeFailure } from '../../dist/common/failure-diagnostics.js'

// Only test-owned connection/session materials travel over this private IPC
// channel. Never print the payload, credentials, signatures or exception messages.
process.once('message', async input => {
  let business, security
  try {
    business = await connect(new URL(input.businessUrl))
    security = await connect(new URL(input.securityUrl))
    const ledger = new PostgresWalletSecurityLedger(security.client, input.ledgerId)
    const journal = new PostgresPaymentJournal(security.client, input.ledgerId)
    const resolve = journal.resolve.bind(journal)
    journal.resolve = async (...args) => {
      await resolve(...args)
      process.send({ stage: 'independent-committed-before-business-commit' })
      await new Promise(() => {})
    }
    const auth = new AuthService(business.client, readConfig({ DATABASE_URL: input.businessUrl }), ledger)
    const service = new PaymentIntentService(business.client, auth, undefined, ledger, journal,
      { sign: async () => { throw new Error('reconciliation must not sign') } },
      { readIntent: async () => input.observation }, input.config, async () => {})
    await service.reconcile(input.user, input.intentId)
    process.send({ stage: 'unexpected-return' })
  } catch (error) {
    process.send({ stage: 'failed', failure: safeFailure(error) })
    process.exitCode = 1
  } finally {
    await business?.onModuleDestroy()
    await security?.onModuleDestroy()
    process.disconnect()
  }
})
