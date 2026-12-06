import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import type { FileCheckReport, PrivateFileChecker, SignatureFreshness } from './upload.service.js'

const MAX_OUTPUT_BYTES = 65_536
export const MAX_SIGNATURE_AGE_SECONDS = 7 * 86_400
export const SIGNATURE_FRESHNESS_CACHE_MS = 30_000

export function parseClamAvSignatureDate(versionOutput: string): Date | null {
  const text = versionOutput.trim()
  const parts = text.split('/')
  if (parts.length < 3) return null
  const rawDate = parts[parts.length - 1].trim()
  const match = rawDate.match(
    /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/
  )
  if (!match) return null
  const months: Record<string, number> = {
    Jan: 0,
    Feb: 1,
    Mar: 2,
    Apr: 3,
    May: 4,
    Jun: 5,
    Jul: 6,
    Aug: 7,
    Sep: 8,
    Oct: 9,
    Nov: 10,
    Dec: 11
  }
  const month = months[match[1]]
  if (month === undefined) return null
  const day = Number(match[2]),
    hour = Number(match[3]),
    minute = Number(match[4]),
    second = Number(match[5]),
    year = Number(match[6])
  const parsed = new Date(Date.UTC(year, month, day, hour, minute, second))
  if (Number.isNaN(parsed.getTime())) return null
  return parsed
}

export interface CheckerRuntime {
  image: string
  memoryBytes: number
  cpus: number
  pids: number
  tmpBytes: number
  wallSeconds: number
  sudo?: boolean
}
export class DockerFileChecker implements PrivateFileChecker {
  private readonly creating = new Map<string, { closed: Promise<void>; stop: () => void }>()
  private freshnessCache: {
    checkedAtMs: number
    maxAgeSeconds: number
    result: SignatureFreshness
  } | null = null

  constructor(private readonly config: CheckerRuntime) {
    if (
      !/^[a-z0-9][a-z0-9./:_@-]{0,240}$/.test(config.image) ||
      !Number.isSafeInteger(config.memoryBytes) ||
      config.memoryBytes < 128_000_000 ||
      config.memoryBytes > 4_000_000_000 ||
      !Number.isFinite(config.cpus) ||
      config.cpus <= 0 ||
      config.cpus > 1 ||
      !Number.isInteger(config.pids) ||
      config.pids < 8 ||
      config.pids > 32 ||
      !Number.isSafeInteger(config.tmpBytes) ||
      config.tmpBytes < 1_000_000 ||
      config.tmpBytes > 2_200_000_000 ||
      !Number.isInteger(config.wallSeconds) ||
      config.wallSeconds < 1 ||
      config.wallSeconds > 120
    )
      throw new Error('Explicit valid checker resource budget is required')
  }
  private name(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid check task identity')
    return 'bazaar-private-check-' + id
  }
  private command(args: string[], seconds = 10) {
    const run = ['--signal=KILL', '--kill-after=2', String(seconds) + 's', 'docker', ...args]
    return {
      program: this.config.sudo ? 'sudo' : 'timeout',
      args: this.config.sudo ? ['-n', 'timeout', ...run] : run
    }
  }
  private async docker(args: string[], seconds = 10, stdout?: (chunk: Buffer) => void) {
    const c = this.command(args, seconds)
    return await new Promise<{ code: number; output: string }>((resolve) => {
      const child = spawn(c.program, c.args, {
        env: { PATH: process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let output = Buffer.alloc(0),
        overflow = false,
        failed = false
      // GNU timeout runs under sudo too. An unprivileged child.kill cannot
      // reliably stop that process; drain pipes without retaining unbounded data.
      const retain = (b: Buffer) => {
        const remaining = MAX_OUTPUT_BYTES - output.length
        if (b.length > remaining) overflow = true
        if (remaining > 0) output = Buffer.concat([output, b.subarray(0, remaining)])
      }
      child.stdout.on('data', stdout ?? retain)
      // Scanner stderr may contain attacker-controlled content; drain it only.
      child.stderr.on('data', stdout ? () => {} : retain)
      child.on('error', () => {
        failed = true
      })
      child.on('close', (code) => {
        resolve({
          code: failed || overflow ? -1 : (code ?? -1),
          output: overflow ? '' : output.toString()
        })
      })
    })
  }
  async checkSignatureFreshness(
    maxAgeSeconds = MAX_SIGNATURE_AGE_SECONDS,
    now: () => Date = () => new Date()
  ): Promise<SignatureFreshness> {
    const nowMs = now().getTime()
    const cached = this.freshnessCache
    if (
      cached &&
      cached.maxAgeSeconds === maxAgeSeconds &&
      nowMs >= cached.checkedAtMs &&
      nowMs - cached.checkedAtMs < SIGNATURE_FRESHNESS_CACHE_MS
    ) {
      if (cached.result.fresh && cached.result.signatureDate) {
        const ageSeconds = (nowMs - Date.parse(cached.result.signatureDate)) / 1000
        if (ageSeconds < -86_400 || ageSeconds > maxAgeSeconds) {
          const stale: SignatureFreshness = {
            fresh: false,
            reason: 'MALWARE_DATABASE_STALE',
            signatureDate: cached.result.signatureDate
          }
          this.freshnessCache = { checkedAtMs: nowMs, maxAgeSeconds, result: stale }
          return stale
        }
      }
      return cached.result
    }
    const result = await this.docker(
      [
        'run',
        '--rm',
        '--pull=never',
        '--network',
        'none',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--pids-limit',
        '8',
        '--memory',
        '268435456',
        '--memory-swap',
        '268435456',
        '--cpus',
        '1',
        '--user',
        '65532:65532',
        '--entrypoint',
        'clamscan',
        this.config.image,
        '--version'
      ],
      15
    )
    let freshness: SignatureFreshness
    if (result.code !== 0) freshness = { fresh: false, reason: 'MALWARE_ENGINE_UNAVAILABLE' }
    else {
      const signatureDate = parseClamAvSignatureDate(result.output)
      if (!signatureDate) freshness = { fresh: false, reason: 'MALWARE_DATABASE_UNAVAILABLE' }
      else {
        const ageSeconds = (nowMs - signatureDate.getTime()) / 1000
        freshness =
          ageSeconds < -86_400 || ageSeconds > maxAgeSeconds
            ? {
                fresh: false,
                reason: 'MALWARE_DATABASE_STALE',
                signatureDate: signatureDate.toISOString()
              }
            : { fresh: true, reason: 'FRESH', signatureDate: signatureDate.toISOString() }
      }
    }
    this.freshnessCache = { checkedAtMs: nowMs, maxAgeSeconds, result: freshness }
    return freshness
  }
  async terminate(id: string) {
    // NoSuch while creation/start is in flight is not termination evidence.
    const active = this.creating.get(id)
    active?.stop()
    await active?.closed
    return this.remove(id)
  }
  private async remove(id: string) {
    const name = this.name(id),
      removed = await this.docker(['rm', '--force', name])
    if (removed.code !== 0 && !/No such container/i.test(removed.output)) return false
    const inspect = await this.docker(['inspect', name])
    return inspect.code !== 0 && /No such (object|container)/i.test(inspect.output)
  }
  async check(
    path: string,
    contentType: string,
    id: string = randomUUID(),
    options?: { wallMs: number; signal: AbortSignal }
  ): Promise<FileCheckReport> {
    const file = await realpath(path),
      info = await stat(file)
    if (
      !info.isFile() ||
      info.size > 500_000_000 ||
      file.includes(',') ||
      !['application/zip', 'application/pdf', 'image/png', 'image/jpeg'].includes(contentType)
    )
      throw new Error('Invalid private checker input')
    if (options?.signal.aborted)
      return { status: 'timeout', reason: 'CHECK_TIMEOUT', processStopped: true }
    const name = this.name(id),
      c = this.config,
      wallMs = Math.max(1, Math.min(c.wallSeconds * 1000, options?.wallMs ?? c.wallSeconds * 1000))
    const createArgs = [
      'create',
      '--pull=never',
      '--name',
      name,
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      String(c.pids),
      '--memory',
      String(c.memoryBytes),
      '--memory-swap',
      String(c.memoryBytes),
      '--cpus',
      String(c.cpus),
      '--user',
      '65532:65532',
      '--tmpfs',
      `/tmp:rw,noexec,nosuid,size=${c.tmpBytes}`,
      '--mount',
      `type=bind,source=${file},target=/input/object,readonly`,
      c.image,
      '/input/object',
      contentType
    ]
    if (this.creating.has(id)) throw new Error('Private checker task already running')
    let output = Buffer.alloc(0),
      expired = false,
      overflow = false
    let timeoutStop: Promise<boolean> | null = null
    let timeoutInspection: { code: number; output: string } | null = null
    let creationClosed!: () => void
    const closed = new Promise<void>((resolve) => {
      creationClosed = resolve
    })
    const stop = () => {
      if (timeoutStop) return
      timeoutStop = (async () => {
        timeoutInspection = await this.docker(['inspect', name])
        return this.remove(id)
      })()
    }
    const expire = () => {
      expired = true
      stop()
    }
    this.creating.set(id, { closed, stop: expire })
    const timeout = setTimeout(expire, wallMs)
    options?.signal.addEventListener('abort', expire, { once: true })
    if (options?.signal.aborted) expire()
    const deadline = Date.now() + wallMs
    let exit = -1
    try {
      // Separate creation from starting: even if a timed-out CLI leaves a late
      // daemon create request, that request cannot start a scanner in the future.
      const created = await this.docker(createArgs, Math.ceil(wallMs / 1000) + 15)
      if (Date.now() >= deadline) expire()
      if (created.code === 0 && !expired) {
        const started = await this.docker(
          ['start', '--attach', name],
          Math.max(1, Math.ceil((deadline - Date.now()) / 1000)) + 15,
          (b) => {
            const remaining = MAX_OUTPUT_BYTES - output.length
            if (b.length > remaining) {
              overflow = true
              stop()
            }
            if (remaining > 0) output = Buffer.concat([output, b.subarray(0, remaining)])
          }
        )
        exit = started.code
      }
    } finally {
      creationClosed()
      this.creating.delete(id)
      clearTimeout(timeout)
      options?.signal.removeEventListener('abort', expire)
    }
    if (timeoutStop) await timeoutStop
    const state = timeoutInspection ?? (await this.docker(['inspect', name]))
    let resource: Record<string, string | number | boolean> = {}
    try {
      const row = JSON.parse(state.output)[0] as {
        HostConfig: {
          Memory: number
          MemorySwap: number
          NanoCpus: number
          PidsLimit: number
          NetworkMode: string
          ReadonlyRootfs: boolean
          Privileged: boolean
          Tmpfs: Record<string, string>
        }
        State: { Running: boolean; OOMKilled: boolean }
      }
      resource = {
        memoryBytes: row.HostConfig.Memory,
        swapBytes: row.HostConfig.MemorySwap,
        nanoCpus: row.HostConfig.NanoCpus,
        pids: row.HostConfig.PidsLimit,
        network: row.HostConfig.NetworkMode,
        readOnly: row.HostConfig.ReadonlyRootfs,
        privileged: row.HostConfig.Privileged,
        tmpBytes: Number(
          row.HostConfig.Tmpfs?.['/tmp']?.match(/(?:^|,)size=(\d+)(?:,|$)/)?.[1] ?? 0
        ),
        oomKilled: row.State.OOMKilled
      }
    } catch {
      /* An unavailable runtime cannot produce a clean result. */
    }
    // Always confirm again after create/start have closed. Early removal
    // cannot establish termination for a later start request.
    const stopped = await this.terminate(id)
    if (!stopped) throw new Error('Private checker termination not confirmed')
    const limitsValid =
      resource.memoryBytes === c.memoryBytes &&
      resource.swapBytes === c.memoryBytes &&
      resource.nanoCpus === Math.round(c.cpus * 1e9) &&
      resource.pids === c.pids &&
      resource.network === 'none' &&
      resource.readOnly === true &&
      resource.privileged === false &&
      resource.tmpBytes === c.tmpBytes
    if (expired)
      return { status: 'timeout', reason: 'CHECK_TIMEOUT', processStopped: true, resource }
    if (exit !== 0 || overflow || !limitsValid || resource.oomKilled)
      return { status: 'rejected', reason: 'CHECKER_FAILED', processStopped: true, resource }
    let report: FileCheckReport
    try {
      report = JSON.parse(output.toString()) as FileCheckReport
    } catch {
      return { status: 'rejected', reason: 'CHECK_INCOMPLETE', processStopped: true, resource }
    }
    if (!['clean', 'rejected'].includes(report.status) || !/^[A-Z0-9_]{1,80}$/.test(report.reason))
      return { status: 'rejected', reason: 'CHECK_INCOMPLETE', processStopped: true, resource }
    return { ...report, processStopped: true, resource }
  }
}
