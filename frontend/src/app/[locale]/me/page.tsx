'use client'

import { useEffect, useState } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ProfileHeader } from '@/components/me/profile-header'
import { useAuthStore } from '@/stores/use-auth-store'
import { BackendOrders } from '@/components/me/backend-orders'
import { BackendListings } from '@/components/me/backend-listings'
import { ListingReviewQueue } from '@/components/me/listing-review-queue'
import { Card, CardContent } from '@/components/ui/card'
import { TestnetWalletSettings } from '@/components/web3/wallet-controls'
import { IdentitySettings } from '@/components/me/identity-settings'
import { useTranslations } from 'next-intl'

export default function MePage() {
  const t = useTranslations('mePage')
  const status = useAuthStore((state) => state.status)
  const role = useAuthStore((state) => state.view?.account.role)
  const [tab, setTab] = useState<'buyer' | 'seller'>('buyer')

  useEffect(() => {
    if (typeof window === 'undefined') return
    const param = new URLSearchParams(window.location.search).get('tab')
    if (param === 'buyer' || param === 'seller') setTab(param)
  }, [])

  const selectTab = (value: 'buyer' | 'seller') => {
    setTab(value)
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    params.set('tab', value)
    const next = `${window.location.pathname}?${params.toString()}`
    window.history.replaceState(window.history.state, '', next)
  }

  if (status === 'loading') return <p role="status">{t('loading')}</p>
  if (status !== 'authenticated')
    return (
      <Card>
        <CardContent className="p-8 text-center">
          <h1 className="text-xl font-semibold">{t('signInTitle')}</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('signInHint')}
          </p>
        </CardContent>
      </Card>
    )

  const isParticipant = role === 'participant'

  return (
    <div className="space-y-6">
      <ProfileHeader />
      <IdentitySettings />
      <TestnetWalletSettings />
      <ListingReviewQueue />
      {isParticipant && <BackendListings />}
      {isParticipant && (
        <Tabs value={tab} onValueChange={(value) => selectTab(value as 'buyer' | 'seller')}>
          <TabsList>
            <TabsTrigger value="buyer">{t('buyerTab')}</TabsTrigger>
            <TabsTrigger value="seller">{t('sellerTab')}</TabsTrigger>
          </TabsList>
          <TabsContent value="buyer" className="mt-4">
            <BackendOrders role="buyer" />
          </TabsContent>
          <TabsContent value="seller" className="mt-4">
            <BackendOrders role="seller" />
          </TabsContent>
        </Tabs>
      )}
    </div>
  )
}
