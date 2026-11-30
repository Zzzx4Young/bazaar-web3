import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stable } from '../dist/web3/chain-observer.js'
const m = await import('../dist/auth/epoch-transition.js').catch((e) => {
  if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e
  return {}
})
const context = 'bazaar-wallet-epoch-transition-v1\n'
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'epoch-document-'))
  const keys = generateKeyPairSync('ed25519')
  const publicKeyFile = join(root, 'public.pem'),
    file = join(root, 'grant.json')
  await writeFile(publicKeyFile, keys.publicKey.export({ type: 'spki', format: 'pem' }), {
    mode: 0o600
  })
  const ledgerId = randomUUID(),
    beforeEpoch = randomUUID()
  const plan = {
    runId: randomUUID(),
    newEpoch: randomUUID(),
    backupId: randomUUID(),
    backupDigest: 'a'.repeat(64),
    target: {
      clusterId: '123',
      databaseOid: '234',
      databaseName: 'bazaar_web3_restore_' + 'a'.repeat(32),
      schemaOid: '345',
      schemaName: 'v2_test'
    }
  }
  const beforeMeta = { singleton: true, ledgerId, recoveryEpoch: beforeEpoch, maintenance: false }
  const payload = {
    version: 1,
    kind: 'wallet-epoch-transition',
    purpose: 'rotate-recovery-epoch',
    environmentId: 'local-test',
    ledgerId,
    namespace: 'wallet',
    checkpointHash: 'b'.repeat(64),
    configurationVersion: 'C1',
    plan,
    nonce: randomUUID(),
    issuedAt: '2026-11-29T00:00:00.000Z',
    expiresAt: '2026-11-29T00:05:00.000Z',
    acceptedHead: { version: 1, ledgerId, sequence: 1, digest: 'c'.repeat(64) },
    beforeMeta,
    afterMeta: { ...beforeMeta, recoveryEpoch: plan.newEpoch },
    beforeMetadataDigest: 'd'.repeat(64),
    afterMetadataDigest: 'e'.repeat(64),
    beforeHistory: {
      version: 1,
      namespace: 'wallet',
      ledgerId,
      metadataDigest: 'd'.repeat(64),
      rows: {
        WalletLedgerClaim: [],
        WalletLedgerEvent: [],
        PaymentLedgerIntent: [],
        PaymentLedgerResolution: [],
        PaymentLedgerRefundExit: []
      }
    }
  }
  const expected = {
    plan,
    environmentId: payload.environmentId,
    ledgerId,
    checkpointHash: payload.checkpointHash,
    configurationVersion: 'C1'
  }
  async function write(p = payload, signingKeys = keys, signingContext = context) {
    await writeFile(
      file,
      JSON.stringify({
        payload: p,
        signature: sign(
          null,
          Buffer.from(signingContext + stable(p)),
          signingKeys.privateKey
        ).toString('base64')
      }),
      { mode: 0o600 }
    )
  }
  return {
    root,
    file,
    publicKeyFile,
    payload,
    expected,
    write,
    async read(p = payload) {
      await write(p)
      return m.readEpochTransitionAuthorization({
        authorizationFile: file,
        publicKeyFile,
        expected,
        now: () => new Date('2026-11-29T00:01:00.000Z')
      })
    }
  }
}
test('epoch authority: dedicated signature authorizes only exact closed plan and full metadata', async () => {
  assert.equal(typeof m.readEpochTransitionAuthorization, 'function')
  const t = await fixture()
  try {
    const out = await t.read()
    assert.deepEqual(out.payload, t.payload)
    const variants = [
      { ...t.payload, kind: 'recovery-authorization' },
      { ...t.payload, purpose: 'decrypt-custody' },
      { ...t.payload, ledgerId: randomUUID() },
      { ...t.payload, checkpointHash: 'f'.repeat(64) },
      { ...t.payload, plan: { ...t.payload.plan, runId: randomUUID() } },
      {
        ...t.payload,
        plan: { ...t.payload.plan, target: { ...t.payload.plan.target, databaseOid: '999' } }
      },
      { ...t.payload, afterMeta: { ...t.payload.afterMeta, maintenance: true } },
      { ...t.payload, afterMeta: { ...t.payload.afterMeta, recoveryEpoch: randomUUID() } },
      { ...t.payload, expiresAt: '2026-11-29T00:06:00.000Z' },
      { ...t.payload, issuedAt: '2026-11-29T00:02:00.000Z' },
      { ...t.payload, expiresAt: '2026-11-29T00:01:00.000Z' },
      { ...t.payload, ignoredByParser: true }
    ]
    for (const variant of variants) await assert.rejects(t.read(variant))
    await t.write(t.payload, generateKeyPairSync('ed25519'))
    await assert.rejects(
      m.readEpochTransitionAuthorization({
        authorizationFile: t.file,
        publicKeyFile: t.publicKeyFile,
        expected: t.expected
      })
    )
    await t.write(t.payload, undefined, 'bazaar-recovery-document-v1\n')
    await assert.rejects(
      m.readEpochTransitionAuthorization({
        authorizationFile: t.file,
        publicKeyFile: t.publicKeyFile,
        expected: t.expected
      })
    )
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})
test('epoch restore: explicit prepare/complete separate long copying from short authorization', async () => {
  const { PrivateRecoveryService } = await import('../dist/delivery-files/private-recovery.js')
  assert.equal(typeof PrivateRecoveryService.prototype.prepareIsolated, 'function')
  assert.equal(typeof PrivateRecoveryService.prototype.completeIsolated, 'function')
})
