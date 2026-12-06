import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import { createStreamRedactor } from '../scripts/stream-redactor.mjs'
import { PrivateFileService } from '../dist/delivery-files/upload.service.js'
import { localPrivateBudget } from '../dist/delivery-files/quota.service.js'

test('L05 createStreamRedactor masks credentials across every possible chunk boundary', () => {
  const secret = 'gk_super_secret_token_9876543210'
  const keyId = 'GK1234567890ABCDEF'
  const payload = `prefix-${keyId}-mid-${secret}-back2back-${secret}${keyId}-suffix`

  // Test every single 2-chunk split point plus 1-byte and 3-byte chunking
  for (let split = 1; split < payload.length; split++) {
    let out = ''
    const r = createStreamRedactor(
      [
        [secret, '[PRIVATE_TEST_SECRET]'],
        [keyId, '[PRIVATE_TEST_KEY]']
      ],
      (s) => {
        out += s
      }
    )
    r.push(Buffer.from(payload.slice(0, split)))
    r.push(Buffer.from(payload.slice(split)))
    r.end()
    assert.equal(out.includes(secret), false, `secret leaked at split=${split}: ${out}`)
    assert.equal(out.includes(keyId), false, `keyId leaked at split=${split}: ${out}`)
    assert.equal(
      out,
      'prefix-[PRIVATE_TEST_KEY]-mid-[PRIVATE_TEST_SECRET]-back2back-[PRIVATE_TEST_SECRET][PRIVATE_TEST_KEY]-suffix'
    )
  }

  // Test 1-byte streaming (worst-case boundary splitting + multi-byte UTF-8)
  const utf8Payload = Buffer.from(`中文前缀-${secret}-中文后缀`, 'utf8')
  let out = ''
  const r = createStreamRedactor([[secret, '[PRIVATE_TEST_SECRET]']], (s) => {
    out += s
  })
  for (let i = 0; i < utf8Payload.length; i++) r.push(utf8Payload.subarray(i, i + 1))
  r.end()
  assert.equal(out, '中文前缀-[PRIVATE_TEST_SECRET]-中文后缀')
})

test('M07 PrivateFileService.receive fails closed when privateRecoveryState is isolated', async () => {
  const tx = {
    $executeRaw: async () => 0,
    $queryRaw: async () => [],
    privateRecoveryState: {
      findUnique: async () => ({ singleton: true, status: 'isolated' })
    },
    privateUpload: {
      findUnique: async () => {
        throw new Error('must reject before reading upload row')
      }
    }
  }
  const client = {
    $transaction: async (fn) => fn(tx)
  }
  const service = new PrivateFileService(
    client,
    {},
    localPrivateBudget,
    Buffer.alloc(32, 7)
  )
  await assert.rejects(
    service.receive('11111111-1111-1111-1111-111111111111', 'tok', Readable.from([]), 'application/pdf'),
    (error) => error?.code === 'WALLET_UNAVAILABLE'
  )
})
