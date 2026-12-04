import assert from 'node:assert/strict'
import test from 'node:test'
import { correlateOrderEvents } from '../scripts/order-trace-correlation.mjs'

const events = [{ operation: 'create', request_id: 'command-key' }]
const responses = [{ commandKey: 'command-key', httpAttemptId: '22345678-1234-4234-8234-123456789abc', applicationRequestId: '12345678-1234-4234-8234-123456789abc', status: 200 }]
const logs = [{ requestId: '12345678-1234-4234-8234-123456789abc', method: 'POST', status: 200, route: '/api/orders' }]

test('Alpha correlates command keys through real response IDs after proxy strips client IDs', () => {
  assert.deepEqual(correlateOrderEvents(events, responses, logs), [{
    operation: 'create', commandKey: 'command-key', applicationRequestId: '12345678-1234-4234-8234-123456789abc'
  }])
})
test('Alpha correlation rejects missing or mismatched application trace, failed responses and keys', () => {
  for (const input of [[], [{ ...logs[0], requestId: 'command-key' }],
    [{ ...logs[0], method: 'GET' }], [{ ...logs[0], status: 500 }]])
    assert.throws(() => correlateOrderEvents(events, responses, input), /No application HTTP trace/)
  for (const response of [{ ...responses[0], status: 500 },
    { ...responses[0], commandKey: 'other' }])
    assert.throws(() => correlateOrderEvents(events, [response], logs), /No application HTTP trace/)
})

test('V2 admin refund commands correlate with their actual application trace', () => {
  const adminLog = { ...logs[0], route: '/api/admin/disputes/:id/resolve' }
  assert.equal(correlateOrderEvents(events, responses, [adminLog])[0].applicationRequestId, '12345678-1234-4234-8234-123456789abc')
  for (const route of ['/api/listings', '/api/orders-unrelated', '/api/admin/disputes-unrelated'])
    assert.throws(() => correlateOrderEvents(events, responses, [{ ...logs[0], route }]), /No application HTTP trace/)
})

test('Alpha/V2 reject non-UUID application IDs and keys reused as HTTP IDs', () => {
  for (const id of ['client-key', '00000000-0000-0000-0000-000000000000',
    '12345678-1234-4234-8234-123456789abc']) {
    const sameKey = id.includes('4234')
    const key = sameKey ? id : 'command-key'
    assert.throws(() => correlateOrderEvents([{ operation: 'create', request_id: key }],
      [{ commandKey: key, httpAttemptId: responses[0].httpAttemptId, applicationRequestId: id, status: 200 }],
      [{ ...logs[0], requestId: id }]))
  }
})

test('HTTP attempts are UUIDs independent of keys, including failed same-key retries', () => {
  const retry = { ...responses[0], status: 502, applicationRequestId: null,
    httpAttemptId: '32345678-1234-4234-8234-123456789abc' }
  assert.equal(correlateOrderEvents(events, [retry, ...responses], logs).length, 1)
  for (const httpAttemptId of [undefined, 'command-key', '00000000-0000-0000-0000-000000000000'])
    assert.throws(() => correlateOrderEvents(events, [{ ...responses[0], httpAttemptId }], logs))
  const key = responses[0].httpAttemptId
  assert.throws(() => correlateOrderEvents([{ ...events[0], request_id: key }],
    [{ ...responses[0], commandKey: key }], logs))
  assert.throws(() => correlateOrderEvents(events, [{ ...retry, httpAttemptId: responses[0].httpAttemptId }, ...responses], logs))
})
