#!/usr/bin/env node
import { Buffer } from 'node:buffer'
// Controlled local custody adapter. Launch under a dedicated UID by an owner
// supervisor. stdin/stdout are private protocol pipes, never an application log.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import {
  readPublicationDaemonConfig,
  readPublicationOwnerFile
} from '../dist/auth/publication-daemon-config.js'
import { LocalCheckpointPublicationStore } from '../dist/auth/checkpoint-publication.js'
import { LocalRecoveryAuthorizationJournal } from '../dist/auth/recovery-authorization-publication.js'
import { PublishedRecoveryConsumptionGuard } from '../dist/auth/recovery-consumption-checkpoint.js'
import { stable } from '../dist/web3/chain-observer.js'

const hold = () => {
  throw new Error('AUTHORIZED_RESTORE_CUSTODIAN_HOLD')
}
async function pinnedKey(file) {
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = await f.stat()
    if (
      !s.isFile() ||
      s.uid !== 0 ||
      s.nlink !== 1 ||
      (s.mode & 0o7777) !== 0o644 ||
      s.size > 16384
    )
      hold()
    return createPublicKey(await f.readFile()).export({ format: 'der', type: 'spki' })
  } finally {
    await f.close()
  }
}
async function input(limit) {
  const chunks = []
  let size = 0
  for await (const b of process.stdin) {
    size += b.length
    if (size > limit) hold()
    chunks.push(b)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
try {
  const [operation, configFile, guardPinFile, runtimeUid] = process.argv.slice(2)
  if (
    process.argv.length !== 6 ||
    !['--sign', '--consume-proof'].includes(operation) ||
    !/^\d+$/.test(runtimeUid) ||
    Number(runtimeUid) === process.getuid?.()
  )
    hold()
  const owner = await readPublicationDaemonConfig({
    WEB3_PUBLICATION_CUSTODY_CONFIG_FILE: configFile
  })
  if (!owner.authorizationJournal || owner.baselineCheckpoints?.length) hold()
  const localKey = createPublicKey(await readPublicationOwnerFile(owner.publicKeyFile, 16384))
  const keyBytes = localKey.export({ format: 'der', type: 'spki' })
  if (localKey.asymmetricKeyType !== 'ed25519' || !keyBytes.equals(await pinnedKey(guardPinFile)))
    hold()
  const core = await import('../dist/auth/epoch-transition.js')
  if (operation === '--sign') {
    // This mode is an explicit, separate owner action after long prepare.
    const payload = await input(4000000)
    if (
      payload.environmentId !== owner.environmentId ||
      payload.configurationVersion !== owner.configurationVersion ||
      payload.plan?.runId !== owner.authorizationJournal.recoveryId ||
      payload.checkpointHash !== owner.authorizationJournal.checkpointHash
    )
      hold()
    const signer = createPrivateKey(await readPublicationOwnerFile(owner.privateKeyFile, 16384))
    if (!createPublicKey(signer).export({ format: 'der', type: 'spki' }).equals(keyBytes)) hold()
    const document = {
      payload,
      signature: sign(
        null,
        Buffer.from(core.epochTransitionContext + stable(payload)),
        signer
      ).toString('base64')
    }
    // Parsing, exact purpose and field validation are owned by the core.
    const { verifyEpochDocument } = await import('../dist/auth/epoch-transition-proof.js')
    verifyEpochDocument(document, await readPublicationOwnerFile(owner.publicKeyFile, 16384))
    process.stdout.write(JSON.stringify(document) + '\n')
  } else {
    const request = await input(8192)
    if (
      !request ||
      Object.keys(request).sort().join(',') !== 'operation,receipt,version' ||
      request.version !== 1 ||
      request.operation !== 'consume-proof'
    )
      hold()
    const j = owner.authorizationJournal
    const journal = new LocalRecoveryAuthorizationJournal({
      directory: j.directory,
      usedDirectory: j.usedDirectory,
      binding: {
        environmentId: owner.environmentId,
        recoveryId: j.recoveryId,
        checkpointHash: j.checkpointHash,
        configurationVersion: owner.configurationVersion
      }
    })
    const store = new LocalCheckpointPublicationStore({
      directory: owner.custodyDirectory,
      publicKeyFile: owner.publicKeyFile,
      privateKeyFile: owner.privateKeyFile,
      encryptionKey: await readPublicationOwnerFile(owner.encryptionKeyFile, 32),
      environmentId: owner.environmentId,
      configurationVersion: owner.configurationVersion
    })
    const consumption = core.createPublishedEpochConsumption({
      journal,
      store,
      guard: new PublishedRecoveryConsumptionGuard({ journal, store })
    })
    await consumption.consume(request.receipt)
    const proof = await consumption.proof(request.receipt)
    process.stdout.write(
      JSON.stringify({
        version: 1,
        status: 'consumed',
        custodianUid: process.getuid(),
        publicKeyFingerprint: createHash('sha256').update(keyBytes).digest('hex'),
        proof
      }) + '\n'
    )
  }
} catch {
  // Do not retry, remove a nonce, reconcile, or print an input on any failure.
  process.stderr.write('AUTHORIZED_RESTORE_CUSTODIAN_HOLD\n')
  process.exitCode = 1
}
