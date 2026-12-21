import { validateExtensionRecord, type ExtensionRecord } from '@keiko/protocol/extension/host'
import { and, desc, eq, isNull, or } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type Database from 'better-sqlite3'
import {
  KeikoStorageError,
  STORAGE_ERROR_CODES,
  normalizeAgentId,
  type Project,
  type UpdateProjectInput,
  type ChannelAccount,
  type SyncChannelAccountRegistryInput,
} from '@keiko/protocol'
import type { StorageInstanceLock } from '../instance-lock.js'
import type { StoragePaths } from '../storage-path.js'
import { globalDatabaseSchema } from './storage-schema.js'
import { projects } from './schema.js'
import { openStorageConnection, secureStorageFile } from './storage-connection.js'
import { parsePositiveVersion, resourceVersionConflict } from '../../transport/http/concurrency.js'

type GlobalDatabase = BetterSQLite3Database<typeof globalDatabaseSchema>

/** 保存共享资源与扩展控制事实的全局连接；调用方必须先持有存储集合锁。 */
export class SqliteGlobalStore {
  /** 列出持久账号身份；Secret 与瞬时连接状态不从全局注册表读取。 */
  async listChannelAccounts(): Promise<readonly ChannelAccount[]> {
    const rows = this.sqlite.prepare('SELECT channel_type AS channelType, account_id AS accountId, status, created_at AS createdAt, retired_at AS retiredAt FROM channel_accounts ORDER BY channel_type, account_id').all() as Array<Record<string, unknown>>
    return rows.map((row) => {
      if (typeof row.channelType !== 'string' || !row.channelType || typeof row.accountId !== 'string' || !row.accountId ||
          !['active', 'disabled', 'retired'].includes(String(row.status)) || typeof row.createdAt !== 'string' ||
          !(row.retiredAt === null || typeof row.retiredAt === 'string') ||
          (row.status === 'retired') !== (row.retiredAt !== null)) {
        throw Object.assign(new Error('Channel account registry contains an invalid row'), { code: 'STORAGE_CONSISTENCY_ERROR' })
      }
      return { channelType: row.channelType, accountId: row.accountId, status: row.status as ChannelAccount['status'],
        createdAt: row.createdAt, retiredAt: row.retiredAt as string | null }
    })
  }

  /** 把当前配置、历史收件身份与全局注册表对齐；退役 ID 永不重新激活。 */
  syncChannelAccountRegistry(input: SyncChannelAccountRegistryInput): void {
    this.sqlite.transaction(() => {
      const configured = new Map<string, SyncChannelAccountRegistryInput['configured'][number]>()
      for (const account of input.configured) {
        const key = channelAccountKey(account.channelType, account.accountId)
        if (!account.channelType || !account.accountId || configured.has(key)) {
          throw Object.assign(new Error('Channel account configuration contains an invalid or duplicate identity'), { code: 'STORAGE_CONSISTENCY_ERROR' })
        }
        configured.set(key, account)
      }
      const existing = this.sqlite.prepare('SELECT channel_type AS channelType, account_id AS accountId, status FROM channel_accounts').all() as Array<{
        channelType: string; accountId: string; status: ChannelAccount['status']
      }>
      const known = new Set(existing.map((account) => channelAccountKey(account.channelType, account.accountId)))
      const update = this.sqlite.prepare('UPDATE channel_accounts SET status = ?, retired_at = ? WHERE channel_type = ? AND account_id = ?')
      const insert = this.sqlite.prepare('INSERT INTO channel_accounts (channel_type, account_id, status, created_at, retired_at) VALUES (?, ?, ?, ?, ?)')
      for (const account of existing) {
        const key = channelAccountKey(account.channelType, account.accountId)
        const desired = configured.get(key)
        if (!desired) {
          if (account.status !== 'retired') update.run('retired', input.updatedAt, account.channelType, account.accountId)
          continue
        }
        if (account.status === 'retired') {
          throw Object.assign(new Error('Retired channel account IDs cannot be reused'), { code: 'CHANNEL_ACCOUNT_ID_RETIRED' })
        }
        if (account.status !== desired.status) update.run(desired.status, null, account.channelType, account.accountId)
      }
      for (const account of configured.values()) {
        const key = channelAccountKey(account.channelType, account.accountId)
        if (!known.has(key)) insert.run(account.channelType, account.accountId, account.status, input.updatedAt, null)
      }
      for (const account of input.historical) {
        const key = channelAccountKey(account.channelType, account.accountId)
        if (!account.channelType || !account.accountId || known.has(key) || configured.has(key)) continue
        insert.run(account.channelType, account.accountId, 'retired', input.updatedAt, input.updatedAt)
        known.add(key)
      }
    }).immediate()
  }

  /** 已退役账号不能用原本地 ID 再创建；调用方须分配新账号 ID。 */
  assertChannelAccountAvailable(channelType: string, accountId: string): void {
    const row = this.sqlite.prepare('SELECT status FROM channel_accounts WHERE channel_type = ? AND account_id = ?')
      .get(channelType, accountId) as { status: string } | undefined
    if (row?.status === 'retired') {
      throw Object.assign(new Error('已退役的渠道账号 ID 不能复用，请创建新账号'), { code: 'CHANNEL_ACCOUNT_ID_RETIRED' })
    }
  }

  /** 按扩展 ID 读取安装事实；version 取自独立列，不由期望配置或运行实例推断。 */
  listExtensions(): ExtensionRecord[] {
    const rows = this.sqlite.prepare('SELECT extension_id AS extensionId, version, record FROM extensions ORDER BY extension_id').all() as {
      extensionId: string; version: string | null; record: string
    }[]
    return rows.map((row) => {
      const record: unknown = { ...JSON.parse(row.record), version: row.version }
      validateExtensionRecord(record)
      if (record.extensionId !== row.extensionId) {
        throw Object.assign(new Error('Extension record identity does not match its row'), { code: 'STORAGE_CONSISTENCY_ERROR' })
      }
      return record
    })
  }
  /** 安装版本与控制事实在同一语句提交；运行状态和配置切换不改写已安装版本。 */
  saveExtension(record: ExtensionRecord): void {
    validateExtensionRecord(record)
    const { version, ...control } = record
    this.sqlite.prepare(`
      INSERT INTO extensions (extension_id, record, version) VALUES (?, ?, ?)
      ON CONFLICT(extension_id) DO UPDATE SET record = excluded.record, version = excluded.version
    `).run(record.extensionId, JSON.stringify(control), version)
  }
  /** 仅在目录与配置删除收口后解除同名安装阻塞。 */
  deleteExtension(id: string): void { this.sqlite.prepare('DELETE FROM extensions WHERE extension_id = ?').run(id) }
  private readonly sqlite: Database.Database
  private readonly database: GlobalDatabase
  private closed = false

  constructor(private readonly paths: StoragePaths, lock: StorageInstanceLock) {
    if (!lock.acquired) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_LOCKED,
        'Global storage requires an acquired storage instance lock.',
      )
    }
    const sqlite = openStorageConnection(paths.dbPath, 'global')
    try {
      this.sqlite = sqlite
      this.database = drizzle(this.sqlite, { schema: globalDatabaseSchema })
    } catch (error) {
      try {
        if (sqlite.open) sqlite.close()
      } catch {
        // 保留装配失败的原始原因。
      }
      throw error
    }
  }

  /** 返回底层连接供渠道全局序号分配和宿主协调使用；不向 Runtime 暴露。 */
  getDatabase(): Database.Database {
    return this.sqlite
  }

  /** 保存项目资料；仅登记真实目录，不创建物理文件夹。 */
  async createProject(project: Project): Promise<Project> {
    const normalized = normalizeProjectFolders(project)
    this.database.insert(projects).values({
      id: normalized.id,
      name: normalized.name,
      description: normalized.description ?? null,
      directory: normalized.directory,
      additionalDirectories: normalized.additionalDirectories,
      agentId: normalized.agentId ?? null,
      createdAt: normalized.createdAt,
      updatedAt: normalized.updatedAt,
      version: 1,
    }).run()
    return { ...normalized, revision: '1' }
  }

  /** 查询项目；不存在时返回 null。 */
  async getProject(id: string): Promise<Project | null> {
    const row = this.database.select().from(projects)
      .where(eq(projects.id, id)).get()
    return row ? mapProject(row) : null
  }

  /** 按更新时间列出项目；指定 Agent 时包含共享项目。 */
  async listProjects(agentId?: string): Promise<readonly Project[]> {
    const normalized = agentId ? normalizeAgentId(agentId) : undefined
    return this.database.select().from(projects)
      .where(normalized ? or(
        isNull(projects.agentId), eq(projects.agentId, normalized),
      ) : undefined)
      .orderBy(desc(projects.updatedAt), desc(projects.id))
      .all().map(mapProject)
  }

  /** 仅合并提交字段并在事务内递增 version；携带 expectedRevision 时执行乐观锁校验。 */
  async updateProject(id: string, input: UpdateProjectInput, expectedRevision?: string): Promise<Project | null> {
    return this.sqlite.transaction(() => {
      const row = this.database.select().from(projects).where(eq(projects.id, id)).get()
      if (!row) return null
      if (expectedRevision !== undefined) {
        const expectedVersion = parsePositiveVersion(expectedRevision)
        if (expectedVersion === null || row.version !== expectedVersion) {
          throw resourceVersionConflict('项目已被其他操作修改，请刷新后重试', row.version)
        }
      }
      const current = mapProject(row)
      const nextVersion = row.version + 1
      const updated = { ...current, ...input, updatedAt: new Date().toISOString() }
      const normalized = normalizeProjectFolders({
        ...updated,
        description: updated.description ?? undefined,
        agentId: updated.agentId ?? undefined,
      })
      const result = this.database.update(projects).set({
        name: normalized.name,
        description: normalized.description ?? null,
        directory: normalized.directory,
        additionalDirectories: normalized.additionalDirectories,
        agentId: normalized.agentId ?? null,
        updatedAt: normalized.updatedAt,
        version: nextVersion,
      }).where(and(eq(projects.id, id), eq(projects.version, row.version))).run()
      if (result.changes === 0) {
        const latest = this.database.select().from(projects).where(eq(projects.id, id)).get()
        if (latest) throw resourceVersionConflict('项目已被其他操作修改，请刷新后重试', latest.version)
        return null
      }
      return { ...normalized, revision: String(nextVersion) }
    })()
  }

  /** 仅删除资料，返回是否存在记录；携带 expectedRevision 时先核验版本号。 */
  async deleteProject(id: string, expectedRevision?: string): Promise<boolean> {
    return this.sqlite.transaction(() => {
      const row = this.database.select().from(projects).where(eq(projects.id, id)).get()
      if (!row) return false
      if (expectedRevision !== undefined) {
        const expectedVersion = parsePositiveVersion(expectedRevision)
        if (expectedVersion === null || row.version !== expectedVersion) {
          throw resourceVersionConflict('项目已被其他操作修改，请刷新后重试', row.version)
        }
      }
      const result = this.database.delete(projects)
        .where(and(eq(projects.id, id), eq(projects.version, row.version)))
        .run()
      if (result.changes === 0) {
        const latest = this.database.select().from(projects).where(eq(projects.id, id)).get()
        if (latest) throw resourceVersionConflict('项目已被其他操作修改，请刷新后重试', latest.version)
        return false
      }
      return true
    })()
  }

  /** 连接释放与权限检查全部完成后才确认关闭，失败时允许重试。 */
  close(): void {
    if (this.closed) return
    if (this.sqlite.open) this.sqlite.close()
    secureStorageFile(this.paths.dbPath)
    this.closed = true
  }
}

function channelAccountKey(channelType: string, accountId: string): string { return JSON.stringify([channelType, accountId]) }

/** 将项目行映射为对外契约，可空字段统一省略，version 映射为不透明 revision。 */
function mapProject(row: typeof projects.$inferSelect): Project {
  return {
    id: row.id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    directory: row.directory,
    additionalDirectories: row.additionalDirectories,
    ...(row.agentId ? { agentId: row.agentId } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: String(row.version),
  }
}

/** 统一项目目录去重，切换主要文件夹时不在附加列表重复保存。 */
function normalizeProjectFolders(project: Project): Project & { additionalDirectories: readonly string[] } {
  return {
    ...project,
    ...(project.agentId ? { agentId: normalizeAgentId(project.agentId) } : {}),
    additionalDirectories: [...new Set(project.additionalDirectories ?? [])].filter((directory) => directory !== project.directory),
  }
}
