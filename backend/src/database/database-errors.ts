// Keep availability classification separate from transaction replay eligibility.
// A disconnected COMMIT has an unknown outcome and must retain its original idempotency key.
const timeoutCodes = new Set(['P2028', '57014'])
const timeoutPhases = new WeakMap<object, 'begin' | 'work' | 'commit'>()

// Only transact knows whether its callback began or returned for COMMIT.
export function noteTimeoutPhase(error: unknown, phase: 'begin' | 'work' | 'commit') {
  if (error && typeof error === 'object') timeoutPhases.set(error, phase)
}

export function transactionTimeout(error: unknown) {
  if (!hasDatabaseCode(error, timeoutCodes)) return null
  const phase = error && typeof error === 'object' ? timeoutPhases.get(error) ?? null : null
  return {
    phase,
    outcome: phase === 'begin' ? 'not_started' : phase === 'work' ? 'rolled_back' : 'unknown'
  }
}

export function hasDatabaseCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return visitDatabaseError(error, value =>
    codes.has(value.code ?? '') || codes.has(value.originalCode ?? ''))
}

const unavailableCodes = new Set([
  'P2028',
  '57014',
  'P1001',
  'P1002',
  'P1017',
  'P2024',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  '08000',
  '08001',
  '08003',
  '08006',
  '08007',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  // A former primary can reject writes as read-only before its pooled connections close.
  '25006'
])
const unavailableKinds = new Set(['DatabaseNotReachable', 'ConnectionClosed', 'SocketTimeout'])
// pg/pg-pool also emit these exact Error messages without a code; never use substring matching.
const unavailableMessages = new Set([
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'timeout exceeded when trying to connect'
])
const maxErrorObjects = 16

interface DatabaseErrorShape {
  code?: string
  originalCode?: string
  kind?: string
  cause?: unknown
  meta?: unknown
  driverAdapterError?: unknown
}
function visitDatabaseError(error: unknown, matches: (value: DatabaseErrorShape) => boolean) {
  const pending: unknown[] = [error]
  const visited = new Set<object>()
  while (pending.length && visited.size < maxErrorObjects) {
    const next = pending.pop()
    if (!next || typeof next !== 'object' || visited.has(next)) continue
    visited.add(next)
    const value = next as DatabaseErrorShape
    if (matches(value)) return true
    pending.push(value.cause, value.meta, value.driverAdapterError)
  }
  return false
}
export function isDatabaseUnavailable(error: unknown): boolean {
  return visitDatabaseError(error, value =>
    unavailableCodes.has(value.code ?? '') ||
    unavailableCodes.has(value.originalCode ?? '') ||
    unavailableKinds.has(value.kind ?? '') ||
    (value instanceof Error && unavailableMessages.has(value.message)))
}
