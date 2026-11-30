import type Database from 'better-sqlite3'
import {
  KeikoStorageError,
  STORAGE_ERROR_CODES,
  normalizeAgentId,
} from '@keiko/protocol'
import {
  discoverAgentDatabases,
  prepareAgentStorageDirectories,
  type AgentStoragePaths,
  type StoragePaths,
} from '../storage-path.js'
import { openStorageConnection, secureStorageFile } from './storage-connection.js'

interface OpenAgentStore {
  sqlite: Database.Database
  paths: AgentStoragePaths
}

/** 打开磁盘发现的历史库，并为当前配置中的 Agent 补齐数据库。 */
export class AgentStoreManager {
  private readonly stores = new Map<string, OpenAgentStore>()
  private closed = false

  constructor(
    private readonly paths: StoragePaths,
    configuredAgentIds: readonly string[],
    private readonly excluded: Set<string> = new Set(),
  ) {
    try {
      for (const database of discoverAgentDatabases(paths, excluded)) this.openAgent(database.agentId)
      for (const suppliedId of configuredAgentIds) {
        const agentId = normalizeAgentId(suppliedId)
        if (!excluded.has(agentId) && !this.stores.has(agentId)) this.openAgent(agentId)
      }
    } catch (error) {
      try {
        this.close()
      } catch {
        // 保留首次打开失败的原因；close 已尝试释放全部已打开连接。
      }
      throw error
    }
  }

  /** 在线创建复用启动时的新库初始化与结构校验；已发现的历史库保留原连接。 */
  ensureAgent(agentId: string): void {
    if (this.closed) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR, 'Agent databases are closed.')
    }
    const normalized = normalizeAgentId(agentId)
    this.assertAvailable(normalized)
    if (!this.stores.has(normalized)) this.openAgent(normalized)
  }

  /** 返回已打开且结构校验通过的连接；配置和磁盘发现之外的 ID 拒绝访问。 */
  getDatabase(agentId: string): Database.Database {
    return this.getStore(agentId).sqlite
  }

  private getStore(agentId: string): OpenAgentStore {
    if (this.closed) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
        'Agent databases are closing or closed.',
      )
    }
    const normalized = normalizeAgentId(agentId)
    const store = this.stores.get(normalized)
    if (!store) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
        `Agent database is not open: ${normalized}`,
      )
    }
    return store
  }

  /** 列出全部已打开的数据库路径，包含已从配置移除的历史库。 */
  listDatabases(): readonly AgentStoragePaths[] {
    if (this.closed) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
        'Agent databases are closed; ownership cannot be verified.',
      )
    }
    return [...this.stores.values()].filter((store) => !this.excluded.has(store.paths.agentId)).map((store) => store.paths)
  }

  /** 删除门禁先隐藏目标库，既有定位器也必须重新检查；关闭失败保持隔离。 */
  block(agentId: string): void { this.excluded.add(normalizeAgentId(agentId)) }
  unblock(agentId: string): void { this.excluded.delete(normalizeAgentId(agentId)) }
  isOpen(agentId: string): boolean { return this.stores.has(normalizeAgentId(agentId)) }
  isBlocked(agentId: string): boolean { return this.excluded.has(normalizeAgentId(agentId)) }
  assertAvailable(agentId: string): void {
    if (this.isBlocked(agentId)) throw Object.assign(new Error('Agent 数据清理尚未完成'), { code: 'AGENT_DELETING' })
  }
  /** 单库关闭不影响其他 Agent；实际关闭后才从连接登记移除。 */
  closeAgent(agentId: string): void {
    const id = normalizeAgentId(agentId)
    this.block(id)
    const store = this.stores.get(id)
    if (!store) return
    if (store.sqlite.open) store.sqlite.close()
    secureStorageFile(store.paths.databasePath)
    this.stores.delete(id)
  }

  /** 禁止新访问并逐库释放连接；失败项保留，下次关闭继续处理。 */
  close(): void {
    this.closed = true
    let closeError: unknown
    for (const [agentId, store] of [...this.stores.entries()].reverse()) {
      try {
        if (store.sqlite.open) store.sqlite.close()
        secureStorageFile(store.paths.databasePath)
        this.stores.delete(agentId)
      } catch (error) {
        closeError ??= error
      }
    }
    if (closeError) throw closeError
  }

  /** 每个 Agent 独立应用同一迁移链；初始化、升级和结构校验通过后才登记连接。 */
  private openAgent(agentId: string): void {
    const resolved = prepareAgentStorageDirectories(this.paths, agentId)
    const sqlite = openStorageConnection(resolved.databasePath, 'agent')
    this.stores.set(resolved.agentId, { sqlite, paths: resolved })
  }
}
