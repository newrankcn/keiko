import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import type { McpCredentialStore } from '@keiko/protocol'

interface CredentialDocument {
  version: 1
  servers: Record<string, Record<string, string>>
}

/** MCP 环境变量/Header 凭据的独立本地存储；明文不进入 SQLite、快照、日志或响应。 */
export class McpFileCredentialStore implements McpCredentialStore {
  constructor(readonly filePath: string) {}

  /** 读取单个 Server 的凭据副本；缺失时返回 null，调用方不得记录明文。 */
  async get(serverId: string): Promise<Readonly<Record<string, string>> | null> {
    const values = this.readAll().servers[serverId]
    return values ? { ...values } : null
  }

  /** 原子替换单个 Server 的全部凭据值，并保持文件为用户私有权限。 */
  async replace(serverId: string, values: Readonly<Record<string, string>>): Promise<void> {
    const document = this.readAll()
    document.servers[serverId] = { ...values }
    this.writeAll(document)
  }

  /** 幂等删除单个 Server 的凭据记录。 */
  async remove(serverId: string): Promise<void> {
    if (!fs.existsSync(this.filePath)) return
    const document = this.readAll()
    if (!Object.hasOwn(document.servers, serverId)) return
    delete document.servers[serverId]
    this.writeAll(document)
  }

  private readAll(): CredentialDocument {
    if (!fs.existsSync(this.filePath)) return { version: 1, servers: emptyCredentialServers() }
    try {
      const stat = fs.lstatSync(this.filePath)
      if (!stat.isFile()) throw this.error('MCP credential path is not a regular file')
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as CredentialDocument
      if (parsed?.version !== 1 || !parsed.servers || typeof parsed.servers !== 'object' || Array.isArray(parsed.servers)) {
        throw this.error('MCP credential file has an invalid format')
      }
      for (const values of Object.values(parsed.servers)) {
        if (!values || typeof values !== 'object' || Array.isArray(values) || Object.values(values).some((value) => typeof value !== 'string')) {
          throw this.error('MCP credential file has an invalid server entry')
        }
      }
      const servers = emptyCredentialServers()
      for (const [id, values] of Object.entries(parsed.servers)) servers[id] = { ...values }
      return { version: 1, servers }
    } catch (error) {
      if ((error as { code?: string }).code === GATEWAY_ERROR_CODES.MCP_CREDENTIALS_UNAVAILABLE) throw error
      throw this.error('Unable to read MCP credential file', error)
    }
  }

  private writeAll(document: CredentialDocument): void {
    const directory = path.dirname(this.filePath)
    const temporaryPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)
      fs.writeFileSync(temporaryPath, JSON.stringify(document, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') fs.chmodSync(temporaryPath, 0o600)
      if (process.platform === 'win32' && fs.existsSync(this.filePath)) fs.rmSync(this.filePath, { force: true })
      fs.renameSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') fs.chmodSync(this.filePath, 0o600)
    } catch (error) {
      throw this.error('Unable to write MCP credential file', error)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }

  private error(message: string, cause?: unknown): Error & { code: string } {
    const error = new Error(message, cause instanceof Error ? { cause } : undefined) as Error & { code: string }
    error.code = GATEWAY_ERROR_CODES.MCP_CREDENTIALS_UNAVAILABLE
    return error
  }
}

function emptyCredentialServers(): CredentialDocument['servers'] {
  return Object.create(null) as CredentialDocument['servers']
}
