import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { isValidWecomBotId } from './settings-manager.js'

interface ChannelCredentialDocument {
  version: 1
  channels: Record<string, Record<string, { secret?: string; botId?: string }>>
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

  /** 固化企微凭据的 Bot 归属，已有收件的账号只能沿用已绑定的身份。 */
  bindWecomAccount(accountId: string, botId: string, requireExisting = false): void {
    assertCredentialKey('wecom', accountId)
    if (!isValidWecomBotId(botId)) throw credentialError('Invalid WeCom botId')
    const document = this.readAll()
    const accounts = document.channels.wecom ?? Object.create(null) as ChannelCredentialDocument['channels'][string]
    const existing = accounts[accountId]
    assertWecomBinding(existing?.botId, botId, requireExisting)
    if (existing?.botId === botId) return
    accounts[accountId] = { ...existing, botId }
    document.channels.wecom = accounts
    this.writeAll(document)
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

  /** 设置或删除 Secret 时在同一份凭据快照中核对绑定，防止清除操作补建历史账号身份。 */
  set(channelType: string, accountId: string, secret: string | null, botId?: string, requireExisting = false): void {
    assertCredentialKey(channelType, accountId)
    if (botId !== undefined && !isValidWecomBotId(botId)) throw credentialError('Invalid WeCom botId')
    const document = this.readAll()
    const accounts = document.channels[channelType] ?? Object.create(null)
    const existing = accounts[accountId] as { botId?: string } | undefined
    assertWecomBinding(existing?.botId, botId, requireExisting)
    const binding = botId ?? existing?.botId
    if (secret === null) {
      if (binding) accounts[accountId] = { botId: binding }
      else delete accounts[accountId]
      if (Object.keys(accounts).length === 0) delete document.channels[channelType]
    } else {
      if (!isValidSecret(secret)) {
        throw credentialError('Channel Secret must be a non-empty canonical string')
      }
      accounts[accountId] = { secret, ...(binding ? { botId: binding } : {}) }
    }
    if (Object.keys(accounts).length) document.channels[channelType] = accounts
    this.writeAll(document)
  }

  /** 只清除未写入配置的候选 ID；普通移除 Secret 必须继续保留企微身份绑定。 */
  discardUncommittedWecomAccount(accountId: string, botId: string): void {
    assertCredentialKey('wecom', accountId)
    const document = this.readAll()
    const accounts = document.channels.wecom
    if (!accounts || accounts[accountId]?.botId !== botId) return
    delete accounts[accountId]
    if (!Object.keys(accounts).length) delete document.channels.wecom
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
        const accounts: ChannelCredentialDocument['channels'][string] = Object.create(null)
        for (const [accountId, rawCredential] of Object.entries(rawAccounts)) {
          assertCredentialKey(channelType, accountId)
          if (
            !isPlainObject(rawCredential) ||
            Object.keys(rawCredential).some((key) => key !== 'secret' && key !== 'botId') ||
            (rawCredential.secret !== undefined && !isValidSecret(rawCredential.secret)) ||
            (rawCredential.botId !== undefined && !isValidWecomBotId(rawCredential.botId)) ||
            (rawCredential.secret === undefined && rawCredential.botId === undefined)
          ) {
            throw credentialError('Channel credential entry has an invalid format')
          }
          accounts[accountId] = { ...(typeof rawCredential.secret === 'string' ? { secret: rawCredential.secret } : {}),
            ...(typeof rawCredential.botId === 'string' ? { botId: rawCredential.botId } : {}) }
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
      const file = fs.openSync(temporaryPath, 'r+')
      try { fs.fsyncSync(file) } finally { fs.closeSync(file) }
      fs.renameSync(temporaryPath, this.filePath)
      if (process.platform !== 'win32') {
        const parent = fs.openSync(directory, 'r')
        try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
      }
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

/** 启动对账与在线凭据更新共用校验，单独的 Secret 无法证明历史收件所属的 Bot。 */
function assertWecomBinding(boundBotId: string | undefined, botId: string | undefined, requireExisting: boolean): void {
  if (requireExisting && !boundBotId) {
    throw Object.assign(new Error('已有收件的账号缺少可信 Bot 绑定，请使用新的账号 ID'), { code: GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_IDENTITY_MISMATCH })
  }
  if (boundBotId && botId && boundBotId !== botId) {
    throw Object.assign(new Error('当前 Bot ID 与已绑定的企业微信账号不同'), { code: GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_IDENTITY_MISMATCH })
  }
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
