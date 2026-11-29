import { noteTransactionFailure, type TransactionPhase } from '../common/failure-diagnostics.js'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'

import { DomainError } from '../common/domain-error.js'
import { hasDatabaseCode, noteTimeoutPhase, transactionTimeout } from './database-errors.js'
export const transactionPolicy = Object.freeze({
  defaultAttempts: 3,
  maxAttempts: 5,
  defaultLockTimeoutMs: 2000,
  maxLockTimeoutMs: 2000,
  maxWaitMs: 3000,
  timeoutMs: 10000,
  retryBackoffMs: 10
})

export type Transaction = Prisma.TransactionClient
export type Checkpoint = (stage: string, tx: Transaction, attempt: number) => Promise<void>
export interface TransactionOptions {
  // Test instrumentation only; never populate from an HTTP request or perform external I/O.
  checkpoint?: Checkpoint
  maxAttempts?: number
  lockTimeoutMs?: number
}

// SQLSTATEs can be wrapped by Prisma's driver adapter or raw-query errors.
export function retryable(error: unknown): boolean {
  if (!error || typeof error !== 'object' || error instanceof DomainError) return false
  // Even a rolled-back callback may have independent ledger side effects.
  // Timeout availability is not permission to replay that callback automatically.
  if (transactionTimeout(error)) return false
  return hasDatabaseCode(error, new Set(['P2034', '40001', '40P01', '55P03']))
}

export async function transact<T>(
  client: PrismaClient,
  work: (tx: Transaction, attempt: number) => Promise<T>,
  options: TransactionOptions = {}
): Promise<T> {
  const attempts = options.maxAttempts ?? transactionPolicy.defaultAttempts
  const timeout = options.lockTimeoutMs ?? transactionPolicy.defaultLockTimeoutMs
  if (
    !Number.isInteger(attempts) ||
    attempts < 1 ||
    attempts > transactionPolicy.maxAttempts ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > transactionPolicy.maxLockTimeoutMs
  ) {
    throw new Error('Invalid transaction limits')
  }
  for (let attempt = 1; ; attempt++) {
    let phase: TransactionPhase = 'begin'
    try {
      return await client.$transaction(
        async (tx) => {
          phase = 'work'
          await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${timeout}ms`}, true)`
          await options.checkpoint?.('begin', tx, attempt)
          const value = await work(tx, attempt)
          phase = 'commit'
          return value
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          maxWait: transactionPolicy.maxWaitMs,
          timeout: transactionPolicy.timeoutMs
        }
      )
    } catch (error) {
      noteTransactionFailure(error, phase, attempt)
      noteTimeoutPhase(error, phase)
      if (!retryable(error)) throw error
      if (attempt >= attempts) throw new DomainError('RETRY_EXHAUSTED')
      await new Promise((resolve) => setTimeout(resolve, attempt * transactionPolicy.retryBackoffMs))
    }
  }
}
