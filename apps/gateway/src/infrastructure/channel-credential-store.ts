import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

interface ChannelCredentialDocument {
  version: 1
  channels: Record<string, Record<string, { secret: string }>>
}

/** 消息渠道 Secret 的独立本地存储；读取失败时整体隔离渠道连接能力。 */
export class ChannelCredentialStore {
  constructor(readonly filePath: string) {}

  /** 读取指定渠道账号的 Secret；缺失时返回 undefined。 */
  read(channelType: string, accountId: string): string | undefined {
    return this.readAll().channels[channelType]?.[accountId]?.secret
  }

  /** 查询凭据是否存在，不暴露其值。 */
  has(channelType: string, accountId: string): boolean {
    return Boolean(this.read(channelType, accountId))
  }

  /** 启动前校验凭据文件；缺失或合法时返回 undefined，读取失败时返回不含 Secret 的诊断。 */
  getStartupWarning(): string | undefined {
    try {
      this.readAll()
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : 'Unable to read channel credential file'
    }
  }

  /** 受信任本地配置流程使用；设置或删除单个账号 Secret。 */
  set(channelType: string, accountId: string, secret: string | null): void {
    assertCredentialKey(channelType, accountId)
    const document = this.readAll()
    const accounts = document.channels[channelType] ?? Object.create(null)
    if (secret === null) {
      delete accounts[accountId]
      if (Object.keys(accounts).length === 0) delete document.channels[channelType]
    } else {
      if (!isValidSecret(secret)) {
        throw credentialError('Channel Secret must be a non-empty canonical string')
      }
      accounts[accountId] = { secret }
      document.channels[channelType] = accounts
    }
    this.writeAll(document)
  }

  private readAll(): ChannelCredentialDocument {
    if (!fs.existsSync(this.filePath)) return emptyDocument()
    try {
      const stat = fs.lstatSync(this.filePath)
      if (!stat.isFile()) {
        throw credentialError('Channel credential path is not a regular file')
      }
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        throw permissionError(this.filePath, stat.mode, '600')
      }
      const directoryPath = path.dirname(this.filePath)
      const directoryStat = fs.lstatSync(directoryPath)
      if (!directoryStat.isDirectory()) {
        throw credentialError('Channel credential parent path is not a directory')
      }
      if (process.platform !== 'win32' && (directoryStat.mode & 0o077) !== 0) {
        throw permissionError(directoryPath, directoryStat.mode, '700')
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown
      if (
        !isPlainObject(parsed) ||
        parsed.version !== 1 ||
        !isPlainObject(parsed.channels) ||
        Object.keys(parsed).some((key) => key !== 'version' && key !== 'channels')
      ) {
        throw credentialError('Channel credential file has an invalid format')
      }
      const document = emptyDocument()
      for (const [channelType, rawAccounts] of Object.entries(parsed.channels)) {
        if (channelType !== 'wecom' || !isPlainObject(rawAccounts)) {
          throw credentialError('Channel credential account map is invalid')
        }
        const accounts: Record<string, { secret: string }> = Object.create(null)
        for (const [accountId, rawCredential] of Object.entries(rawAccounts)) {
          assertCredentialKey(channelType, accountId)
          if (
            !isPlainObject(rawCredential) ||
            Object.keys(rawCredential).length !== 1 ||
            !isValidSecret(rawCredential.secret)
          ) {
            throw credentialError('Channel credential entry has an invalid format')
          }
          accounts[accountId] = { secret: rawCredential.secret }
        }
        document.channels[channelType] = accounts
      }
      return document
    } catch (error) {
      if ((error as { code?: string }).code === GATEWAY_ERROR_CODES.CHANNEL_CREDENTIALS_UNAVAILABLE) {
        throw error
      }
      throw credentialError('Unable to read channel credential file')
    }
  }

  private writeAll(document: ChannelCredentialDocument): void {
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
      fs.renameSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') fs.chmodSync(this.filePath, 0o600)
    } catch {
      throw credentialError('Unable to write channel credential file')
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }
}

function emptyDocument(): ChannelCredentialDocument {
  return { version: 1, channels: Object.create(null) as ChannelCredentialDocument['channels'] }
}

function assertCredentialKey(channelType: string, accountId: string): void {
  if (channelType !== 'wecom' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(accountId)) {
    throw credentialError('Channel credential key is invalid')
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isValidSecret(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value) && value !== '...' && value.trim() === value
}

/** 权限诊断只包含路径、权限和修复命令；单引号转义使特殊路径也可安全复制到 POSIX Shell。 */
function permissionError(filePath: string, mode: number, recommendedMode: '600' | '700'): Error & { code: string } {
  const currentMode = (mode & 0o777).toString(8).padStart(4, '0')
  const quotedPath = `'${path.resolve(filePath).replaceAll("'", "'\\''")}'`
  return credentialError(
    `Channel credential path ${JSON.stringify(filePath)} has permissions ${currentMode}; ` +
    `group and other access must be disabled. Run chmod ${recommendedMode} ${quotedPath}, then save channel settings again or restart Gateway.`,
  )
}

function credentialError(message: string): Error & { code: string } {
  const error = new Error(message) as Error & {
    code: string
  }
  error.code = GATEWAY_ERROR_CODES.CHANNEL_CREDENTIALS_UNAVAILABLE
  return error
}
