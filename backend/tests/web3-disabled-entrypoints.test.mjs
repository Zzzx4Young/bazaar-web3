import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const UNREACHABLE_DB_URL = 'postgresql://disabled_probe:TOP_SECRET_DB_PASS@127.0.0.1:1/db'
const LEAK_SENTINELS = ['TOP_SECRET_DB_PASS', 'TOP_SECRET_DISABLED_PROBE_VALUE', 'ECONNREFUSED', 'ETIMEDOUT']

function scriptPath(name) {
  return new URL(`../scripts/${name}`, import.meta.url).pathname
}

async function runEntrypoint(script, args, env) {
  const child = spawn(process.execPath, [scriptPath(script), ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const timer = setTimeout(() => {
    child.kill('SIGKILL')
  }, 10_000)
  try {
    const [code, signal] = await once(child, 'exit')
    return { code, signal, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}

async function createLeftoverEnv(t, web3Enabled) {
  const root = await mkdtemp(join(tmpdir(), 'web3-disabled-entrypoints-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const backupDir = join(root, 'backups')
  await mkdir(backupDir, { mode: 0o700 })

  const dbUrlFile = join(root, 'db-url.txt')
  const restoreDbUrlFile = join(root, 'restore-db-url.txt')
  const ownerLedgerUrlFile = join(root, 'owner-ledger-url.txt')
  const backupKeyFile = join(root, 'backup-key.txt')
  const privateFileConfig = join(root, 'private-file.json')
  const privateLifecycleConfig = join(root, 'private-lifecycle.json')
  const chainDeploymentFile = join(root, 'chain-deployment.json')
  const custodyConfigFile = join(root, 'custody-publisher.json')

  await writeFile(dbUrlFile, UNREACHABLE_DB_URL + '\n', { mode: 0o600 })
  await writeFile(restoreDbUrlFile, UNREACHABLE_DB_URL + '\n', { mode: 0o600 })
  await writeFile(ownerLedgerUrlFile, UNREACHABLE_DB_URL + '\n', { mode: 0o600 })
  await writeFile(backupKeyFile, 'a'.repeat(64) + '\n', { mode: 0o600 })
  await writeFile(
    privateFileConfig,
    JSON.stringify({ secret: 'TOP_SECRET_DISABLED_PROBE_VALUE' }),
    { mode: 0o600 }
  )
  await writeFile(
    privateLifecycleConfig,
    JSON.stringify({ secret: 'TOP_SECRET_DISABLED_PROBE_VALUE' }),
    { mode: 0o600 }
  )
  await writeFile(
    chainDeploymentFile,
    JSON.stringify({ deploymentBlock: '0' }),
    { mode: 0o600 }
  )
  await writeFile(
    custodyConfigFile,
    JSON.stringify({
      environmentId: 'disabled-probe',
      configurationVersion: 'v1',
      custodyDirectory: join(root, 'custody'),
      publicKeyFile: join(root, 'pub.pem'),
      privateKeyFile: join(root, 'priv.pem'),
      encryptionKeyFile: join(root, 'enc.key'),
      ledgerSources: [
        { namespace: 'wallet', ledgerId: randomUUID(), urlFile: ownerLedgerUrlFile }
      ]
    }),
    { mode: 0o600 }
  )

  const env = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL: UNREACHABLE_DB_URL,
    SESSION_SECRET: 'TOP_SECRET_DISABLED_PROBE_VALUE',
    PRIVATE_FILE_CONFIG_FILE: privateFileConfig,
    PRIVATE_LIFECYCLE_CONFIG_FILE: privateLifecycleConfig,
    WEB3_CHAIN_DEPLOYMENT_FILE: chainDeploymentFile,
    PRIVATE_BACKUP_DATABASE_URL_FILE: dbUrlFile,
    PRIVATE_BACKUP_KEY_FILE: backupKeyFile,
    PRIVATE_BACKUP_DIRECTORY: backupDir,
    PRIVATE_RESTORE_DATABASE_URL_FILE: restoreDbUrlFile,
    PRIVATE_RESTORE_FILE_CONFIG_FILE: privateFileConfig,
    WEB3_SECURITY_LEDGER_OWNER_URL_FILE: ownerLedgerUrlFile,
    WEB3_PUBLICATION_CUSTODY_CONFIG_FILE: custodyConfigFile
  }
  if (web3Enabled !== undefined) {
    env.WEB3_ENABLED = web3Enabled
  }
  return env
}

const READ_CONFIG_ENTRYPOINTS = [
  {
    name: 'run-chain-indexer.mjs',
    args: ['--once'],
    expected: /Explicit WEB3_CHAIN_DEPLOYMENT_FILE and Web3 configuration required/
  },
  {
    name: 'run-file-check-worker.mjs',
    args: ['--once'],
    expected: /Explicit private file and checker configuration required/
  },
  {
    name: 'run-private-upload-gateway.mjs',
    args: [],
    expected: /Explicit private upload configuration required/
  },
  {
    name: 'restore-web3-state.mjs',
    args: ['--confirm-isolated-restore', randomUUID()],
    expected: /Explicit Web3\/private-file\/lifecycle and protected backup database credentials required/
  },
  {
    name: 'run-private-retention.mjs',
    args: ['--once'],
    expected: /Explicit Web3\/private-file\/lifecycle and protected backup database credentials required/
  },
  {
    name: 'backup-web3-state.mjs',
    args: ['--create'],
    expected: /Explicit Web3\/private-file\/lifecycle and protected backup database credentials required/
  }
]

for (const flag of ['0', undefined]) {
  const label = flag === undefined ? 'unset' : `WEB3_ENABLED=${flag}`
  for (const entry of READ_CONFIG_ENTRYPOINTS) {
    test(`disabled entrypoint ${entry.name} fails closed before DB connect (${label})`, async (t) => {
      const env = await createLeftoverEnv(t, flag)
      const res = await runEntrypoint(entry.name, entry.args, env)
      assert.equal(res.signal, null, `${entry.name} must exit cleanly without timeout`)
      assert.notEqual(res.code, 0, `${entry.name} must exit non-zero when ${label}`)
      const combined = res.stdout + res.stderr
      assert.match(combined, entry.expected)
      for (const forbidden of LEAK_SENTINELS) {
        assert.equal(
          combined.includes(forbidden),
          false,
          `${entry.name} output must not contain ${forbidden}`
        )
      }
    })
  }
}

for (const flag of ['0', '', 'false']) {
  test(`run-checkpoint-publisher.mjs fails closed when WEB3_ENABLED=${JSON.stringify(flag)}`, async (t) => {
    const env = await createLeftoverEnv(t, flag)
    const res = await runEntrypoint('run-checkpoint-publisher.mjs', ['--once'], env)
    assert.equal(res.signal, null, 'run-checkpoint-publisher.mjs must exit cleanly without timeout')
    assert.equal(res.code, 1)
    assert.equal(res.stdout, '')
    assert.equal(res.stderr, 'PUBLICATION_DAEMON_DISABLED\n')
    for (const forbidden of LEAK_SENTINELS) {
      assert.equal(res.stderr.includes(forbidden), false)
    }
  })
}
