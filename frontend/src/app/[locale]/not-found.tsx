import { useTranslations } from 'next-intl'
import { Link } from '@/i18n/routing'
import { Button } from '@/components/ui/button'

export default function LocaleNotFoundPage() {
  const t = useTranslations('routeState')
  return (
    <section className="mx-auto max-w-lg space-y-4 rounded-xl border bg-card p-6 text-center">
      <h1 className="text-2xl font-bold">{t('notFoundTitle')}</h1>
      <p className="text-sm text-muted-foreground">{t('notFoundBody')}</p>
      <div className="flex justify-center gap-3">
        <Button asChild>
          <Link href="/">{t('backHome')}</Link>
        </Button>
        <Button asChild variant="outline">
          <Link href="/explore">{t('browseExplore')}</Link>
        </Button>
      </div>
    </section>
  )
}
