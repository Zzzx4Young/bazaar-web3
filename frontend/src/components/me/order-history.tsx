'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useApiResource } from '@/hooks/use-api-resource'
import type { OrderHistoryBundle } from '@/lib/order-api'
import { transactionLabel } from '@/lib/transaction-copy'

export function useOrderHistory(orderId: string) {
  return useApiResource<OrderHistoryBundle>(
    `/orders/${encodeURIComponent(orderId)}/history`,
    {},
    true
  )
}

export function OrderHistory({ history }: { history: ReturnType<typeof useOrderHistory> }) {
  const tDispute = useTranslations('orderDispute')
  const tHistory = useTranslations('orderHistory')
  const locale = useLocale()
  if (history.error)
    return (
      <p role="alert" className="text-sm text-destructive">
        {tHistory('loadError', { error: history.error })}
      </p>
    )
  const data = history.data
  return (
    <div className="space-y-4">
      {data?.deliveries.items.map((delivery) => (
        <section key={delivery.id} className="rounded-lg border p-4 text-sm">
          <h2 className="font-medium">
            {tHistory('deliveryNumber', { number: delivery.sequence })}
          </h2>
          {delivery.kind === 'digital' ? (
            <p>
              <a
                href={delivery.reference}
                target="_blank"
                rel="noopener noreferrer"
                className="break-all text-primary underline"
              >
                {tHistory('openDelivery')}
              </a>
              {delivery.accessCode && (
                <> · {tHistory('accessCode', { code: delivery.accessCode })}</>
              )}
            </p>
          ) : (
            <p>
              {delivery.carrier} · {delivery.reference}
            </p>
          )}
        </section>
      ))}
      {!!data?.issues.items.length && (
        <section className="rounded-lg border p-4 text-sm">
          <h2 className="font-medium">{tHistory('issues')}</h2>
          {data.issues.items.map((issue) => (
            <p key={issue.id}>
              {transactionLabel(issue.status, locale)} · {issue.description}
            </p>
          ))}
        </section>
      )}
      {!!data?.refunds.items.length && (
        <section className="rounded-lg border p-4 text-sm">
          <h2 className="font-medium">{tHistory('refunds')}</h2>
          {data.refunds.items.map((refund) => (
            <p key={refund.id}>
              {transactionLabel(refund.status, locale)}
              {refund.returnOutcome ? ` · ${transactionLabel(refund.returnOutcome, locale)}` : ''}
              {refund.resolvedBy ? ` · ${tDispute('adminResolved')}` : ''}
            </p>
          ))}
        </section>
      )}
      {!!data?.settlements.items.length && (
        <section className="rounded-lg border p-4 text-sm">
          <h2 className="font-medium">{tHistory('settlements')}</h2>
          {data.settlements.items.map((settlement) => (
            <p key={settlement.id}>
              {transactionLabel(settlement.operation, locale)} · {settlement.price.amount}{' '}
              {settlement.price.currency}
            </p>
          ))}
        </section>
      )}
      {!!data?.events.items.length && (
        <section className="rounded-lg border p-4 text-sm">
          <h2 className="font-medium">{tHistory('events')}</h2>
          {data.events.items.map((event) => (
            <p key={event.id}>
              {transactionLabel(event.operation, locale)} ·{' '}
              {transactionLabel(event.fromState, locale)} →{' '}
              {transactionLabel(event.toState, locale)}
              {event.note ? ` · ${event.note}` : ''}
            </p>
          ))}
        </section>
      )}
    </div>
  )
}
