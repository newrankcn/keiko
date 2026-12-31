import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ORCA, orcaError } from './config.js'

/** 仅用于本机私有文件；轮换未确认时绝不再次提交原刷新凭据。 */
export interface Grant {
  generation: string
  clientId: string
  access: string
  refresh?: string
  expiresAt: number
  /** 按签发时实际剩余时长计算；旧记录缺省时到期再续。 */
  refreshAt?: number
  scopes: string[]
  unsafe?: boolean
}

/** 待撤销记录不再参与授权解析，只保存撤销所必需的一份凭据。 */
export interface Revocation {
  generation: string
  clientId: string
  token: string
  hint: 'access_token' | 'refresh_token'
  attempts: number
  retryAt: number
}

interface State {
  active?: Grant
  pending: Revocation[]
}

export function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,16384}$/.test(value)
}

function validBinding(item: Grant | Revocation): boolean {
  return Boolean(item && typeof item.generation === 'string' && /^[0-9a-f]{32}$/.test(item.generation) && validToken(item.clientId))
}

function validState(state: State): boolean {
  const { active, pending } = state
  return (active === undefined || (validBinding(active) && validToken(active.access) &&
    (active.refresh === undefined || validToken(active.refresh)) && Number.isSafeInteger(active.expiresAt) &&
    (active.refreshAt === undefined || (Number.isSafeInteger(active.refreshAt) && active.refreshAt <= active.expiresAt)) &&
    Array.isArray(active.scopes) && active.scopes.every((scope) => typeof scope === 'string') &&
    (active.unsafe === undefined || typeof active.unsafe === 'boolean'))) && Array.isArray(pending) &&
    pending.every((item) => validBinding(item) && validToken(item.token) &&
      (item.hint === 'access_token' || item.hint === 'refresh_token') && Number.isSafeInteger(item.attempts) &&
      Number.isSafeInteger(item.retryAt))
}

/** 校验每层私有目录而非跟随符号链接；目录只在首次写入时创建。 */
function privateDirectory(directory: string, create: boolean): boolean {
  if (create && !fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 })
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw orcaError('ORCA_CREDENTIALS_UNAVAILABLE')
  return true
}

/** Gateway 实例锁内的单写者。数据不进入 config/、业务备份或普通提供商凭据。 */
export class OrcaCredentials {
  private readonly directory: string
  private readonly file: string
  private readonly catalogFile: string
  private current?: State

  constructor(dataPath: string, private readonly instanceId: string) {
    this.directory = path.join(dataPath, 'orca-token-plan')
    this.file = path.join(this.directory, 'authorization.json')
    this.catalogFile = path.join(this.directory, 'catalog.json')
  }

  private readDocument(file: string) {
    if (!privateDirectory(this.directory, false)) return undefined
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return undefined
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error()
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (doc.version !== 1 || doc.instanceId !== this.instanceId || doc.issuer !== ORCA.issuer) throw new Error()
    return doc
  }

  /** 延迟读取，损坏或跨实例复制的文件只阻止 Orca，不影响普通模型启动。 */
  read(): State {
    if (this.current) return this.current
    try {
      const doc = this.readDocument(this.file)
      if (!doc) return { pending: [] }
      if (!validState(doc)) throw new Error()
      this.current = { active: doc.active, pending: doc.pending }
      return this.current
    } catch { throw orcaError('ORCA_CREDENTIALS_UNAVAILABLE') }
  }

  /** 目录可重建，损坏或代次不符不影响独立凭据，也不触发联网恢复。 */
  readCatalog(generation: string): unknown {
    try {
      const doc = this.readDocument(this.catalogFile)
      return doc?.clientId === ORCA.clientId && doc.generation === generation ? doc.catalog : undefined
    } catch { return undefined }
  }

  saveCatalog(generation: string, catalog: unknown): void {
    this.writeDocument(this.catalogFile, { clientId: ORCA.clientId, generation, catalog })
  }

  clearCatalog(): void {
    try {
      if (privateDirectory(this.directory, false)) fs.unlinkSync(this.catalogFile)
    } catch { /* 即使文件未能删除，旧代次也不能再次生效。 */ }
  }

  /** 刷新前的不可重放标记须先持久化；原子替换后若目录刷盘失败，重新读取实际文件。 */
  save(next: State): void {
    if (!validState(next)) throw orcaError('ORCA_CREDENTIALS_UNAVAILABLE')
    this.current = undefined
    this.writeDocument(this.file, { active: next.active, pending: next.pending })
    this.current = next
  }

  private writeDocument(file: string, fields: Record<string, unknown>): void {
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      if (!privateDirectory(this.directory, true)) throw new Error()
      const value = { version: 1, instanceId: this.instanceId, issuer: ORCA.issuer, ...fields }
      fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true })
      fs.renameSync(tmp, file)
      if (process.platform !== 'win32') {
        const parent = fs.openSync(this.directory, 'r')
        try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
      }
    } catch {
      try { fs.unlinkSync(tmp) } catch { /* 未创建或已替换。 */ }
      throw orcaError('ORCA_CREDENTIALS_UNAVAILABLE')
    }
  }
}
