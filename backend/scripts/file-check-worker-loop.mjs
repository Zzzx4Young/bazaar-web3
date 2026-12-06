import { DomainError } from '../dist/common/domain-error.js'
import { safeFailure } from '../dist/common/failure-diagnostics.js'

const CLEANUP_STATUSES = ['cleanup_pending', 'deleting', 'expired', 'rejected', 'check_timeout']
const CLEANUP_PAGE_SIZE = 20
const MAX_CLEANUP_PAGES = 50

// Retry through the same persistent admission and reaper. Never launch a
// replacement checker directly: an unconfirmed stop must retain its slot.
export async function runFileCheckWorker({
  service,
  client,
  checker,
  scratchRoot,
  once = false,
  isStopped,
  checkAdmission,
  onError = (error) =>
    console.error('Private file worker iteration failed', {
      ...safeFailure(error),
      code: error instanceof DomainError ? error.code : 'WORKER_ITERATION_FAILED'
    }),
  pause = () => new Promise((done) => setTimeout(done, 1000))
}) {
  while (!isStopped()) {
    let job = null,
      failed = false
    const report = (error) => {
      if (once) throw error
      failed = true
      onError(error)
    }
    try {
      await service.reapChecks(checker, scratchRoot)
      if (isStopped()) break
      const expired = await service.expireUploads()
      const seen = new Set()
      const runCleanup = async (id) => {
        if (seen.has(id)) return
        seen.add(id)
        try {
          await service.cleanupUpload(id)
        } catch (error) {
          // A live receiver has not acknowledged stopping. Keep its reservation.
          if (!(error instanceof DomainError) || error.code !== 'STATE_CONFLICT') report(error)
        }
      }
      for (const id of expired) {
        if (isStopped()) break
        await runCleanup(id)
      }
      let cursor = null
      for (let page = 0; page < MAX_CLEANUP_PAGES && !isStopped(); page++) {
        const pending = await client.privateUpload.findMany({
          where: {
            status: { in: CLEANUP_STATUSES },
            ...(cursor ? { id: { gt: cursor } } : {})
          },
          orderBy: { id: 'asc' },
          take: CLEANUP_PAGE_SIZE,
          select: { id: true }
        })
        for (const row of pending) {
          if (isStopped()) break
          await runCleanup(row.id)
        }
        if (pending.length < CLEANUP_PAGE_SIZE) break
        const nextCursor = pending[pending.length - 1]?.id
        if (!nextCursor || nextCursor === cursor) break
        cursor = nextCursor
      }
      if (!isStopped()) {
        let admit = true
        let freshness
        if (checkAdmission) {
          const admission = await checkAdmission()
          if (admission && admission.ok === false) {
            admit = false
            report(new Error(admission.reason ?? 'WORKER_ADMISSION_PAUSED'))
          }
        } else if (typeof checker?.checkSignatureFreshness === 'function') {
          freshness = await checker.checkSignatureFreshness()
          if (!freshness.fresh) {
            admit = false
            report(new Error(freshness.reason))
          }
        }
        if (admit && !isStopped())
          job = await service.checkNext(checker, scratchRoot, freshness ? { freshness } : undefined)
      }
    } catch (error) {
      report(error)
    }
    if (once) break
    // Even busy workers back off on failures; preserve failure visibility.
    if ((!job || failed) && !isStopped()) await pause()
  }
}
