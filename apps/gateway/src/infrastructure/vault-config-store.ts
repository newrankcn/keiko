import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

/** 保险库根配置只包含口令派生盐与包装 UVK，KDF 参数由当前版本固定实现。 */
export interface VaultConfig {
  kdfSalt: string
  wrappedUvk: string
}

/** 原子保存实例级保险库根配置；文件损坏时拒绝继续，不以重建配置覆盖原密文。 */
export class VaultConfigStore {
  constructor(readonly filePath: string) {}

  exists(): boolean {
    return fs.existsSync(this.filePath)
  }

  read(): VaultConfig {
    try {
      if (!fs.lstatSync(this.filePath).isFile()) throw new Error('Vault config path is not a regular file')
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid vault config')
      const document = parsed as Record<string, unknown>
      if (Object.keys(document).length !== 2 || typeof document.kdfSalt !== 'string' || typeof document.wrappedUvk !== 'string') {
        throw new Error('Invalid vault config')
      }
      if (Buffer.from(document.kdfSalt, 'base64').length !== 16 || Buffer.from(document.wrappedUvk, 'base64').length < 29) {
        throw new Error('Invalid vault config')
      }
      return { kdfSalt: document.kdfSalt, wrappedUvk: document.wrappedUvk }
    } catch (error) {
      throw this.error('Unable to read vault config', error)
    }
  }

  /** 首次配置通过排他硬链接发布完整临时文件；已存在时绝不覆盖。 */
  create(config: VaultConfig): boolean {
    const directory = path.dirname(this.filePath)
    const temporaryPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)
      fs.writeFileSync(temporaryPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') fs.chmodSync(temporaryPath, 0o600)
      fs.linkSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') fs.chmodSync(this.filePath, 0o600)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && fs.existsSync(this.filePath)) return false
      throw this.error('Unable to create vault config', error)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }

  write(config: VaultConfig): void {
    const directory = path.dirname(this.filePath)
    const temporaryPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)
      fs.writeFileSync(temporaryPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') fs.chmodSync(temporaryPath, 0o600)
      fs.renameSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') fs.chmodSync(this.filePath, 0o600)
    } catch (error) {
      throw this.error('Unable to write vault config', error)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }

  private error(message: string, cause?: unknown): Error & { code: string } {
    return Object.assign(new Error(message, cause instanceof Error ? { cause } : undefined), {
      code: GATEWAY_ERROR_CODES.VAULT_UNAVAILABLE,
    })
  }
}
