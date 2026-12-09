'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import type { Item } from '@/types'
import { fetchListingDetail, toItem } from '@/lib/backend-api'
import { apiErrorCopy } from '@/lib/api-error-copy'

export function useBackendListing(id: string) {
  const locale = useLocale()
  const [item, setItem] = useState<Item | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    fetchListingDetail(id)
      .then((value) => {
        if (!cancelled) setItem(toItem(value))
      })
      .catch((error) => {
        if (!cancelled) {
          setItem(null)
          setError(apiErrorCopy(error, locale))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [id, locale, revision])
  const reload = useCallback(() => setRevision((v) => v + 1), [])
  return { item, loading, error, reload }
}
