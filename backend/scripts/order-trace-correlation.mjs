import assert from 'node:assert/strict'

const httpId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const commandRoute = (route) => /^\/api\/(orders|admin\/disputes)(?:\/|$)/.test(route)

// OrderEvent.requestId is the command idempotency key, not an HTTP request ID.
// Join the browser response to application telemetry without trusting client IDs.
export function correlateOrderEvents(events, responses, requestLogs) {
  const attempts = new Set()
  for (const response of responses) {
    assert.match(response.httpAttemptId, httpId)
    const id = response.httpAttemptId.toLowerCase()
    assert.notEqual(id, String(response.commandKey).toLowerCase(),
      'Command key must not be reused as an HTTP attempt ID')
    assert.ok(!attempts.has(id), 'Each HTTP attempt must have a fresh ID')
    attempts.add(id)
  }
  return events.map((event) => {
    const response = responses.find((entry) =>
      entry.commandKey === event.request_id && entry.status >= 200 && entry.status < 300 &&
      requestLogs.some((log) => log.requestId === entry.applicationRequestId &&
        log.method === 'POST' && log.status === entry.status && commandRoute(log.route)))
    assert.ok(response, `No application HTTP trace matched ${event.operation} command`)
    assert.match(response.applicationRequestId, httpId)
    assert.notEqual(response.applicationRequestId.toLowerCase(), String(event.request_id).toLowerCase(),
      'Command key must not be reused as an HTTP attempt ID')
    return { operation: event.operation, commandKey: event.request_id,
      applicationRequestId: response.applicationRequestId }
  })
}
