import assert from 'node:assert/strict'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, copyFile, chmod } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { connect } from './database.mjs'
import { readConfig } from '../../dist/config.js'
import { requireLedgerWitness } from '../../dist/auth/ledger-witness.js'
import { PostgresWalletSecurityLedger } from '../../dist/auth/postgres-wallet-security-ledger.js'
import { privateCliFixture } from './private-cli.mjs'

export async function authorizedCliFixture(t, { seed, publication = false, sourceReady, garage } = {}) {
  const f = await privateCliFixture(t, { seed, garage })
  await sourceReady?.(f)
  const backup = await f.backup.create()
  const pins = await f.checkpoints({ paired: true, publication })
  const ownerRoot = join(f.root, 'custodian')
  const custody = join(ownerRoot, 'custody'),
    journal = join(ownerRoot, 'consumption'),
    used = join(f.root, 'used')
  for (const path of [ownerRoot, custody, journal, used]) await mkdir(path, { mode: 0o700 })
  const aes = join(ownerRoot, 'custody-aes'),
    ownerPin = join(ownerRoot, 'pin.pem')
  await writeFile(aes, randomBytes(32), { mode: 0o600 })
  await copyFile(pins.walletPin.options.publicKeyFile, ownerPin)
  await chmod(ownerPin, 0o600)
  const signer = join(ownerRoot, 'signer.pem')
  await copyFile(pins.privateKeyFile, signer)
  await chmod(signer, 0o600)
  const runId = randomUUID()
  const checkpointHash = createHash('sha256')
    .update(await readFile(pins.walletPin.options.checkpointFile))
    .digest('hex')
  const ownerConfig = {
    environmentId: pins.walletPin.options.environmentId,
    configurationVersion: 'cli-epoch-v1',
    custodyDirectory: custody,
    publicKeyFile: ownerPin,
    privateKeyFile: signer,
    encryptionKeyFile: aes,
    ledgerSources: [
      { namespace: 'wallet', ledgerId: f.wallet.id, urlFile: f.env.WEB3_SECURITY_LEDGER_URL_FILE },
      { namespace: 'private-files', ledgerId: f.p.id, urlFile: f.lifecycleInput.urlFile }
    ],
    authorizationJournal: {
      directory: journal,
      usedDirectory: used,
      recoveryId: runId,
      checkpointHash
    }
  }
  const ownerFile = join(ownerRoot, 'owner.json')
  await writeFile(ownerFile, JSON.stringify(ownerConfig), { mode: 0o600 })
  // Only ephemeral fixture files change ownership; repository and sudoers never do.
  execFileSync('sudo', ['-n', 'chown', '-R', '0:0', ownerRoot])
  // The original bootstrap signing file is also inaccessible to runtime UID.
  execFileSync('sudo', ['-n', 'chown', '0:0', pins.privateKeyFile])
  f.registerCleanup(() =>
    execFileSync('sudo', [
      '-n',
      'chown',
      '-R',
      `${process.getuid()}:${process.getgid()}`,
      ownerRoot
    ])
  )
  const restored = await f.createRestoreTarget()
  const runtimeFile = await f.put('epoch-runtime.json', {
    version: 1,
    environmentId: ownerConfig.environmentId,
    configurationVersion: ownerConfig.configurationVersion,
    recoveryId: runId,
    checkpointHash,
    usedDirectory: used
  })
  const boundaryFile = await f.put(
    'key-boundary.mjs',
    `
    import {readFile} from 'node:fs/promises'
    for(const file of ${JSON.stringify([signer, pins.privateKeyFile, ownerFile])}) {
      try { await readFile(file); throw Error('CLI_PRIVATE_KEY_READABLE') }
      catch(e) { if(e.code!=='EACCES') throw e }
    }
    console.log(JSON.stringify({event:'cli_key_boundary',uid:process.getuid(),denied:'EACCES',files:3}))
  `
  )
  const epochEnv = {
    ...restored.recoveryEnv,
    NODE_OPTIONS: ['--import=' + boundaryFile, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
    WEB3_EPOCH_RESTORE_CONFIG_FILE: runtimeFile,
    // Poisoned old configuration proves recovery never reads it.
    WEB3_PUBLICATION_CUSTODY_CONFIG_FILE: ownerFile
  }
  const planFile = join(f.root, 'epoch-plan.json'),
    unsignedFile = join(f.root, 'epoch-unsigned.json')
  const grantFile = join(f.root, 'epoch-grant.json')
  const custodian = (operation) =>
    spawn(
      'sudo',
      [
        '-n',
        process.execPath,
        resolve('scripts/authorized-restore-custodian.mjs'),
        operation,
        ownerFile,
        pins.walletPin.options.publicKeyFile,
        String(process.getuid())
      ],
      {
        env: { PATH: process.env.PATH },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )
  let requests = 0
  const command = async (args, override = {}, { dropResponse = false } = {}) => {
    let bridge, bridgeDone
    const needsBridge = args[0] === '--complete-authorized-restore'
    const proc = f.start(
      'restore-web3-state.mjs',
      args,
      { ...epochEnv, ...override },
      needsBridge
        ? (child) => {
            bridge = custodian('--consume-proof')
            bridgeDone = new Promise((resolve, reject) => {
              bridge.on('error', reject)
              bridge.on('close', resolve)
            })
            let bridgeStatus = ''
            bridge.stderr.on('data', (b) => {
              bridgeStatus += b
            })
            bridgeDone.then((code) =>
              console.log(
                JSON.stringify({
                  event: 'custodian_exit',
                  uid: 0,
                  code,
                  status: /^AUTHORIZED_RESTORE_CUSTODIAN_HOLD\n$/.test(bridgeStatus)
                    ? 'hold'
                    : code === 0
                      ? 'ok'
                      : 'failed'
                })
              )
            )
            // Preserve the response half after runtime finishes its request stream.
            child.stdio[3].allowHalfOpen = true
            bridge.stdin.on('error', () => {})
            child.stdio[3].on('error', () => {})
            child.stdio[3].on('data', () => {
              requests++
            })
            child.stdio[3].pipe(bridge.stdin)
            if (dropResponse) {
              bridge.stdout.on('data', () => {})
              bridge.stdout.on('end', () => child.stdio[3].end())
            } else bridge.stdout.pipe(child.stdio[3])
          }
        : undefined
    )
    const timer = setTimeout(() => proc.child.kill('SIGTERM'), 45000)
    try {
      return await proc.done
    } finally {
      clearTimeout(timer)
      if (bridge) {
        bridge.stdin.end()
        await bridgeDone
      }
    }
  }
  const ownerNames = (path) =>
    JSON.parse(
      execFileSync(
        'sudo',
        [
          '-n',
          process.execPath,
          '-e',
          'process.stdout.write(JSON.stringify(require("fs").readdirSync(process.argv[1])))',
          path
        ],
        { encoding: 'utf8' }
      )
    )
  return {
    ...f,
    restored,
    backup,
    backupService: f.backup,
    pins,
    runId,
    journal,
    used,
    custody,
    epochEnv,
    planFile,
    unsignedFile,
    grantFile,
    command,
    signer,
    ownerFile,
    runtimeFile,
    journalNames: () => ownerNames(journal),
    custodyNames: () => ownerNames(custody),
    requests: () => requests,
    guardedWallet: async () => {
      const db = await connect(f.wallet.url)
      f.registerCleanup(() => db.onModuleDestroy())
      const config = readConfig({ ...f.env, ...epochEnv }).web3
      const witness = requireLedgerWitness(db.client, config)
      await witness.verify()
      return {
        client: db.client,
        config,
        witness,
        ledger: new PostgresWalletSecurityLedger(db.client, f.wallet.id)
      }
    },
    prepare: () => command(['--prepare-authorized-restore', backup.id, planFile, unsignedFile]),
    complete: (override = {}, transport) =>
      command(['--complete-authorized-restore', runId, planFile, grantFile], override, transport),
    readPlan: async () => JSON.parse(await readFile(planFile, 'utf8')),
    readUnsigned: async () => JSON.parse(await readFile(unsignedFile, 'utf8')),
    signGrant: async (transform = (payload) => payload, context) => {
      const payload = transform(JSON.parse(await readFile(unsignedFile, 'utf8')))
      if (context) {
        // Only negative tests may deliberately sign a different purpose context.
        const document = pins.signDocument(payload, context)
        await writeFile(grantFile, JSON.stringify(document), { mode: 0o600 })
        return document
      }
      const child = custodian('--sign')
      let output = '',
        errors = ''
      child.stdout.on('data', (b) => {
        output += b
      })
      child.stderr.on('data', (b) => {
        errors += b
      })
      const done = new Promise((resolve, reject) => {
        child.on('error', reject)
        child.on('close', resolve)
      })
      child.stdin.end(JSON.stringify(payload))
      assert.equal(await done, 0, errors)
      const document = JSON.parse(output)
      await writeFile(grantFile, JSON.stringify(document), { mode: 0o600 })
      return document
    }
  }
}
