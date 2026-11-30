import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

/** Gateway 默认 Token 文件名；文件位于数据根目录内的 config 子目录。 */
export const GATEWAY_TOKEN_FILE_NAME = 'gateway-token'

/** Gateway 凭据文件读写选项。 */
export interface GatewayCredentialStoreOptions {
  /** 安装命令显式提供的新 Token。 */
  token?: string
  /** 允许替换已有 Token；对应 `gateway install --force`。 */
  force?: boolean
}

/**
 * 管理 Gateway Bearer Token 的本地凭据文件。
 * Token 不进入服务定义、keiko.json 或普通日志；文件和父目录均限制为当前用户访问。
 */
export class GatewayCredentialStore {
  readonly filePath: string

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath)
  }

  /** 读取已有 Token；文件缺失返回 undefined，损坏或不可访问时失败关闭。 */
  read(): string | undefined {
    try {
      const stat = fs.lstatSync(this.filePath)
      if (!stat.isFile()) {
        throw credentialError(`Gateway credential path is not a regular file: ${this.filePath}`)
      }
      const token = fs.readFileSync(this.filePath, 'utf8').trim()
      if (!token) {
        throw credentialError(`Gateway credential file is empty: ${this.filePath}`)
      }
      return token
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
      if ((error as { code?: string })?.code === GATEWAY_ERROR_CODES.GATEWAY_CREDENTIALS_UNAVAILABLE) {
        throw error
      }
      throw credentialError(
        `Unable to read Gateway credential file: ${this.filePath}`,
        error,
      )
    }
  }

  /**
   * 确保安装所需 Token 存在。
   * 未显式提供 Token 时复用已有值，否则生成 256-bit 随机 Token；替换已有值必须 force。
   */
  ensure(options: GatewayCredentialStoreOptions = {}): string {
    const requested = normalizeToken(options.token)
    const existing = this.read()
    if (existing && !requested) return existing
    if (existing && requested && existing !== requested && !options.force) {
      throw credentialError(
        'Gateway credential already exists; pass --force to replace it',
        undefined,
        GATEWAY_ERROR_CODES.GATEWAY_SERVICE_CONFLICT,
      )
    }

    const token = requested ?? randomGatewayToken()
    this.write(token)
    return token
  }

  /** 原子写入 Token 并恢复用户私有权限。 */
  write(token: string): void {
    const normalized = normalizeToken(token)
    if (!normalized) {
      throw credentialError('Gateway credential token must be non-empty')
    }

    const directory = path.dirname(this.filePath)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)

    const temporaryPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.writeFileSync(temporaryPath, `${normalized}\n`, {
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
      throw credentialError(`Unable to write Gateway credential file: ${this.filePath}`, error)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }
}

/** 从环境变量指定的文件读取 Token；未配置路径时返回 undefined。 */
export function readGatewayTokenFile(filePath: string | undefined): string | undefined {
  return filePath ? new GatewayCredentialStore(filePath).read() : undefined
}

function normalizeToken(token: string | undefined): string | undefined {
  const normalized = token?.trim()
  return normalized || undefined
}

function randomGatewayToken(): string {
  return crypto.randomBytes(32).toString('hex')
}

function credentialError(
  message: string,
  cause?: unknown,
  code: string = GATEWAY_ERROR_CODES.GATEWAY_CREDENTIALS_UNAVAILABLE,
): Error & { code: string } {
  const error = new Error(message, cause instanceof Error ? { cause } : undefined) as Error & {
    code: string
  }
  error.code = code
  return error
}
