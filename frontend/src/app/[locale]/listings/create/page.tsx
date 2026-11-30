import { redirect } from '@/i18n/routing'

export default function CreateListingPage({ params }: { params: { locale: string } }) {
  redirect({ href: '/publish', locale: params.locale })
}
