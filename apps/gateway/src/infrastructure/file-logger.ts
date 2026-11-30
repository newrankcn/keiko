import fs from 'node:fs'
import path from 'node:path'
import type { JsonObject } from '@keiko/protocol/extension'
import type { LoggingSettings } from './settings-manager.js'

type LogLevel = NonNullable<LoggingSettings['level']>

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

/** 宿主诊断日志的输出路径、最低级别和保留限制。 */
export interface LoggerOptions {
  logFilePath: string
  /** 最低记录级别；省略时为 info，低于该级别的日志不触发文件操作。 */
  level?: LogLevel
  maxFileSizeBytes?: number // 默认 10 MiB
  maxTotalSizeBytes?: number // 默认 50 MiB
  maxHistoryDays?: number // 默认 7 天
}

/**
 * 脱敏正则表
 */
const REDACTION_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  // Authorization: Bearer xxxx
  { regex: /(bearer\s+)[a-zA-Z0-9_.-]{8,}/gi, replacement: '$1[REDACTED]' },
  // Basic auth
  { regex: /(basic\s+)[a-zA-Z0-9+/=]{8,}/gi, replacement: '$1[REDACTED]' },
  // "apiKey": "xxx" or "api_key": "xxx"
  {
    regex: /(["']?(?:api[_-]?key|token|access[_-]?token|secret|password|_authToken|_auth|_password|authorization)["']?\s*[:=]\s*["'])([^"'\s]+)(["'])/gi,
    replacement: '$1[REDACTED]$3',
  },
  // 错误消息中的未加引号凭据、以及供应商回显的完整或部分遮盖 API Key。
  {
    regex: /(\b(?:api[_-]?key|token|access[_-]?token|secret|password|_authToken|_auth|_password|authorization)\s*[:=]\s*)([^\s,"';}\]]+)/gi,
    replacement: '$1[REDACTED]',
  },
  { regex: /\bsk-[a-zA-Z0-9_*-]{4,}/g, replacement: '[REDACTED]' },
  // cookie headers
  { regex: /(cookie:\s*)([^\r\n]+)/gi, replacement: '$1[REDACTED]' },
  { regex: /((?:https?|wss?):\/\/)[^/\s@]+@/gi, replacement: '$1[REDACTED]@' },
  { regex: /([?&](?:api[_-]?key|token|access[_-]?token|secret|password)=)[^&#\s"']+/gi, replacement: '$1[REDACTED]' },
]

/**
 * 对日志文本进行敏感信息脱敏
 */
export function redactSensitiveText(text: string): string {
  let redacted = text
  for (const { regex, replacement } of REDACTION_PATTERNS) {
    redacted = redacted.replace(regex, replacement)
  }
  for (const name of ['KEIKO_GATEWAY_TOKEN', 'KEIKO_REGISTRY_AUTH', 'NPM_TOKEN', 'NODE_AUTH_TOKEN']) {
    const secret = process.env[name]
    if (secret && secret.length >= 4) redacted = redacted.split(secret).join('[REDACTED]')
  }
  return redacted
}

/** 提取有界异常链供诊断使用；不枚举异常附带的请求、配置或业务对象。 */
export function describeLogError(value: unknown): JsonObject {
  let remaining = 24_000, nodes = 0
  const seen = new WeakSet<object>()
  const text = (value: string, limit: number) => {
    const safe = redactSensitiveText(value).slice(0, Math.min(limit, remaining))
    remaining -= safe.length
    return safe
  }
  const describe = (value: unknown, depth: number): JsonObject => {
    if (depth >= 4 || ++nodes > 16 || remaining <= 0) return { message: '[Error cause truncated]' }
    if (!value || typeof value !== 'object') return { message: text(String(value), 8000) }
    if (seen.has(value)) return { message: '[Circular error cause]' }
    seen.add(value)
    const error = value as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown; operationId?: unknown; cause?: unknown; errors?: unknown }
    const result: JsonObject = {}
    for (const key of ['name', 'code', 'message', 'stack', 'operationId'] as const) {
      const field = error[key]
      if (typeof field === 'string') result[key] = text(field, key === 'stack' ? 16_000 : 8000)
    }
    if (!Object.keys(result).length) result.message = '[Unknown error object]'
    if (error.cause !== undefined) result.cause = describe(error.cause, depth + 1)
    if (Array.isArray(error.errors)) result.errors = error.errors.slice(0, 8).map((item) => describe(item, depth + 1))
    return result
  }
  return describe(value, 0)
}

/** 按系统本地时区生成带毫秒和 UTC 偏移的日志时间戳，偏移取自当前日期以适配夏令时。 */
function formatLogTimestamp(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const offsetSign = offsetMinutes >= 0 ? '+' : '-'
  const offsetHours = pad(Math.floor(Math.abs(offsetMinutes) / 60))
  const offsetRemainder = pad(Math.abs(offsetMinutes) % 60)

  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `.${pad(date.getMilliseconds(), 3)}${offsetSign}${offsetHours}:${offsetRemainder}`
}

/**
 * Gateway 有界诊断文件输出；文件不可写时回退 stderr，不改变业务结果。
 * 支持凭据脱敏、10MB 单文件滚动、50MB 总容量上限与 7 天保留策略
 */
export class FileLogger {
  private readonly logFilePath: string
  private readonly logDir: string
  private readonly level: LogLevel
  private readonly maxFileSizeBytes: number
  private readonly maxTotalSizeBytes: number
  private readonly maxHistoryDays: number
  private lastSinkFailureAt?: number

  constructor(options: LoggerOptions) {
    this.logFilePath = options.logFilePath
    this.logDir = path.dirname(options.logFilePath)
    this.level = options.level ?? 'info'
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? 10 * 1024 * 1024 // 10 MiB
    this.maxTotalSizeBytes = options.maxTotalSizeBytes ?? 50 * 1024 * 1024 // 50 MiB
    this.maxHistoryDays = options.maxHistoryDays ?? 7
  }

  /**
   * 判断日志是否达到最低记录级别，供终端与文件输出共用同一过滤规则。
   */
  isLevelEnabled(level: LogLevel): boolean {
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.level]
  }

  /**
   * 写入达到最低级别的格式化脱敏日志；被过滤的日志不创建、滚动或裁剪文件。
   */
  log(level: LogLevel, component: string, message: string, extra?: unknown): void {
    if (!this.isLevelEnabled(level)) return

    const timestamp = formatLogTimestamp(new Date())
    let line = `[${timestamp}] [${level.toUpperCase()}] [${component}] ${message}`
    if (extra !== undefined) {
      try {
        const serialized = typeof extra === 'string' ? extra : JSON.stringify(extra, (_key, value: unknown) => value instanceof Error ? describeLogError(value) : value)
        line += ` | ${serialized}`
      } catch {
        line += ` | [Unserializable Object]`
      }
    }

    const safeLine = redactSensitiveText(line) + '\n'

    try {
      if (!fs.existsSync(this.logDir)) fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 })
      this.checkRollOver(Buffer.byteLength(safeLine, 'utf8'))
      fs.appendFileSync(this.logFilePath, safeLine, {
        mode: 0o600,
        encoding: 'utf8',
      })
      this.lastSinkFailureAt = undefined
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(this.logFilePath, 0o600)
        } catch {
          // 忽略
        }
      }
      // 写入后执行总容量限制裁剪，确保包含活动日志在内的总量达标
      this.pruneOldLogs()
    } catch (cause) {
      this.fallbackToStderr(cause, safeLine)
    }
  }

  /** 文件不可写时保留原日志到 stderr；写入故障说明每 30 秒最多一次，且不改变业务结果。 */
  private fallbackToStderr(cause: unknown, safeLine: string): void {
    const now = Date.now()
    let notice = ''
    if (this.lastSinkFailureAt === undefined || now - this.lastSinkFailureAt >= 30_000) {
      this.lastSinkFailureAt = now
      notice = `[${formatLogTimestamp(new Date())}] [ERROR] [FileLogger] log.file.write_failed | ${JSON.stringify({ logFilePath: this.logFilePath, error: describeLogError(cause) })}\n`
    }
    try { fs.writeSync(2, redactSensitiveText(notice) + safeLine) } catch { /* stderr 也不可用时不能递归记录或中断业务。 */ }
  }

  /**
   * 检查是否需要单文件滚动与旧日志清理
   */
  private checkRollOver(incomingBytes: number): void {
    try {
      if (fs.existsSync(this.logFilePath)) {
        const stats = fs.statSync(this.logFilePath)
        if (stats.size + incomingBytes > this.maxFileSizeBytes) {
          const rolledName = `keiko.${Date.now()}.log`
          const rolledPath = path.join(this.logDir, rolledName)
          fs.renameSync(this.logFilePath, rolledPath)
          this.pruneOldLogs()
        }
      }
    } catch {
      // 忽略
    }
  }

  /**
   * 清理超过保留天数或超过总容量上限的旧日志
   */
  pruneOldLogs(): void {
    try {
      if (!fs.existsSync(this.logDir)) return

      const files = fs.readdirSync(this.logDir)
      const now = Date.now()
      const maxAgeMs = this.maxHistoryDays * 24 * 60 * 60 * 1000

      const logFiles = files
        .filter((f) => f.startsWith('keiko.') && f.endsWith('.log') && f !== 'keiko.log')
        .map((f) => {
          const fullPath = path.join(this.logDir, f)
          const stat = fs.statSync(fullPath)
          return {
            path: fullPath,
            size: stat.size,
            mtime: stat.mtimeMs,
          }
        })
      let activeSize = 0
      if (fs.existsSync(this.logFilePath)) {
        try {
          activeSize = fs.statSync(this.logFilePath).size
        } catch {
          // 忽略
        }
      }

      // 先过滤出已过期的滚动日志并删除
      const validFiles: Array<{ path: string; size: number; mtime: number }> = []
      for (const item of logFiles) {
        if (now - item.mtime > maxAgeMs) {
          try {
            fs.rmSync(item.path, { force: true })
          } catch {
            // 忽略
          }
        } else {
          validFiles.push(item)
        }
      }

      // 计算包含活动日志在内的总容量（规格 10.1 节）
      let totalSize = activeSize + validFiles.reduce((acc, f) => acc + f.size, 0)

      // 若超过总容量限制，按最旧优先（升序）删除滚动日志，直至总量达标
      validFiles.sort((a, b) => a.mtime - b.mtime) // 最旧在前
      for (const item of validFiles) {
        if (totalSize <= this.maxTotalSizeBytes) {
          break
        }
        try {
          fs.rmSync(item.path, { force: true })
          totalSize -= item.size
        } catch {
          // 忽略
        }
      }
    } catch {
      // 忽略
    }
  }
}
