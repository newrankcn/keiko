import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator'
import { KeikoStorageError, STORAGE_ERROR_CODES, type StorageRole } from '@keiko/protocol'
import { TELEMETRY_FORMAT_VERSION } from '../telemetry/format.js'
import { assertStorageSchema, readStorageSchema } from './storage-schema-validation.js'

type DatabaseRole = StorageRole | 'telemetry'
interface MigrationChain {
  migrations: MigrationMeta[]
  schemas: ReadonlyMap<string, string>[]
}

// 与 Drizzle 的 hash/created_at 记录约定一致；连续 id 和 user_version 额外约束完整前缀。
const MIGRATION_TABLE_SQL = `CREATE TABLE __drizzle_migrations (
  id INTEGER PRIMARY KEY NOT NULL,
  hash TEXT NOT NULL,
  created_at NUMERIC NOT NULL
)`
const chains = new Map<DatabaseRole, MigrationChain>()

/**
 * 调用方须持有实例锁且连接不得处于事务中；新安装从首个 Kit 基线开始。
 * SQL、迁移记录、结构版本和结果校验在同一事务提交；失败回滚，不接管旧的无迁移记录数据库。
 */
export function migrateStorage(db: Database.Database, role: DatabaseRole): void {
  if (db.inTransaction) throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
    'Storage migrations require an idle connection.')
  try {
    const chain = readChain(role)
    // SQLite 重建被引用表时须在事务外关闭外键，避免 DROP TABLE 触发级联删除；提交前独立核验外键。
    db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        const objects = readStorageSchema(db)
        const hasHistory = objects.has('table:__drizzle_migrations')
        const history = hasHistory ? db.prepare('SELECT id, hash, created_at AS createdAt FROM __drizzle_migrations ORDER BY id').all() as {
          id: number; hash: string; createdAt: number
        }[] : []
        const version = db.pragma('user_version', { simple: true })
        if (version !== history.length || history.length > chain.migrations.length ||
            (!hasHistory && (objects.size !== 0 || version !== 0))) {
          throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_VERSION_UNSUPPORTED,
            `Unsupported ${role} database baseline or newer schema version; original data was retained.`)
        }
        for (const [index, record] of history.entries()) {
          const migration = chain.migrations[index]!
          if (record.id !== index + 1 || record.hash !== migration.hash || record.createdAt !== migration.folderMillis) {
            throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
              `Applied ${role} migration differs from the published history: ${index}`)
          }
        }
        const appliedMigrations = chain.migrations.length - history.length
        if (hasHistory) assertStorageSchema(db, chain.schemas[history.length]!)
        else db.exec(MIGRATION_TABLE_SQL)
        const insert = db.prepare('INSERT INTO __drizzle_migrations (id, hash, created_at) VALUES (?, ?, ?)')
        for (let index = history.length; index < chain.migrations.length; index++) {
          const migration = chain.migrations[index]!
          for (const sql of migration.sql) if (sql.trim()) db.exec(sql)
          insert.run(index + 1, migration.hash, migration.folderMillis)
        }
        if (appliedMigrations > 0) {
          db.pragma(`user_version = ${chain.migrations.length}`)
          assertStorageSchema(db, chain.schemas.at(-1)!)
        }
        assertIntegrity(db, role, appliedMigrations > 0)
      }).immediate()
    } finally {
      db.pragma('foreign_keys = ON')
    }
  } catch (error) {
    if (error instanceof KeikoStorageError) throw error
    throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_OPEN_FAILED,
      `Failed to migrate ${role} storage: ${String(error)}`)
  }
}

/** 每个角色只读一次已发布 SQL；内存库仅重放结构用于校验，不保存或读取用户业务数据。 */
function readChain(role: DatabaseRole): MigrationChain {
  const cached = chains.get(role)
  if (cached) return cached
  const migrations = readMigrationFiles({
    migrationsFolder: fileURLToPath(new URL(`../../../drizzle/${role}/`, import.meta.url)),
  })
  if (!migrations.length || migrations.some((migration, index) =>
    !Number.isSafeInteger(migration.folderMillis) || migration.folderMillis <= (migrations[index - 1]?.folderMillis ?? 0) ||
    !/^[a-f0-9]{64}$/.test(migration.hash) || !migration.sql.some((sql) => sql.trim()))) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
      `Invalid ${role} migration chain.`)
  }
  const reference = new Database(':memory:')
  const schemas: ReadonlyMap<string, string>[] = []
  try {
    reference.pragma('foreign_keys = OFF')
    reference.transaction(() => {
      reference.exec(MIGRATION_TABLE_SQL)
      schemas.push(readStorageSchema(reference))
      for (const migration of migrations) {
        for (const sql of migration.sql) if (sql.trim()) reference.exec(sql)
        schemas.push(readStorageSchema(reference))
      }
    })()
  } finally {
    reference.close()
  }
  const chain = { migrations, schemas }
  chains.set(role, chain)
  return chain
}

/**
 * 提交迁移前核验库内引用与完整性；观测正文格式独立于 SQL 结构版本。
 * 观测库在无新迁移的常规重启时改用 quick_check，避免大库全量扫描导致启动超时。
 */
function assertIntegrity(db: Database.Database, role: DatabaseRole, migrated: boolean): void {
  const checkPragma = role === 'telemetry' && !migrated ? 'quick_check' : 'integrity_check'
  const needsForeignKeyCheck = role !== 'telemetry' || migrated
  if (db.pragma(checkPragma, { simple: true }) !== 'ok' || (needsForeignKeyCheck && (db.pragma('foreign_key_check') as unknown[]).length)) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
      'Database integrity or foreign key validation failed.')
  }
  if (role === 'telemetry') {
    const metadata = db.prepare('SELECT singleton, format_version AS version FROM telemetry_metadata').all() as {
      singleton: number; version: number
    }[]
    if (metadata.length !== 1 || metadata[0]!.singleton !== 1 || metadata[0]!.version !== TELEMETRY_FORMAT_VERSION) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR, 'Telemetry payload format is invalid.')
    }
  }
}
