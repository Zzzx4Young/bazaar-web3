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

test('L05 createStreamRedactor preserves non-BMP UTF-16 surrogate pairs across independent UTF-8 stdout/stderr sinks', () => {
  const secret = 'SYNTH_SECRET_9988'
  const shortKey = 'SYNTHK'
  const replacements = [
    [secret, '[MASKED_SECRET]'],
    [shortKey, '[MASKED_KEY]']
  ]

  // 1. Exact overlap cut landing inside emoji surrogate pair (overlap = 5 for 6-char secret)
  const emojiWrites = []
  const emojiRedactor = createStreamRedactor([[shortKey, '[MASKED_KEY]']], (part) => {
    emojiWrites.push(Buffer.from(part, 'utf8'))
  })
  emojiRedactor.push(Buffer.from('💡1234', 'utf8'))
  emojiRedactor.end()
  assert.equal(Buffer.concat(emojiWrites).toString('utf8'), '💡1234')

  // 2. Sweep prefix/suffix lengths and 1-byte UTF-8 chunking with emoji + credentials at boundary & tail
  const stdoutWrites = []
  const stderrWrites = []
  const stdoutRedactor = createStreamRedactor(replacements, (part) => {
    stdoutWrites.push(Buffer.from(part, 'utf8'))
  })
  const stderrRedactor = createStreamRedactor(replacements, (part) => {
    stderrWrites.push(Buffer.from(part, 'utf8'))
  })

  const stdoutText = `stdout-💡🚀-中文-${secret}-tail-${shortKey}`
  const stderrText = `stderr-🎉-${shortKey}-mid-🧪1234-${secret}`
  const stdoutBuf = Buffer.from(stdoutText, 'utf8')
  const stderrBuf = Buffer.from(stderrText, 'utf8')

  // Interleave 1-byte and 3-byte chunks across both independent sinks
  for (let i = 0; i < Math.max(stdoutBuf.length, stderrBuf.length); i++) {
    if (i < stdoutBuf.length) stdoutRedactor.push(stdoutBuf.subarray(i, i + 1))
    if (i * 3 < stderrBuf.length) stderrRedactor.push(stderrBuf.subarray(i * 3, i * 3 + 3))
  }
  stdoutRedactor.end()
  stderrRedactor.end()

  const decodedStdout = Buffer.concat(stdoutWrites).toString('utf8')
  const decodedStderr = Buffer.concat(stderrWrites).toString('utf8')
  assert.equal(decodedStdout, 'stdout-💡🚀-中文-[MASKED_SECRET]-tail-[MASKED_KEY]')
  assert.equal(decodedStderr, 'stderr-🎉-[MASKED_KEY]-mid-🧪1234-[MASKED_SECRET]')
  assert.equal(decodedStdout.includes(secret) || decodedStdout.includes(shortKey), false)
  assert.equal(decodedStderr.includes(secret) || decodedStderr.includes(shortKey), false)
  assert.equal(decodedStdout.includes('\uFFFD'), false)
  assert.equal(decodedStderr.includes('\uFFFD'), false)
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
