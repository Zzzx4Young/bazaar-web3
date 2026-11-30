// 价格与日期格式化工具
import type { Currency } from '@/types'

const CURRENCY_SYMBOL: Partial<Record<Currency, string>> = {
  CNY: '¥',
  JPY: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  USDT: '₮',
  ETH: 'Ξ',
  SOL: '◎'
}

const SUFFIX_CURRENCIES = new Set<string>(['BTC', 'ETH', 'SOL', 'USDC'])

export function formatPrice(
  amount: number | string,
  currency: Currency,
  locale = 'zh-CN'
): string {
  if (typeof amount === 'number' && !Number.isFinite(amount)) return `— ${currency}`
  if (typeof amount === 'string' && amount.trim().toLowerCase() === 'nan') return `— ${currency}`
  if (SUFFIX_CURRENCIES.has(currency)) {
    return `${amount} ${currency}`
  }
  const symbol = CURRENCY_SYMBOL[currency]
  const formatted =
    typeof amount === 'string'
      ? amount
      : amount.toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', { maximumFractionDigits: 2 })
  return symbol ? `${symbol}${formatted}` : `${formatted} ${currency}`
}

export function formatDate(iso: string, locale = 'zh-CN'): string {
  const d = new Date(iso)
  const now = new Date()
  const diffMs = now.getTime() - d.getTime()
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))
  const isEn = locale === 'en'

  if (diffDays === 0) return isEn ? 'Today' : '今天'
  if (diffDays === 1) return isEn ? 'Yesterday' : '昨天'
  if (diffDays < 7) return isEn ? `${diffDays} days ago` : `${diffDays} 天前`
  if (diffDays < 30) {
    const weeks = Math.floor(diffDays / 7)
    return isEn ? `${weeks} ${weeks === 1 ? 'week' : 'weeks'} ago` : `${weeks} 周前`
  }
  return d.toLocaleDateString(isEn ? 'en-US' : 'zh-CN')
}
