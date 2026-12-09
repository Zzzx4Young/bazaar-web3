'use client'
import { useLocale, useTranslations } from 'next-intl'
export function EscrowStatus({
  state,
  deadline,
  waiting
}: {
  state: string
  deadline?: number | null
  waiting?: boolean
}) {
  const t = useTranslations('web3')
  const locale = useLocale()
  const formattedDeadline =
    deadline != null ? `${new Date(deadline * 1000).toLocaleString(locale)} (${deadline})` : null
  return (
    <section className="space-y-2 rounded-xl border p-4">
      <p>{t('state', { value: t.has('states.' + state) ? t('states.' + state) : state })}</p>
      {waiting && <p role="status">{t('waiting')}</p>}
      {formattedDeadline != null && <p>{t('deadline', { value: formattedDeadline })}</p>}
      {state === 'Refunded' && <p>{t('refundLinks')}</p>}
      <p className="text-sm text-muted-foreground">{t('downloadWarning')}</p>
    </section>
  )
}
