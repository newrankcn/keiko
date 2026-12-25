import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BackupScopeSummary } from '@keiko/protocol/gateway'
import { SqliteGlobalStore } from '../database/sqlite-global-store.js'
import type { StorageInstanceLock } from '../instance-lock.js'
import { SettingsManager } from '../settings-manager.js'
import type { StoragePaths } from '../storage-path.js'
import { encodeScopedJson, planScopedRestore, scopedAssetPaths, skillPaths } from './backup-scoped.js'
import type { readScopedBackup } from './backup-scoped.js'

/** 持有实例锁时复核冲突并恢复所选资产。SQLite 提交失败时撤销已写入的文件。 */
export function applyScopedBackup(
  paths: StoragePaths, lock: StorageInstanceLock, staged: string, rollback: string, userHome: string,
  backup: ReturnType<typeof readScopedBackup>,
): BackupScopeSummary {
  const undo: (() => void)[] = []
  const createdDirs: string[] = []
  const store = backup.extensions.size ? new SqliteGlobalStore(paths, lock) : undefined
  const apply = (): BackupScopeSummary => {
    const plan = planScopedRestore(paths, store, userHome, backup)
    if (store) {
      for (const record of plan.extensions) {
        const id = record.extensionId
        installDirectory(scopedAssetPaths(staged, 'extensions', id), path.join(paths.extensionsPath, encodeURIComponent(id)))
        store.saveExtension(record)
      }
    }
    if (plan.skillNames.length) {
      const { root, lock: lockPath } = skillPaths(userHome)
      for (const name of plan.skillNames) installDirectory(scopedAssetPaths(staged, 'skills', name), path.join(root, name))
      if (plan.skillLock) replaceJson(lockPath, '.skill-lock.json', plan.skillLock)
    }
    if (plan.settings) {
      const settings = new SettingsManager(paths.settingsFilePath).prepareSettingsFile(plan.settings)
      replaceJson(paths.settingsFilePath, 'keiko.json', settings)
    }
    if (plan.mcp) replaceJson(paths.mcpConfigFilePath, 'mcp.json', plan.mcp)
    return plan.summary
  }

  function ensureDirectory(target: string): void {
    const existing = fs.lstatSync(target, { throwIfNoEntry: false })
    if (existing) {
      if (!existing.isDirectory()) throw new Error('按项恢复目标不是实际目录')
      return
    }
    ensureDirectory(path.dirname(target))
    fs.mkdirSync(target, { mode: 0o700 })
    createdDirs.push(target)
  }

  function installDirectory(source: string, target: string): void {
    ensureDirectory(path.dirname(target))
    const temporary = temporarySibling(target)
    try {
      fs.cpSync(source, temporary, { recursive: true, force: false, errorOnExist: true })
      if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error('按项恢复的目标目录已存在')
      fs.renameSync(temporary, target)
      undo.push(() => fs.rmSync(target, { recursive: true, force: true }))
    } finally {
      if (fs.existsSync(temporary)) fs.rmSync(temporary, { recursive: true, force: true })
    }
  }

  function replaceJson(target: string, name: string, value: unknown): void {
    const original = fs.lstatSync(target, { throwIfNoEntry: false })
    const saved = path.join(rollback, name)
    if (original) {
      if (!original.isFile()) throw new Error('按项恢复目标不是常规文件')
      fs.mkdirSync(rollback, { recursive: true, mode: 0o700 })
      fs.writeFileSync(saved, fs.readFileSync(target), { flag: 'wx', mode: 0o600 })
    }
    replaceFile(target, encodeScopedJson(value), 0o600)
    undo.push(() => {
      if (original) replaceFile(target, fs.readFileSync(saved), original.mode & 0o777)
      else fs.rmSync(target, { force: true })
    })
  }

  try {
    // 先落盘文件，再提交安装事实。事务内复核目标 ID，避免把恢复变成覆盖写入。
    return store ? store.getDatabase().transaction(apply).immediate() : apply()
  } catch (error) {
    let rollbackFailed = false
    for (const revert of undo.reverse()) {
      try { revert() }
      catch { rollbackFailed = true }
    }
    for (const directory of createdDirs.reverse()) {
      try { fs.rmdirSync(directory) }
      catch { /* 已有其他内容的目录应保留。 */ }
    }
    if (rollbackFailed) {
      throw Object.assign(new Error('按项恢复回滚未完成，请检查原配置备份与目标目录'), { code: 'BACKUP_FAILED' })
    }
    throw error
  } finally {
    // 连接已按存储入口初始化。事务提交后关闭只释放连接，不再执行可能失败的额外权限变更。
    store?.getDatabase().close()
  }
}

function temporarySibling(target: string): string {
  return path.join(path.dirname(target), '.keiko-restore-' + crypto.randomUUID())
}

function replaceFile(target: string, content: Buffer, mode: number): void {
  const temporary = temporarySibling(target)
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx', mode, flush: true })
    if (process.platform !== 'win32') fs.chmodSync(temporary, mode)
    fs.renameSync(temporary, target)
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true })
  }
}
