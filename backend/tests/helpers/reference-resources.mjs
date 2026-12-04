import { testUrl } from './database.mjs'

// The parent owns these random schemas; children use the same explicit cluster.
export function referenceUrls() {
  const base = testUrl()
  if (base.hostname !== '127.0.0.1' || !base.port || ['5432', '55432', '55433'].includes(base.port))
    throw new Error('Explicit isolated reference test cluster required')
  const business = new URL(process.env.REFERENCE_BUSINESS_URL)
  const privateUrl = new URL(process.env.REFERENCE_LEDGER_URL)
  for (const [url, pattern] of [[business, /^v2_[a-f0-9]{32}$/], [privateUrl, /^pl_[a-f0-9]{32}$/]]) {
    if (url.protocol !== base.protocol || url.hostname !== base.hostname ||
        url.port !== base.port || url.pathname !== base.pathname ||
        url.username !== base.username || url.password !== base.password ||
        !pattern.test(url.searchParams.get('schema') ?? ''))
      throw new Error('Reference child resource identity mismatch')
  }
  return { business, privateUrl }
}
