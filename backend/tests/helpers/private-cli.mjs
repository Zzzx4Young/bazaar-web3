// Isolated fixtures only. Production entrypoints are always spawned unchanged.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { randomBytes, randomUUID, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { connect, testUrl, sandbox } from './database.mjs'
import { withTestCleanup, createOwnedDatabase } from './owned-database.mjs'
import { isolatedLedger } from './wallet-ledger.mjs'
import { isolatedPrivateLedger } from './private-ledger.mjs'
import { PrivateBackupService } from '../../dist/delivery-files/private-backup.js'
import { LocalPrivateObjectStore, GaragePrivateObjectStore } from '../../dist/delivery-files/object-store.js'
import { LedgerWitness } from '../../dist/auth/ledger-witness.js'
import { publishWitnessCheckpoint } from '../../dist/auth/checkpoint-publisher.js'
import { enrollPublication } from '../../dist/auth/publication-enrollment.js'
import { stable } from '../../dist/web3/chain-observer.js'

export async function privateCliFixture(t, options = {}) {
  const base = testUrl()
  // Explicit test endpoint; never inherit development credentials or .env.
  assert.equal(base.hostname, '127.0.0.1')
  assert.ok(![5432, 55432, 55433].includes(Number(base.port)))
  const root = await mkdtemp(join(tmpdir(), 'pr5-cli-'))
  const cleanup = []
  t.after(() => withTestCleanup(async () => {}, [
    ...cleanup.map((close, index) => [`cli-cleanup-${index}`, close]).reverse(),
    ['cli-fixture-root', () => rm(root, { recursive: true, force: true })]
  ]))
  const admin = await connect(base)
  cleanup.push(() => admin.onModuleDestroy())
  const dropWhenIdle = async (capability, database) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const sessions = await admin.client.$queryRaw`
        SELECT backend_type AS "backendType" FROM pg_stat_activity WHERE datname=${database}`
      if (sessions.length) console.log(JSON.stringify({ event: 'owned_cli_cleanup_wait',
        database, attempt, sessions }))
      if (sessions.some((s) => s.backendType !== 'autovacuum worker')) {
        if (attempt >= 8)
          throw new Error('Owned CLI database still has fixture or foreign sessions')
        await new Promise((resolve) => setTimeout(resolve, 250))
        continue
      }
      if (!sessions.length) {
        try { return await capability.drop() } catch (error) {
          // A background vacuum may start during CHECKPOINT. Retry only this
          // session refusal; failed CHECKPOINT/identity/DROP errors stay fatal.
          if (error.message !== 'Owned database still has sessions; disconnect fixture clients first')
            throw error
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw new Error('Owned CLI database did not become idle; left intact')
  }
  const name = 't10_entry_' + randomUUID().replaceAll('-', '')
  const owned = await createOwnedDatabase(admin, name)
  cleanup.push(() => dropWhenIdle(owned, name))
  const business = new URL(base)
  business.pathname = '/' + name
  const walletRoot = join(root, 'wallet')
  await mkdir(walletRoot, { mode: 0o700 })
  // W05 factories can seed an actual original order in an independently owned
  // business DB; service-only fixtures normally share a cluster/database.
  const seed = options.seed ? await options.seed({ witnessDirectory: walletRoot }, business) : null
  const db = seed?.db ?? await sandbox(business)
  if (seed) cleanup.push(() => seed.close())
  else cleanup.push(() => db.close())
  const wallet = seed?.security ?? await isolatedLedger({ witnessDirectory: walletRoot })
  if (!seed) {
    cleanup.push(() => wallet.close())
    const walletAccount = await db.client.account.create({ data: { loginName: randomUUID(), displayName: 'CLI wallet fixture' } })
    await wallet.witness.run((tx) => tx.$executeRaw`INSERT INTO "WalletLedgerAccount" ("accountId", "chainId") VALUES (${walletAccount.id}::uuid,11155111)`)
  }
  const p = await isolatedPrivateLedger()
  cleanup.push(() => p.close())
  const role = 'cli_private_' + randomBytes(8).toString('hex')
  const password = randomBytes(24).toString('hex')
  await admin.client.$executeRawUnsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`)
  cleanup.push(async () => {
    // The owning private schema is dropped first by the cleanup stack.
    await admin.client.$executeRawUnsafe(`DROP OWNED BY "${role}"`)
    await admin.client.$executeRawUnsafe(`DROP ROLE "${role}"`)
  })
  const schema = p.url.searchParams.get('schema')
  await admin.client.$executeRawUnsafe(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`)
  await admin.client.$executeRawUnsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`)
  await admin.client.$executeRawUnsafe(`GRANT INSERT ON "${schema}"."PrivateLedgerEvent", "${schema}"."LedgerPublicationOutbox", "${schema}"."LedgerPublicationReceipt" TO "${role}"`)
  await admin.client.$executeRawUnsafe(`GRANT SELECT ON SEQUENCE "${schema}"."LedgerPublicationFence" TO "${role}"`)
  const privateUrl = new URL(p.url)
  privateUrl.username = role
  privateUrl.password = password
  const put = async (name, content, mode = 0o600) => {
    const path = join(root, name)
    await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content), { mode })
    return path
  }
  const key = randomBytes(32)
  const portServer = createTcpServer()
  portServer.listen(0, '127.0.0.1')
  await once(portServer, 'listening')
  const origin = 'http://127.0.0.1:' + portServer.address().port
  await new Promise((resolve) => portServer.close(resolve))
  let objectReads = 0
  const bytes = Buffer.from('isolated CLI private object')
  let fileInput
  let sourceStore
  let restoreBucket = 'cli-restored'
  if (options.garage) {
    restoreBucket = options.garage.restoreBucket
    sourceStore = new GaragePrivateObjectStore({
      endpoint: options.garage.endpoint,
      bucket: options.garage.bucket,
      accessKeyId: options.garage.accessKeyId,
      secretAccessKey: options.garage.secretAccessKey
    })
    fileInput = {
      uploadOrigin: origin,
      endpoint: options.garage.endpoint,
      bucket: options.garage.bucket,
      accessKeyIdFile: await put('s3-access', options.garage.accessKeyId),
      secretAccessKeyFile: await put('s3-secret', options.garage.secretAccessKey),
      uploadKeyFile: await put('upload-key', key.toString('hex')),
      scratchRoot: root,
      budget: { globalBytes: 8000000000, globalUploads: 8, checkConcurrency: 1, checkQueue: 4 },
      checker: { image: 'sha256:' + 'a'.repeat(64), memoryBytes: 4000000000, cpus: 1, pids: 32, tmpBytes: 2200000000, wallSeconds: 120 }
    }
  } else {
    const objectServer = createServer((req, res) => {
      objectReads++
      res.writeHead(200, { 'Content-Length': bytes.length, 'Content-Type': 'application/octet-stream' })
      res.end(bytes)
    })
    objectServer.listen(0, '127.0.0.1')
    await once(objectServer, 'listening')
    cleanup.push(() => new Promise((resolve) => objectServer.close(resolve)))
    fileInput = {
      uploadOrigin: origin,
      endpoint: 'http://127.0.0.1:' + objectServer.address().port,
      bucket: 'cli-original',
      accessKeyIdFile: await put('s3-access', 'isolated-test'),
      secretAccessKeyFile: await put('s3-secret', randomBytes(16).toString('hex')),
      uploadKeyFile: await put('upload-key', key.toString('hex')),
      scratchRoot: root,
      budget: { globalBytes: 8000000000, globalUploads: 8, checkConcurrency: 1, checkQueue: 4 },
      checker: { image: 'sha256:' + 'a'.repeat(64), memoryBytes: 4000000000, cpus: 1, pids: 32, tmpBytes: 2200000000, wallSeconds: 120 }
    }
  }
  const lifecycleInput = { urlFile: await put('private-url', privateUrl.toString()), ledgerId: p.id, witnessDirectory: p.root }
  const env = {
    PATH: process.env.PATH, NODE_ENV: 'test', APP_ORIGIN: 'http://localhost:3000',
    DATABASE_URL_FILE: await put('business-url', db.url.toString()),
    WEB3_ENABLED: '1', WEB3_CHAIN_ID: '11155111',
    WEB3_TOKEN_ADDRESS: '0x' + '1'.repeat(40), WEB3_ESCROW_ADDRESS: '0x' + '2'.repeat(40),
    WEB3_RPC_PRIMARY: 'https://one.invalid', WEB3_RPC_SECONDARY: 'https://two.invalid',
    WEB3_SECURITY_LEDGER_URL_FILE: await put('wallet-url', wallet.url.toString()),
    WEB3_SECURITY_LEDGER_ID: wallet.id, WEB3_SECURITY_WITNESS_DIR: walletRoot,
    PRIVATE_FILE_CONFIG_FILE: await put('files.json', fileInput),
    PRIVATE_LIFECYCLE_CONFIG_FILE: await put('lifecycle.json', lifecycleInput)
  }
  const [identity] = await admin.client.$queryRaw`SELECT system_identifier::text AS cluster FROM pg_control_system()`
  console.log(JSON.stringify({ event: 'cli_fixture', cluster: identity.cluster, port: base.port, business: name, businessSchema: db.schema, walletSchema: wallet.url.searchParams.get('schema'), privateSchema: schema, walletLedgerId: wallet.id, privateLedgerId: p.id, uid: process.getuid(), privateRole: role, configNames: Object.keys(env).filter((k) => k.endsWith('_FILE')) }))
  const start = (script, args = [], override = {}, transport) => {
    const childEnv = { ...env, ...override }
    for (const k of Object.keys(childEnv)) if (childEnv[k] === undefined) delete childEnv[k]
    const child = spawn(process.execPath, ['scripts/' + script, ...args], { env: childEnv, stdio: transport ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'] })
    transport?.(child)
    let output = ''
    child.stdout.on('data', (b) => { output += b })
    child.stderr.on('data', (b) => { output += b })
    const done = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        console.log(JSON.stringify({ event: 'cli_exit', command: ['node', 'scripts/' + script, ...args], code, signal, output: output.replaceAll(password, '[REDACTED]').replaceAll(base.password, '[REDACTED]') }))
        resolve({ code, signal, output })
      })
    })
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await done
    }
    cleanup.push(stop)
    return { child, done, stop, output: () => output }
  }
  const gateway = async (override = {}) => {
    const proc = start('run-private-upload-gateway.mjs', [], override)
    const deadline = Date.now() + 15000
    while (!proc.output().includes('gateway ready') && proc.child.exitCode === null && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.match(proc.output(), /gateway ready/, proc.output())
    return proc
  }
  const backupRoot = join(root, 'backups')
  const objects = join(root, 'objects')
  await mkdir(backupRoot, { mode: 0o700 })
  await mkdir(objects, { mode: 0o700 })
  const backupKey = randomBytes(32)
  const backup = new PrivateBackupService(
    db.client,
    db.url,
    sourceStore ?? new LocalPrivateObjectStore(objects),
    p.ledger,
    backupKey,
    backupRoot
  )
  const createRestoreTarget = async (override = {}) => {
    const targetName = 'bazaar_web3_restore_' + randomUUID().replaceAll('-', '')
    const targetOwned = await createOwnedDatabase(admin, targetName)
    const [created] = await admin.client.$queryRaw`
      SELECT d.datname AS database,d.oid::text AS oid,d.datdba::text AS owner,
        c.system_identifier::text AS cluster FROM pg_database d CROSS JOIN pg_control_system() c
      WHERE d.datname=${targetName}`
    console.log(JSON.stringify({ event: 'owned_cli_database_created', ...created }))
    cleanup.push(() => dropWhenIdle(targetOwned, targetName))
    const url = new URL(db.url)
    url.pathname = '/' + targetName
    const target = await connect(url)
    cleanup.push(() => target.onModuleDestroy())
    const recoveryEnv = {
      PRIVATE_BACKUP_DATABASE_URL_FILE: env.DATABASE_URL_FILE,
      PRIVATE_BACKUP_DIRECTORY: backupRoot,
      PRIVATE_BACKUP_KEY_FILE: await put('backup-key', backupKey.toString('hex')),
      PRIVATE_RESTORE_DATABASE_URL_FILE: await put('restore-url', url.toString()),
      PRIVATE_RESTORE_FILE_CONFIG_FILE: await put('restore-files.json', { ...fileInput, bucket: restoreBucket }),
      WEB3_SECURITY_LEDGER_OWNER_URL_FILE: env.WEB3_SECURITY_LEDGER_URL_FILE,
      ...override
    }
    return { target, url, recoveryEnv }
  }
  const restore = async (id, override = {}) => {
    const { target, url, recoveryEnv } = await createRestoreTarget(override)
    const proc = start('restore-web3-state.mjs', ['--confirm-isolated-restore', id], recoveryEnv)
    const timer = setTimeout(() => proc.child.kill('SIGTERM'), 45000)
    try { return { ...(await proc.done), target, url, recoveryEnv } } finally { clearTimeout(timer) }
  }
  // Custodian-owned real Ed25519 signatures and native runtime trust checks.
  const checkpoints = async ({ publication = false, paired = false } = {}) => {
    if (publication && !(await p.ledger.records()).length)
      await p.ledger.append('review', randomUUID(), { fixture: 'CLI publication enrollment seed' })
    const trust = await mkdtemp(join(tmpdir(), 'pr5-cli-trust-'))
    await chmod(trust, 0o755)
    cleanup.push(async () => {
      execFileSync('sudo', ['-n', 'chown', '-R', `${process.getuid()}:${process.getgid()}`, trust])
      await rm(trust, { recursive: true, force: true })
    })
    const pair = generateKeyPairSync('ed25519')
    const pin = join(trust, 'pin.pem')
    await writeFile(pin, pair.publicKey.export({ format: 'pem', type: 'spki' }), { mode: 0o644 })
    const signer = await put('signer.pem', pair.privateKey.export({ format: 'pem', type: 'pkcs8' }))
    const environmentId = 'pr5-cli-' + randomUUID()
    const walletPin = await publishWitnessCheckpoint({ witness: wallet.witness, environmentId, publicDirectory: trust, publicKeyFile: pin, privateKeyFile: signer, label: 'wallet' })
    const privatePin = await publishWitnessCheckpoint({ witness: p.ledger.witness, environmentId, publicDirectory: trust, publicKeyFile: pin, privateKeyFile: signer, label: 'private' })
    env.WEB3_SECURITY_CHECKPOINT_CONFIG_FILE = walletPin.options.configurationFile
    lifecycleInput.checkpointConfigFile = privatePin.options.configurationFile
    if (paired) {
      const configuration = JSON.parse(await readFile(walletPin.options.configurationFile, 'utf8'))
      await writeFile(walletPin.options.configurationFile, JSON.stringify({
        ...configuration, pairedPrivateConfigurationFile: privatePin.options.configurationFile
      }), { mode: 0o644 })
      walletPin.options.pairedPrivateConfigurationFile = privatePin.options.configurationFile
    }
    if (publication) {
      for (const [client, ledgerId, namespace, sourceDirectory, checkpoint, candidate] of [
        [wallet.client, wallet.id, 'wallet', walletRoot, walletPin.options, 'wallet-published'],
        [p.db.client, p.id, 'private-files', p.root, privatePin.options, 'private-published']
      ]) {
        const targetDirectory = join(root, candidate)
        await enrollPublication({ client, ledgerId, namespace, sourceDirectory, targetDirectory, checkpoint, environmentId })
        if (namespace === 'wallet') env.WEB3_SECURITY_WITNESS_DIR = targetDirectory
        else lifecycleInput.witnessDirectory = targetDirectory
      }
      const runtime = { environmentId, configurationVersion: 'cli-C5', wakeSocket: join(root, 'wake.sock'), openingFile: join(trust, 'opening.json'), publicKeyFile: pin, recoveryRunId: randomUUID(), walletLedgerId: wallet.id, privateLedgerId: p.id }
      const payload = { version: 1, kind: 'publication-opening', ...runtime, checkpointHash: 'a'.repeat(64), offchainHistory: 'verified' }
      delete payload.wakeSocket; delete payload.openingFile; delete payload.publicKeyFile
      await writeFile(runtime.openingFile, JSON.stringify({ payload, signature: sign(null, Buffer.from('bazaar-publication-opening-v1\n' + stable(payload)), pair.privateKey).toString('base64') }), { mode: 0o644 })
      env.WEB3_PUBLICATION_RUNTIME_CONFIG_FILE = join(trust, 'publication.json')
      await writeFile(env.WEB3_PUBLICATION_RUNTIME_CONFIG_FILE, JSON.stringify(runtime), { mode: 0o644 })
    }
    await put('lifecycle.json', lifecycleInput)
    execFileSync('sudo', ['-n', 'chown', '-R', '0:0', trust])
    return {
      trust, walletPin, privatePin,
      // Synthetic custodian material stays in this test fixture; the CLI is
      // never given a grant-signing callback or a key chosen by the grant.
      privateKeyFile: signer,
      signDocument: (payload, context) => ({
        payload,
        signature: sign(null, Buffer.from(context + stable(payload)), pair.privateKey).toString('base64')
      })
    }
  }
  return { registerCleanup: (close) => cleanup.push(close), root, db, wallet, seed, p, admin, env, key, origin, bytes, objectReads: () => objectReads, sourceStore, put, start, gateway, backup, restore, createRestoreTarget, checkpoints, lifecycleInput, fileInput, LedgerWitness, readFile }
}
