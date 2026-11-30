import fs from 'node:fs'
import Database from 'better-sqlite3'
import {
  KeikoStorageError,
  STORAGE_ERROR_CODES,
  type StorageRole,
} from '@keiko/protocol'
import { migrateStorage } from './storage-initialization.js'

/** 调用方须持有实例锁；按角色打开磁盘库，完成版本迁移与结构校验后才交付连接。 */
export function openStorageConnection(
  filePath: string,
  role: StorageRole,
): Database.Database {
  if (filePath === ':memory:') {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_HOME_INVALID,
      'Agent storage layout requires a disk SQLite path.',
    )
  }
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
        `Storage database must be a regular file: ${filePath}`,
      )
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const descriptor = fs.openSync(filePath, 'wx', 0o600)
    fs.closeSync(descriptor)
  }

  secureStorageFile(filePath)
  let sqlite: Database.Database
  try {
    sqlite = new Database(filePath)
  } catch (error) {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_OPEN_FAILED,
      `Failed to open SQLite database at ${filePath}: ${String(error)}`,
    )
  }
  try {
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('synchronous = FULL')
    sqlite.pragma('foreign_keys = ON')
    sqlite.pragma('busy_timeout = 5000')
    secureStorageFile(filePath)
    migrateStorage(sqlite, role)
    // 建库完成后缩短等待预算，避免业务连接在 Node 主线程等待数秒。
    sqlite.pragma('busy_timeout = 50')
    secureStorageFile(filePath)
    return sqlite
  } catch (error) {
    sqlite.close()
    throw error
  }
}

/** 校验数据库及 sidecar 为普通文件；POSIX 下收紧权限，关闭连接时再次检查。 */
export function secureStorageFile(filePath: string): void {
  try {
    for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(candidate)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new KeikoStorageError(
          STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
          `Storage sidecar must be a regular file: ${candidate}`,
        )
      }
      if (process.platform !== 'win32') fs.chmodSync(candidate, 0o600)
    }
  } catch (error) {
    if (error instanceof KeikoStorageError) throw error
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_PERMISSION_DENIED,
      `Failed to set storage file permissions at ${filePath}: ${String(error)}`,
    )
  }
}
