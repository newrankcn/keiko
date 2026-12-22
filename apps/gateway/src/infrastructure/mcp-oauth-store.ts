import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { McpOAuthStoredState, McpOAuthStore } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

interface McpOAuthDocument {
  version: 1
  servers: Record<string, McpOAuthStoredState>
}

/**
 * MCP OAuth 运行态（Token、DCR 客户端与发现缓存）的独立私有本地存储。
 * 与静态 `mcp.json` 物理分离，避免后台刷新轮换 Token 扰动配置版本与 Run 指纹；
 * POSIX 平台严格校验文件 0600 与父目录 0700 权限。
 */
export class McpFileOAuthStore implements McpOAuthStore {
  private readonly refreshLocks = new Map<string, Promise<void>>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(readonly filePath: string) {}

  /** 读取单个 Server 的 OAuth 运行态副本；缺失时返回 undefined。 */
  async load(serverId: string): Promise<McpOAuthStoredState | undefined> {
    await this.writeQueue
    const entry = this.readAll().servers[serverId]
    return entry ? structuredClone(entry) : undefined
  }

  /** 原子保存单个 Server 的 OAuth 运行态，并保持文件为用户私有权限。 */
  async save(serverId: string, state: McpOAuthStoredState): Promise<void> {
    if (!state || typeof state.serverUrl !== 'string' || !state.serverUrl.trim()) {
      throw oauthStoreError('Invalid MCP OAuth state payload')
    }
    await this.enqueueWrite(() => {
      const document = this.readAll()
      document.servers[serverId] = structuredClone(state)
      this.writeAll(document)
    })
  }

  /** 幂等删除单个 Server 的 OAuth 运行态记录。 */
  async remove(serverId: string): Promise<void> {
    await this.enqueueWrite(() => {
      if (!fs.existsSync(this.filePath)) return
      const document = this.readAll()
      if (!Object.hasOwn(document.servers, serverId)) return
      delete document.servers[serverId]
      this.writeAll(document)
    })
  }

  /** 按 Server 串行化 Token 刷新与清理操作，避免并发轮换 refresh_token 导致授权失效。 */
  async withRefreshLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.refreshLocks.get(serverId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.refreshLocks.set(serverId, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.refreshLocks.get(serverId) === tail) {
        this.refreshLocks.delete(serverId)
      }
    }
  }

  /** 提取待脱敏的 OAuth 秘密值集合；不暴露明文给日志或 DTO。 */
  async getSecretValues(serverId: string): Promise<readonly string[]> {
    const state = await this.load(serverId)
    return extractOAuthSecretValues(state)
  }

  private async enqueueWrite(operation: () => void): Promise<void> {
    const run = this.writeQueue.then(operation)
    this.writeQueue = run.then(() => undefined, () => undefined)
    await run
  }

  private readAll(): McpOAuthDocument {
    if (!fs.existsSync(this.filePath)) return emptyDocument()
    try {
      const stat = fs.lstatSync(this.filePath)
      if (!stat.isFile()) {
        throw oauthStoreError('MCP OAuth state path is not a regular file')
      }
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        throw permissionError(this.filePath, stat.mode, '600')
      }
      const directoryPath = path.dirname(this.filePath)
      const directoryStat = fs.lstatSync(directoryPath)
      if (!directoryStat.isDirectory()) {
        throw oauthStoreError('MCP OAuth state parent path is not a directory')
      }
      if (process.platform !== 'win32' && (directoryStat.mode & 0o077) !== 0) {
        throw permissionError(directoryPath, directoryStat.mode, '700')
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown
      if (
        !isPlainObject(parsed) ||
        parsed.version !== 1 ||
        !isPlainObject(parsed.servers) ||
        Object.keys(parsed).some((key) => key !== 'version' && key !== 'servers')
      ) {
        throw oauthStoreError('MCP OAuth state file has an invalid format')
      }
      const document = emptyDocument()
      for (const [serverId, raw] of Object.entries(parsed.servers)) {
        if (!isPlainObject(raw) || typeof raw.serverUrl !== 'string' || !raw.serverUrl.trim()) {
          throw oauthStoreError(`MCP OAuth state entry for ${serverId} is invalid`)
        }
        document.servers[serverId] = structuredClone(raw) as unknown as McpOAuthStoredState
      }
      return document
    } catch (error) {
      if ((error as { code?: string }).code === GATEWAY_ERROR_CODES.MCP_CREDENTIALS_UNAVAILABLE) {
        throw error
      }
      throw oauthStoreError('Unable to read MCP OAuth state file', error)
    }
  }

  private writeAll(document: McpOAuthDocument): void {
    const directory = path.dirname(this.filePath)
    const temporaryPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)
      fs.writeFileSync(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      if (process.platform !== 'win32') fs.chmodSync(temporaryPath, 0o600)
      const file = fs.openSync(temporaryPath, 'r+')
      try { fs.fsyncSync(file) } finally { fs.closeSync(file) }
      if (process.platform === 'win32' && fs.existsSync(this.filePath)) fs.rmSync(this.filePath, { force: true })
      fs.renameSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') {
        fs.chmodSync(this.filePath, 0o600)
        const parent = fs.openSync(directory, 'r')
        try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
      }
    } catch (error) {
      throw oauthStoreError('Unable to write MCP OAuth state file', error)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }
}

/** 内存测试使用的 MCP OAuth 运行态存储，保持与文件实现一致的刷新锁与脱敏语义。 */
export class InMemoryMcpOAuthStore implements McpOAuthStore {
  private readonly states = new Map<string, McpOAuthStoredState>()
  private readonly refreshLocks = new Map<string, Promise<void>>()

  async load(serverId: string): Promise<McpOAuthStoredState | undefined> {
    const state = this.states.get(serverId)
    return state ? structuredClone(state) : undefined
  }

  async save(serverId: string, state: McpOAuthStoredState): Promise<void> {
    this.states.set(serverId, structuredClone(state))
  }

  async remove(serverId: string): Promise<void> {
    this.states.delete(serverId)
  }

  async withRefreshLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.refreshLocks.get(serverId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.refreshLocks.set(serverId, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.refreshLocks.get(serverId) === tail) {
        this.refreshLocks.delete(serverId)
      }
    }
  }

  async getSecretValues(serverId: string): Promise<readonly string[]> {
    return extractOAuthSecretValues(this.states.get(serverId))
  }
}

function extractOAuthSecretValues(state: McpOAuthStoredState | undefined): readonly string[] {
  if (!state) return []
  const values: string[] = []
  if (state.tokens?.access_token) values.push(state.tokens.access_token)
  if (state.tokens?.refresh_token) values.push(state.tokens.refresh_token)
  if (state.tokens?.id_token) values.push(state.tokens.id_token)
  if (state.clientInformation?.client_secret) values.push(state.clientInformation.client_secret)
  return values
}

function emptyDocument(): McpOAuthDocument {
  return { version: 1, servers: Object.create(null) as McpOAuthDocument['servers'] }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function permissionError(filePath: string, mode: number, recommendedMode: '600' | '700'): Error & { code: string } {
  const currentMode = (mode & 0o777).toString(8).padStart(4, '0')
  const quotedPath = `'${path.resolve(filePath).replaceAll("'", "'\\''")}'`
  return oauthStoreError(
    `MCP OAuth state path ${JSON.stringify(filePath)} has permissions ${currentMode}; ` +
    `group and other access must be disabled. Run chmod ${recommendedMode} ${quotedPath} and retry.`,
  )
}

function oauthStoreError(message: string, cause?: unknown): Error & { code: string } {
  const error = new Error(message, cause instanceof Error ? { cause } : undefined) as Error & { code: string }
  error.code = GATEWAY_ERROR_CODES.MCP_CREDENTIALS_UNAVAILABLE
  return error
}
