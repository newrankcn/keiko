import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { compareKeikoVersions, isKeikoDistributionManifest, KEIKO_UPDATE_STAGES } from '@keiko/protocol/gateway'
import type { KeikoUpdateOperation, KeikoUpdateProcess, KeikoUpdateStage } from '@keiko/protocol/gateway'
import { updateError } from './update-error.js'

/** 仅使用普通文件和真实父目录；状态、来源和临时执行器都不得经符号链接逃逸。 */
export function assertUpdatePath(file: string, directory = false): void {
  for (let current = path.resolve(file); ; current = path.dirname(current)) {
    try {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink() || (current === path.resolve(file) && !directory ? !stat.isFile() : !stat.isDirectory())) {
        throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新路径必须位于真实目录，且只能使用普通文件。')
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (path.dirname(current) === current) return
  }
}

/** 更新元数据私有原子写入；不保存认证正文，失败不覆盖原文件。 */
export function writeUpdateJson(file: string, value: unknown): void {
  assertUpdatePath(file)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = file + '.tmp.' + crypto.randomUUID()
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally { fs.rmSync(temporary, { force: true }) }
}

/** 缺失表示尚未登记；损坏、权限错误和非普通文件均失败关闭。 */
export function readUpdateJson(file: string): unknown {
  assertUpdatePath(file)
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '无法读取更新记录：' + path.basename(file))
  }
}

/** 读取单条操作；未知格式不得作为“没有更新”处理。 */
export function readUpdateOperation(dataRoot: string): KeikoUpdateOperation | null {
  const value = readUpdateJson(path.join(dataRoot, 'runtime/update.json')) as KeikoUpdateOperation | undefined
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || value.version !== 1 || !/^[a-f0-9-]{36}$/.test(value.id) ||
      typeof value.idempotencyKey !== 'string' || typeof value.channel !== 'string' || typeof value.registry !== 'string' ||
      typeof value.previousGatewayVersion !== 'string' || !Number.isFinite(Date.parse(value.startedAt)) ||
      !['running', 'succeeded', 'failed', 'interrupted'].includes(value.state) ||
      !Array.isArray(value.processes) || value.processes.some((item) => !item || !Number.isSafeInteger(item.pid) || item.pid <= 0 || !/^[a-f0-9]{64}$/.test(item.fingerprint)) ||
      !Array.isArray(value.pendingSpawns) || value.pendingSpawns.some((item) => typeof item !== 'string') ||
      (!Array.isArray(value.progress) || value.progress.length > KEIKO_UPDATE_STAGES.length ||
        value.progress.some((item, index, progress) => !item || !KEIKO_UPDATE_STAGES.includes(item.stage) ||
          !Number.isFinite(Date.parse(item.startedAt)) || (index > 0 &&
            KEIKO_UPDATE_STAGES.indexOf(item.stage) <= KEIKO_UPDATE_STAGES.indexOf(progress[index - 1]!.stage))))) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作记录格式无效。')
  }
  try {
    if (typeof value.targetVersion !== 'string') throw new Error()
    compareKeikoVersions(value.targetVersion, value.targetVersion)
  } catch { throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新记录的目标版本无效。') }
  if (value.candidate && (!isKeikoDistributionManifest(value.candidate.manifest) ||
      value.candidate.source !== value.registry || value.candidate.channel !== value.channel ||
      (value.candidate.manifest.kind === 'service' ? value.candidate.manifest.serviceVersion : value.candidate.manifest.appVersion) !== value.targetVersion ||
      !/^[a-f0-9]{64}$/.test(value.candidate.manifestSha256))) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新记录的完整候选身份无效。')
  }
  return value
}

/** 短时跨进程读改写；锁异常残留时失败关闭，禁止覆盖其他执行进程新登记的身份。 */
export function changeUpdateOperation(dataRoot: string, change: (current: KeikoUpdateOperation | null) => KeikoUpdateOperation): KeikoUpdateOperation {
  const file = path.join(dataRoot, 'runtime/update.json')
  assertUpdatePath(file)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const lock = file + '.lock'
  const deadline = Date.now() + 2000
  for (;;) {
    try { fs.mkdirSync(lock, { mode: 0o700 }); break }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) {
        throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新记录正在写入或存在残留锁。')
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  try {
    const next = change(readUpdateOperation(dataRoot))
    writeUpdateJson(file, next)
    return next
  } finally { fs.rmdirSync(lock) }
}

/** 页面更新子进程共用阶段记录；终态和阶段不回退，辅助进度写入失败不打断安装或服务恢复。 */
export function reportUpdateStage(stage: KeikoUpdateStage): void {
  const dataRoot = process.env.KEIKO_WEB_UPDATE_ROOT
  const operationId = process.env.KEIKO_WEB_UPDATE_ID
  if (!dataRoot || !operationId) return
  try {
    changeUpdateOperation(dataRoot, (current) => {
      if (!current || current.id !== operationId) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
      const progress = current.progress
      const latest = progress.at(-1)
      if (current.state !== 'running' || (latest && KEIKO_UPDATE_STAGES.indexOf(stage) <= KEIKO_UPDATE_STAGES.indexOf(latest.stage))) return current
      return { ...current, progress: [...progress, { stage, startedAt: new Date().toISOString() }] }
    })
  } catch { console.error('Keiko: unable to record update progress') }
}

/** 核对 PID 与稳定启动事实；仅明确不存在或僵尸进程返回 null，查询失败保持未知。 */
export function updateProcessIdentity(pid: number): KeikoUpdateProcess | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw updateError('KEIKO_UPDATE_STATE_INVALID', '无效的更新进程 PID。')
  let output: string
  try {
    if (process.platform === 'win32') {
      output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; $p=Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "'; " +
        "if($p){ if(!$p.ExecutablePath -or !$p.CommandLine -or !$p.CreationDate){throw 'Process identity unavailable'}; " +
        "$p.CreationDate.ToUniversalTime().ToString('o'); $p.ExecutablePath; $p.CommandLine }",
      ], { encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    } else if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (fields[0] === 'Z') return null
      // boot_id + starttime 绑定当前开机内的进程。sudo 的 exe 链接常因跨权限不可读，不能依赖它登记子命令。
      // exec/改名不改变该进程的生命周期身份；实际程序归属由调用方另行核对。
      if (!/^\d+$/.test(fields[19] ?? '')) throw new Error('Invalid process start time')
      let bootId: string
      try {
        bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
        if (!/^[a-f0-9-]{36}$/.test(bootId)) throw new Error('Invalid boot identity')
      } catch { throw updateError('KEIKO_UPDATE_STATE_INVALID', '无法核对 Linux 本次开机身份。') }
      output = bootId + '\n' + fields[19]
    } else {
      output = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'stat=', '-o', 'lstart=', '-o', 'ucomm='], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      if (/^Z/.test(output)) return null
      // stat 只判断僵尸，R/S/+/s 等瞬时标记不能进入稳定进程身份。
      output = output.replace(/^\S+\s+/, '')
    }
  } catch (error) {
    if (process.platform === 'linux' && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    if (process.platform !== 'win32' && (error as { status?: number }).status === 1) return null
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '无法核对更新进程身份。')
  }
  return output ? { pid, fingerprint: crypto.createHash('sha256').update(output).digest('hex'),
    ...(process.platform !== 'win32' ? { fingerprintVersion: 2 as const } : {}) } : null
}

/** 存活身份未知时抛出异常，PID 复用不保护旧更新记录。 */
export function isUpdateProcessAlive(identity: KeikoUpdateProcess): boolean {
  const current = updateProcessIdentity(identity.pid)
  if (!current) return false
  if (process.platform !== 'win32' && identity.fingerprintVersion !== 2) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '旧进程指纹无法稳定核验；当前 PID 仍存活，保留原锁等待确认退出。')
  }
  return current.fingerprint === identity.fingerprint
}

/** 子进程启动前写入未知标记；登记失败时调用方必须终止子进程，避免遗留未追踪的更新。 */
export function beginTrackedUpdateSpawn(): ((pid?: number) => void) | undefined {
  const dataRoot = process.env.KEIKO_WEB_UPDATE_ROOT
  const operationId = process.env.KEIKO_WEB_UPDATE_ID
  if (!dataRoot || !operationId) return undefined
  const token = crypto.randomUUID()
  changeUpdateOperation(dataRoot, (current) => {
    if (!current || current.id !== operationId) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
    return { ...current, pendingSpawns: [...current.pendingSpawns, token] }
  })
  return (pid) => {
    const identity = pid ? updateProcessIdentity(pid) : null
    changeUpdateOperation(dataRoot, (current) => {
      if (!current || current.id !== operationId) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
      return { ...current, processes: identity ? [...current.processes.filter((item) => item.pid !== pid), identity] : current.processes,
        pendingSpawns: current.pendingSpawns.filter((item) => item !== token) }
    })
  }
}

