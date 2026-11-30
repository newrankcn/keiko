import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GATEWAY_ERROR_CODES, isKeikoDesktopOwner, normalizeGatewayBasePath } from '@keiko/protocol/gateway'
import type { GatewayRuntimeMetadata } from '@keiko/protocol/gateway'

/** Gateway 运行时元数据文件名。 */
export const GATEWAY_RUNTIME_METADATA_FILE = 'gateway.json'

/**
 * 核对元数据对应的进程是否仍存活；Windows 同时核对启动时间和原生入口，排除强制停止后被复用的 PID。
 * 查询失败或身份不可确认时抛出异常，不将未知状态视为已退出；源码入口仍以进程启动时间核对身份。
 */
export function isGatewayProcessAlive(metadata: GatewayRuntimeMetadata): boolean {
  if (!Number.isSafeInteger(metadata.pid) || metadata.pid <= 0) return false
  try { process.kill(metadata.pid, 0) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code !== 'EPERM') throw error
  }
  if (process.platform !== 'win32') return true

  const script = `$ErrorActionPreference = 'Stop'; ` +
    `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; ` +
    `$gatewayProcess = Get-Process | Where-Object { $_.Id -eq ${metadata.pid} }; ` +
    `if ($gatewayProcess) { @{ executable = $gatewayProcess.Path; ` +
    `startedAt = ([DateTimeOffset]$gatewayProcess.StartTime).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress }`
  let output: string
  try {
    output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    // 查询属性期间进程可能已退出；仅明确不存在时允许继续，否则保留身份查询错误。
    try { process.kill(metadata.pid, 0) }
    catch (probeError) { if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') return false }
    const reason = error instanceof Error ? error.message : String(error)
    throw Object.assign(new Error(`Cannot verify Gateway process ${metadata.pid}: ${reason}`, { cause: error }), {
      code: GATEWAY_ERROR_CODES.GATEWAY_SERVICE_COMMAND_FAILED,
    })
  }
  if (!output) return false
  let current: { executable?: unknown; startedAt?: unknown }
  try { current = JSON.parse(output) }
  catch {
    throw Object.assign(new Error(`Invalid Gateway process query result for PID ${metadata.pid}`), {
      code: GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID,
    })
  }
  const recordedStart = Date.parse(metadata.startedAt)
  if (!current || typeof current.startedAt !== 'number' || !Number.isFinite(current.startedAt) ||
    !Number.isFinite(recordedStart)) {
    throw Object.assign(new Error(`Cannot determine Gateway process start time for PID ${metadata.pid}`), {
      code: GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID,
    })
  }
  // startedAt 在应用初始化时记录；实际进程更晚创建说明该 PID 已属于其他实例。
  if (current.startedAt > recordedStart) return false
  if (path.extname(metadata.executable).toLowerCase() === '.exe') {
    if (typeof current.executable !== 'string' || !path.isAbsolute(current.executable)) {
      throw Object.assign(new Error(`Cannot determine Gateway process executable for PID ${metadata.pid}`), {
        code: GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID,
      })
    }
    if (path.resolve(current.executable).toLowerCase() !== path.resolve(metadata.executable).toLowerCase()) return false
  }
  return true
}

/**
 * 负责写入和清理 Gateway 运行时元数据。
 * 文件只包含可重建的非敏感信息，并通过临时文件替换避免写入半截 JSON。
 */
export class GatewayRuntimeMetadataStore {
  readonly filePath: string

  constructor(runtimePath: string) {
    this.filePath = path.join(runtimePath, GATEWAY_RUNTIME_METADATA_FILE)
  }

  /** 原子写入当前 Gateway 实例的元数据。 */
  write(metadata: GatewayRuntimeMetadata): void {
    const directory = path.dirname(this.filePath)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temporaryPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(metadata, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      if (process.platform !== 'win32') {
        fs.chmodSync(temporaryPath, 0o600)
      }
      // POSIX rename replaces the target atomically. Windows requires removing
      // the old file first because rename does not replace an existing target.
      if (process.platform === 'win32' && fs.existsSync(this.filePath)) {
        fs.rmSync(this.filePath, { force: true })
      }
      fs.renameSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') {
        fs.chmodSync(this.filePath, 0o600)
      }
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }

  /** 读取元数据；损坏或缺失的文件视为不可用，不阻止 Gateway 启动。 */
  read(): GatewayRuntimeMetadata | null {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
      if (!isGatewayRuntimeMetadata(value)) return null
      return value
    } catch {
      return null
    }
  }

  /** 同时核对持久实例 ID、PID 和启动时间后删除记录，避免同一实例的旧启动清理新记录。 */
  removeOwned(instanceId: string, pid: number, startedAt: string): boolean {
    const current = this.read()
    if (!current || current.instanceId !== instanceId || current.pid !== pid || current.startedAt !== startedAt) {
      return false
    }
    fs.rmSync(this.filePath, { force: true })
    return true
  }
}

function isGatewayRuntimeMetadata(value: unknown): value is GatewayRuntimeMetadata {
  if (!value || typeof value !== 'object') return false
  const metadata = value as Record<string, unknown>
  // 运行记录只接受规范化前缀；旧记录缺省仍兼容根路径，损坏记录不能改变管理命令目标。
  if (metadata.basePath !== undefined && normalizeGatewayBasePath(metadata.basePath) !== metadata.basePath) return false
  return (
    (metadata.runtimeMode === undefined || metadata.runtimeMode === 'service' ||
      metadata.runtimeMode === 'desktop' && isKeikoDesktopOwner(metadata.desktopOwner)) &&
    (metadata.runtimeMode === 'desktop' || metadata.desktopOwner === undefined) &&
    typeof metadata.instanceId === 'string' &&
    typeof metadata.pid === 'number' &&
    typeof metadata.version === 'string' &&
    typeof metadata.protocolVersion === 'number' &&
    typeof metadata.host === 'string' &&
    typeof metadata.port === 'number' &&
    typeof metadata.startedAt === 'string' &&
    typeof metadata.executable === 'string'
  )
}
