import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { open, lstat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { Socket } from 'node:net'
import { readPublicationOwnerFile } from '../dist/auth/publication-daemon-config.js'
import { assertControlledRecoveryConfig } from '../dist/auth/recovery-profile.js'
import { readSignedCheckpoint } from '../dist/auth/recovery-authority.js'
import { privateRoot } from '../dist/delivery-files/private-backup.js'
import { syncBackupDirectory } from '../dist/delivery-files/backup-crypto.js'
import { stable } from '../dist/web3/chain-observer.js'

const hash = (value) => createHash('sha256').update(stable(value)).digest('hex')
const fail = () => {
  throw new Error('AUTHORIZED_RESTORE_CONFIG')
}
async function exists(file) {
  try {
    await lstat(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}
async function exclusiveJson(file, value) {
  if (typeof file !== 'string' || resolve(file) !== file) fail()
  await privateRoot(dirname(file))
  const fd = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  )
  try {
    await fd.writeFile(JSON.stringify(value))
    await fd.sync()
  } finally {
    await fd.close()
  }
  await syncBackupDirectory(dirname(file))
}

// Supervisor-provisioned pipe capability; no privileged executable or key
// configuration enters the restore process. Never retry an ambiguous operation.
export function createPipeEpochConsumption({ fd = 3, publicKeyFingerprint } = {}) {
  let attempted = false,
    savedReceipt,
    savedProof
  const hold = () => {
    throw new Error('AUTHORIZED_RESTORE_CUSTODIAN_HOLD')
  }
  return {
    async consume(receipt) {
      if (attempted) hold()
      attempted = true
      try {
        const response = await new Promise((resolveResponse, reject) => {
          const socket = new Socket({ fd, readable: true, writable: true })
          const chunks = []
          let length = 0,
            ended = false
          const finish = (error, value) => {
            if (ended) return
            ended = true
            clearTimeout(timer)
            socket.destroy()
            if (error) reject(error)
            else resolveResponse(value)
          }
          const timer = setTimeout(() => finish(new Error('timeout')), 10000)
          socket.on('error', (error) => finish(error))
          socket.on('end', () => finish(new Error('closed')))
          socket.on('close', () => finish(new Error('closed')))
          socket.on('data', (bytes) => {
            length += bytes.length
            if (length > 8000000) return finish(new Error('limit'))
            chunks.push(bytes)
            const body = Buffer.concat(chunks)
            if (body.includes(10)) {
              try {
                if (body[body.length - 1] !== 10 || body.indexOf(10) !== body.length - 1)
                  throw new Error('frame')
                finish(null, JSON.parse(body.toString('utf8')))
              } catch (error) {
                finish(error)
              }
            }
          })
          socket.end(JSON.stringify({ version: 1, operation: 'consume-proof', receipt }) + '\n')
        })
        if (
          response.status !== 'consumed' ||
          response.version !== 1 ||
          !Number.isSafeInteger(response.custodianUid) ||
          response.custodianUid === process.getuid?.() ||
          !publicKeyFingerprint ||
          response.publicKeyFingerprint !== publicKeyFingerprint ||
          !response.proof ||
          typeof response.proof !== 'object'
        )
          hold()
        savedReceipt = stable(receipt)
        savedProof = response.proof
      } catch {
        hold()
      }
    },
    async proof(receipt) {
      if (!savedProof || savedReceipt !== stable(receipt)) hold()
      return savedProof
    }
  }
}

async function readRestoreConfig() {
  const value = JSON.parse(
    (await readPublicationOwnerFile(process.env.WEB3_EPOCH_RESTORE_CONFIG_FILE ?? '')).toString(
      'utf8'
    )
  )
  const keys = [
    'version',
    'environmentId',
    'configurationVersion',
    'recoveryId',
    'checkpointHash',
    'usedDirectory'
  ]
  if (
    !value ||
    Object.keys(value).sort().join(',') !== keys.sort().join(',') ||
    value.version !== 1 ||
    !['environmentId', 'configurationVersion'].every(
      (k) => typeof value[k] === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value[k])
    ) ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.recoveryId) ||
    !/^[0-9a-f]{64}$/.test(value.checkpointHash) ||
    typeof value.usedDirectory !== 'string' ||
    resolve(value.usedDirectory) !== value.usedDirectory
  )
    fail()
  return value
}

// This is transport/assembly only. Core exports own the grant shape, signature,
// expiry, consumption, transition effect and durable future-guard verification.
export async function runAuthorizedRestore({
  operation,
  id,
  planFile,
  materialFile,
  runtime,
  backup,
  recovery,
  witness,
  target,
  targetUrl,
  store
}) {
  const core = await import('../dist/auth/epoch-transition.js')
  assertControlledRecoveryConfig(runtime.config, true)
  const checkpoint = runtime.config.web3.securityCheckpoint
  const owner = await readRestoreConfig()
  const cp = await readSignedCheckpoint(checkpoint)
  if (owner.environmentId !== checkpoint.environmentId || owner.checkpointHash !== cp.hash) fail()
  if (
    !/^\/bazaar_web3_restore_[a-f0-9]{16,40}$/.test(targetUrl.pathname) ||
    targetUrl.pathname === runtime.sourceUrl.pathname
  )
    fail()
  await witness.verify()

  if (operation === '--prepare-authorized-restore') {
    // Never overwrite unsigned material or renew a grant as a side effect of a
    // retry. A custodian must explicitly request/sign any replacement material.
    if (await exists(materialFile)) throw new Error('AUTHORIZED_RESTORE_MATERIAL_EXISTS')
    const manifest = await backup.read(id)
    if (
      targetUrl.searchParams.get('schema') !== manifest.schema ||
      !/^[_a-z][_a-z0-9]{0,62}$/.test(manifest.schema)
    )
      fail()
    let plan
    if (await exists(planFile)) {
      plan = JSON.parse((await readPublicationOwnerFile(planFile)).toString('utf8'))
      if (
        plan.runId !== owner.recoveryId ||
        plan.backupId !== id ||
        plan.backupDigest !== core.epochBackupDigest(manifest) ||
        stable(plan.target) !== stable(await core.readEpochTarget(target.client))
      )
        fail()
    } else {
      const [occupied] = await target.client.$queryRaw`
        SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=${manifest.schema}`
      if (occupied.n !== 0) throw new Error('AUTHORIZED_RESTORE_TARGET_OCCUPIED')
      // The manifest schema is validated above and the target is explicitly
      // owner-selected. Its OID becomes immutable plan identity before copying.
      await target.client.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${manifest.schema}"`)
      plan = {
        runId: owner.recoveryId,
        newEpoch: randomUUID(),
        backupId: id,
        backupDigest: core.epochBackupDigest(manifest),
        target: await core.readEpochTarget(target.client)
      }
      await exclusiveJson(planFile, plan)
    }
    const result = await recovery.prepareIsolated(id, target.client, targetUrl, store, plan)
    // The five-minute window starts only AFTER database/object preparation.
    // No private grant-signing key or callback enters this CLI path.
    const authorization = await core.prepareEpochTransitionAuthorization({
      witness,
      checkpoint,
      plan,
      configurationVersion: owner.configurationVersion,
      nonce: randomUUID()
    })
    await exclusiveJson(materialFile, authorization)
    console.log(
      JSON.stringify({
        status: 'prepared',
        runId: result.runId,
        planHash: hash(plan),
        unsignedMaterialHash: hash(authorization),
        applicationOpened: false
      })
    )
    return
  }

  const plan = JSON.parse((await readPublicationOwnerFile(planFile)).toString('utf8'))
  if (
    plan.runId !== id ||
    plan.runId !== owner.recoveryId ||
    stable(plan.target) !== stable(await core.readEpochTarget(target.client))
  )
    fail()
  const publicKeyFingerprint = createHash('sha256')
    .update(
      createPublicKey(
        await (await import('node:fs/promises')).readFile(checkpoint.publicKeyFile)
      ).export({ format: 'der', type: 'spki' })
    )
    .digest('hex')
  const consumption = createPipeEpochConsumption({ publicKeyFingerprint })
  const handler = core.createEpochTransitionHandler({
    witness,
    checkpoint,
    authorizationFile: materialFile,
    usedDirectory: owner.usedDirectory,
    configurationVersion: owner.configurationVersion,
    consumption
  })
  const result = await recovery.completeIsolated(target.client, targetUrl, store, { plan, handler })
  console.log(
    JSON.stringify({
      status: 'isolated',
      runId: result.runId,
      planHash: hash(plan),
      applicationOpened: false,
      missingCount: result.missing.length
    })
  )
}
