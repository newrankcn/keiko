import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

interface CredentialDocument {
  version: 1
  apiKeys: Record<string, string>
}

/**
 * 单独管理模型供应商 API Key 的本地凭据文件。
 * 读取接口按 providerId 返回单个值；用于模型调用及授权配置回显。
 */
export class ModelCredentialStore {
  constructor(readonly filePath: string) {}

  /** 查询供应商是否已有凭据，不暴露凭据内容。 */
  has(providerId: string): boolean {
    return Boolean(this.readAll().apiKeys[providerId])
  }

  /** 读取单个供应商 API Key；缺失时返回 undefined。 */
  read(providerId: string): string | undefined {
    return this.readAll().apiKeys[providerId]
  }

  /** 设置或删除供应商 API Key，并以 0600 权限原子替换凭据文件。 */
  set(providerId: string, apiKey: string | null): void {
    assertProviderId(providerId)
    const document = this.readAll()
    if (apiKey === null) {
      delete document.apiKeys[providerId]
    } else {
      const normalized = apiKey.trim()
      if (!normalized) throw credentialError('Model provider API key must be non-empty')
      document.apiKeys[providerId] = normalized
    }
    this.writeAll(document)
  }

  private readAll(): CredentialDocument {
    if (!fs.existsSync(this.filePath)) return { version: 1, apiKeys: {} }
    try {
      const stat = fs.lstatSync(this.filePath)
      if (!stat.isFile()) throw credentialError('Model credential path is not a regular file')
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as CredentialDocument
      if (
        parsed?.version !== 1 ||
        !parsed.apiKeys ||
        typeof parsed.apiKeys !== 'object' ||
        Array.isArray(parsed.apiKeys) ||
        Object.values(parsed.apiKeys).some((value) => typeof value !== 'string' || !value.trim())
      ) {
        throw credentialError('Model credential file has an invalid format')
      }
      return { version: 1, apiKeys: { ...parsed.apiKeys } }
    } catch (error) {
      if ((error as { code?: string }).code === GATEWAY_ERROR_CODES.MODEL_CREDENTIALS_UNAVAILABLE) {
        throw error
      }
      throw credentialError('Unable to read model credential file', error)
    }
  }

  private writeAll(document: CredentialDocument): void {
    const directory = path.dirname(this.filePath)
    const temporaryPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)
      fs.writeFileSync(temporaryPath, JSON.stringify(document, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      if (process.platform !== 'win32') fs.chmodSync(temporaryPath, 0o600)
      if (process.platform === 'win32' && fs.existsSync(this.filePath)) {
        fs.rmSync(this.filePath, { force: true })
      }
      fs.renameSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') fs.chmodSync(this.filePath, 0o600)
    } catch (error) {
      throw credentialError('Unable to write model credential file', error)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }
}

function assertProviderId(providerId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(providerId)) {
    throw credentialError('Model provider id is invalid')
  }
}

function credentialError(message: string, cause?: unknown): Error & { code: string } {
  const error = new Error(message, cause instanceof Error ? { cause } : undefined) as Error & {
    code: string
  }
  error.code = GATEWAY_ERROR_CODES.MODEL_CREDENTIALS_UNAVAILABLE
  return error
}
