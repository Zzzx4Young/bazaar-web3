'use client'

import { useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { apiErrorCopy } from '@/lib/api-error-copy'
import { authenticatedPost } from '@/lib/authenticated-api'
import { transactionLabel } from '@/lib/transaction-copy'
import { useApiResource } from '@/hooks/use-api-resource'
import { useAuthStore } from '@/stores/use-auth-store'

type ReviewEntry = {
  id: string
  title: string
  type: 'physical' | 'digital'
  reviewStatus: 'clear' | 'paused' | 'rejected'
  reviewPending: boolean
  reviewKind: string | null
  reviewReason: string | null
  events: { action: string; reason: string; evidence: string | null; createdAt: string }[]
  orders: { id: string; status: string }[]
}

export function ListingReviewQueue() {
  const isAdmin = useAuthStore((state) => state.view?.account.role === 'admin')
  return isAdmin ? <AdminListingReviewQueue /> : null
}

function AdminListingReviewQueue() {
  const locale = useLocale()
  const t = useTranslations('commitmentUi')
  const resource = useApiResource<ReviewEntry[]>('/listings/review-queue', {}, true)
  const [reasons, setReasons] = useState<Record<string, string>>({})
  const [returnOutcomes, setReturnOutcomes] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const idempotencyKeys = useRef<Map<string, string>>(new Map())
  const run = async (
    path: string,
    body: unknown,
    options: { idempotent?: boolean; clearEntryId?: string; clearOrderId?: string } = {}
  ) => {
    setError('')
    setBusy(true)
    const idempotencyScope = `${path}:${JSON.stringify(body)}`
    let key: string | undefined
    if (options.idempotent) {
      key = idempotencyKeys.current.get(idempotencyScope) ?? crypto.randomUUID()
      idempotencyKeys.current.set(idempotencyScope, key)
    }
    try {
      await authenticatedPost(path, body, key)
      if (options.idempotent) idempotencyKeys.current.delete(idempotencyScope)
      if (options.clearEntryId) {
        setReasons((prev) => {
          const next = { ...prev }
          delete next[options.clearEntryId!]
          return next
        })
      }
      if (options.clearOrderId) {
        setReturnOutcomes((prev) => {
          const next = { ...prev }
          delete next[options.clearOrderId!]
          return next
        })
      }
      resource.reload()
    } catch (cause) {
      setError(apiErrorCopy(cause, locale))
    } finally {
      setBusy(false)
    }
  }
  return <section className="space-y-3 rounded-xl border p-5">
    <h2 className="text-lg font-semibold">{t('reviewQueue')}</h2>
    {resource.loading && (
      <p role="status" className="text-sm text-muted-foreground">
        {locale === 'en' ? 'Loading review queue…' : '正在加载复核队列…'}
      </p>
    )}
    {resource.error && <p role="alert" className="text-sm text-destructive">{resource.error}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!resource.loading && !resource.error && resource.data?.length === 0 && (
      <p className="text-sm text-muted-foreground">
        {locale === 'en' ? 'No listings pending review.' : '当前没有待复核的商品。'}
      </p>
    )}
    {resource.data?.map((entry) => {
      const reason = reasons[entry.id] ?? ''
      return <article key={entry.id} className="space-y-2 border-t pt-3">
        <h3 className="font-medium">{entry.title} · {entry.reviewStatus === 'paused' ? t('underReview')
          : entry.reviewStatus === 'rejected' ? t('rule_violation') : t('reportPending')}</h3>
        <p className="text-sm">{entry.reviewReason}</p>
        <ol className="space-y-1 text-xs text-muted-foreground">
          {entry.events.map((event, index) => <li key={index}>
            {event.createdAt} · {event.action} · {event.reason}
            {event.evidence && <pre className="whitespace-pre-wrap break-all">{event.evidence}</pre>}
          </li>)}
        </ol>
        <Textarea aria-label={t('reviewReason')} placeholder={t('reviewReason')} value={reason}
          onChange={(event) => setReasons((prev) => ({ ...prev, [entry.id]: event.target.value }))} />
        {entry.reviewStatus === 'clear' && entry.reviewPending && <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={busy || !reason.trim()}
            onClick={() => void run(
              `/listings/${entry.id}/pause-review`,
              { kind: entry.reviewKind ?? 'listing_rule', reason },
              { clearEntryId: entry.id }
            )}>{t('pauseReview')}</Button>
          <Button type="button" variant="outline" disabled={busy || !reason.trim()}
            onClick={() => void run(
              `/listings/${entry.id}/dismiss-report`,
              { reason },
              { clearEntryId: entry.id }
            )}>{t('dismissReport')}</Button>
        </div>}
        {entry.reviewStatus === 'paused' && <div className="flex flex-wrap gap-2">
          {(['resume', 'continue_pause', 'rule_violation'] as const).map((outcome) =>
            <Button key={outcome} type="button" variant="outline"
              disabled={busy || !reason.trim()}
              onClick={() => void run(
                `/listings/${entry.id}/review`,
                { outcome, reason },
                { clearEntryId: entry.id }
              )}>
              {t(outcome)}
            </Button>)}
        </div>}
        {entry.reviewStatus === 'rejected' && entry.orders.map((order) => {
          const returnOutcome = returnOutcomes[order.id] ?? 'not_sent'
          return <div key={order.id} className="space-y-2 rounded border p-2 text-sm">
            <p>{order.id} · {transactionLabel(order.status, locale)}</p>
            {entry.type === 'physical' && order.status !== 'pending_payment' && <select className="rounded border bg-background p-2"
              aria-label={t('returnOutcome')} value={returnOutcome}
              onChange={(event) => setReturnOutcomes((prev) => ({ ...prev, [order.id]: event.target.value }))}>
              <option value="not_sent">{t('notSent')}</option>
              <option value="returned">{t('returned')}</option>
              <option value="not_required">{t('notRequired')}</option>
            </select>}
            <Button type="button" variant="outline" disabled={busy || !reason.trim()}
              onClick={() => void run(
                `/listings/${entry.id}/review-orders/${order.id}/resolve`,
                {
                  reason,
                  ...(order.status === 'pending_payment' || entry.type !== 'physical'
                    ? {}
                    : { returnOutcome })
                },
                { idempotent: true, clearEntryId: entry.id, clearOrderId: order.id }
              )}>
              {order.status === 'pending_payment' ? t('manualCancel') : t('manualRefund')}
            </Button>
          </div>
        })}
      </article>
    })}
  </section>
}
