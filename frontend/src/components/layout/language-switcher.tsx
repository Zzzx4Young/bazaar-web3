'use client'

import { useLocale } from 'next-intl'
import { usePathname, useRouter } from '@/i18n/routing'
import { Languages } from 'lucide-react'

const LABELS: Record<string, string> = {
  'zh-CN': '中文',
  en: 'EN'
}

export function LanguageSwitcher() {
  const locale = useLocale()
  const router = useRouter()
  const pathname = usePathname()

  const next = locale === 'zh-CN' ? 'en' : 'zh-CN'
  const label = locale === 'zh-CN' ? '切换语言' : 'Switch language'

  return (
    <button
      type="button"
      onClick={() => {
        const search = typeof window !== 'undefined' ? window.location.search : ''
        const target = search ? `${pathname}${search}` : pathname
        router.replace(target, { locale: next })
      }}
      className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground transition hover:border-primary hover:text-foreground"
      aria-label={label}
    >
      <Languages className="h-3.5 w-3.5" />
      {LABELS[locale] ?? locale}
    </button>
  )
}