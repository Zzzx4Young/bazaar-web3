import assert from 'node:assert/strict'
import test from 'node:test'
import { transact, retryable } from '../dist/database/transaction.js'
import * as errors from '../dist/database/database-errors.js'
import { mapApplicationError } from '../dist/common/domain-error.js'

const unavailable = { status: 503, code: 'DATABASE_UNAVAILABLE', retryable: true }
for (const code of ['P2028', '57014']) {
  for (const phase of ['begin', 'work', 'commit']) {
    test(`S04a ${code} at ${phase}: private 503, no automatic replay, phase-specific outcome`, async () => {
      const error = Object.assign(new Error('private SQL'), { code })
      let entries = 0
      const client = { $transaction: async work => {
        entries++
        if (phase === 'begin') throw error
        await work({ $queryRaw: async () => [] })
        throw error
      } }
      await assert.rejects(transact(client, async () => {
        if (phase === 'work') throw error
        return 'finished'
      }), e => e === error)
      assert.equal(entries, 1)
      assert.equal(retryable(error), false)
      assert.deepEqual(mapApplicationError(error), unavailable)
      assert.deepEqual(errors.transactionTimeout(error), {
        phase, outcome: { begin: 'not_started', work: 'rolled_back', commit: 'unknown' }[phase]
      })
    })
  }
}
test('S04a wrapped cancellation and unclassified transaction API errors are unavailable but never replayable', () => {
  for (const error of [
    { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '57014' } } } },
    { code: 'P2028' }
  ]) {
    assert.deepEqual(mapApplicationError(error), unavailable)
    assert.equal(retryable(error), false)
    assert.deepEqual(errors.transactionTimeout(error), { phase: null, outcome: 'unknown' })
  }
})
