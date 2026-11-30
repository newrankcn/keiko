import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ExtensionLogger } from '@keiko/protocol/extension/host'
import { extensionError } from './extension-artifacts.js'
import { ensureDirectoryPermissions, type StoragePaths } from './storage-path.js'

/**
 * 0.2.x 兼容迁移完成标记文件名。
 * 计划在 0.3.x 移除本模块时停止写入，并在启动阶段清理既有实例遗留的该文件。
 */
export const LEGACY_EXTENSIONS_MIGRATION_MARKER = '.legacy-migrated-v1.json'

const MIGRATION_TEMP_PREFIX = '.migrate-tmp-'
const COPY_BUFFER_BYTES = 1024 * 1024

/** 旧扩展目录迁移执行结果摘要。 */
export interface LegacyExtensionMigrationSummary {
  status: 'already_migrated' | 'no_legacy_directory' | 'migrated'
  copiedExtensions: number
  copiedPackages: number
  copiedDataDirectories: number
  skippedExisting: number
}

/**
 * 0.2.x 兼容迁移逻辑（计划在 0.3.x 移除）：
 * 将旧位置 `<dataRoot>/data/extensions` 下的不可变安装树与扩展私有数据原子拷贝至 `<dataRoot>/extensions`。
 *
 * 约束与边界：
 * - 调用方必须已持有实例锁，并已通过 `runtime.process.reconcile()` 确认遗留扩展宿主退出；
 * - 全程对旧目录只读并保留旧目录不删除，便于异常回退；
 * - 新目录已有同名目标（含 `packages/<version>/<digest>` 与 `data/`）绝不覆盖；
 * - 拒绝符号链接与非常规文件；安装树额外拒绝硬链接并保留可执行位以保证摘要一致；
 * - 私有数据文件收紧为仅所有者可访问权限（`0600` / `0700`），满足密钥存储安全校验；
 * - 任一步骤失败会清理临时目录、不写入完成标记并抛出错误，避免半迁移状态下运行扩展。
 *
 * @param paths 当前实例解析后的存储路径集合
 * @param logger 扩展管理日志记录器
 * @returns 本次迁移状态与拷贝统计
 * @throws 当目录类型非法、存在非法链接或文件系统拷贝/落盘失败时抛出异常
 */
export function migrateLegacyExtensionsDirectory(
  paths: StoragePaths,
  logger: ExtensionLogger,
): LegacyExtensionMigrationSummary {
  const targetRoot = paths.extensionsPath
  const legacyRoot = path.join(paths.dataPath, 'extensions')

  ensureRealDirectory(targetRoot)
  const markerPath = path.join(targetRoot, LEGACY_EXTENSIONS_MIGRATION_MARKER)
  if (hasValidMigrationMarker(markerPath)) {
    return {
      status: 'already_migrated',
      copiedExtensions: 0,
      copiedPackages: 0,
      copiedDataDirectories: 0,
      skippedExisting: 0,
    }
  }

  let legacyStat: fs.Stats
  try {
    legacyStat = fs.lstatSync(legacyRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        status: 'no_legacy_directory',
        copiedExtensions: 0,
        copiedPackages: 0,
        copiedDataDirectories: 0,
        skippedExisting: 0,
      }
    }
    throw error
  }
  if (!legacyStat.isDirectory() || legacyStat.isSymbolicLink()) {
    throw extensionError('STORAGE_CONSISTENCY_ERROR', `旧扩展目录类型无效或为符号链接：${legacyRoot}`)
  }

  cleanupMigrationTempEntries(targetRoot)
  cleanupMarkerTempFiles(targetRoot)

  let copiedExtensions = 0
  let copiedPackages = 0
  let copiedDataDirectories = 0
  let skippedExisting = 0

  const entries = fs.readdirSync(legacyRoot, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const legacyExtensionDir = path.join(legacyRoot, entry.name)
    const entryStat = fs.lstatSync(legacyExtensionDir)
    if (entryStat.isSymbolicLink()) {
      throw extensionError('STORAGE_CONSISTENCY_ERROR', `旧扩展目录包含符号链接：${legacyExtensionDir}`)
    }
    if (!entryStat.isDirectory()) {
      logger.warn('extension.storage.migration.skipped_entry', { path: legacyExtensionDir, reason: 'not_directory' })
      continue
    }

    const targetExtensionDir = path.join(targetRoot, entry.name)
    let extensionCopied = false

    const legacyPackagesDir = path.join(legacyExtensionDir, 'packages')
    if (pathExistsByLstat(legacyPackagesDir)) {
      assertRealDirectory(legacyPackagesDir, '旧扩展安装目录')
      const versions = fs.readdirSync(legacyPackagesDir, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name))
      for (const versionEntry of versions) {
        if (versionEntry.name.startsWith('.') || versionEntry.name.includes('.tmp.')) continue
        const legacyVersionDir = path.join(legacyPackagesDir, versionEntry.name)
        const versionStat = fs.lstatSync(legacyVersionDir)
        if (versionStat.isSymbolicLink()) {
          throw extensionError('STORAGE_CONSISTENCY_ERROR', `旧扩展版本目录包含符号链接：${legacyVersionDir}`)
        }
        if (!versionStat.isDirectory()) continue

        const digests = fs.readdirSync(legacyVersionDir, { withFileTypes: true })
          .sort((left, right) => left.name.localeCompare(right.name))
        for (const digestEntry of digests) {
          if (digestEntry.name.startsWith('.') || digestEntry.name.includes('.tmp.')) continue
          const legacyDigestDir = path.join(legacyVersionDir, digestEntry.name)
          const digestStat = fs.lstatSync(legacyDigestDir)
          if (digestStat.isSymbolicLink()) {
            throw extensionError('STORAGE_CONSISTENCY_ERROR', `旧扩展产物目录包含符号链接：${legacyDigestDir}`)
          }
          if (!digestStat.isDirectory()) continue

          const targetVersionDir = path.join(targetExtensionDir, 'packages', versionEntry.name)
          const targetDigestDir = path.join(targetVersionDir, digestEntry.name)
          if (pathExistsByLstat(targetDigestDir)) {
            assertRealDirectory(targetDigestDir, '目标扩展产物目录')
            skippedExisting++
            continue
          }

          ensureRealDirectoryChain(targetRoot, targetVersionDir)
          cleanupMigrationTempEntries(targetVersionDir)
          copyDirectoryAtomically(legacyDigestDir, targetDigestDir, { rejectHardlinks: true })
          copiedPackages++
          extensionCopied = true
        }
      }
    }

    const legacyDataDir = path.join(legacyExtensionDir, 'data')
    if (pathExistsByLstat(legacyDataDir)) {
      assertRealDirectory(legacyDataDir, '旧扩展私有数据目录')
      const targetDataDir = path.join(targetExtensionDir, 'data')
      if (pathExistsByLstat(targetDataDir)) {
        assertRealDirectory(targetDataDir, '目标扩展私有数据目录')
        skippedExisting++
      } else {
        ensureRealDirectoryChain(targetRoot, targetExtensionDir)
        cleanupMigrationTempEntries(targetExtensionDir)
        copyDirectoryAtomically(legacyDataDir, targetDataDir, { rejectHardlinks: false })
        copiedDataDirectories++
        extensionCopied = true
      }
    }

    if (extensionCopied) copiedExtensions++
  }

  writeMigrationMarker(markerPath, {
    version: 1,
    source: 'data/extensions',
    migratedAt: new Date().toISOString(),
    copiedExtensions,
    copiedPackages,
    copiedDataDirectories,
    skippedExisting,
  })

  logger.info('extension.storage.migrated', {
    from: legacyRoot,
    to: targetRoot,
    copiedExtensions,
    copiedPackages,
    copiedDataDirectories,
    skippedExisting,
    legacyRetained: true,
  })

  return {
    status: 'migrated',
    copiedExtensions,
    copiedPackages,
    copiedDataDirectories,
    skippedExisting,
  }
}

function pathExistsByLstat(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function hasValidMigrationMarker(markerPath: string): boolean {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(markerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) {
    throw extensionError('STORAGE_CONSISTENCY_ERROR', `扩展目录迁移标记类型无效：${markerPath}`)
  }
  return true
}

function assertRealDirectory(directory: string, label: string): void {
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw extensionError('STORAGE_CONSISTENCY_ERROR', `${label}必须是真实目录：${directory}`)
  }
}

function ensureRealDirectory(directory: string): void {
  try {
    assertRealDirectory(directory, '扩展存储目录')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    fs.mkdirSync(directory, { mode: 0o700 })
  }
  ensureDirectoryPermissions(directory)
}

/** 从已校验的根路径逐段建立真实目录，确保中间目录不存在符号链接。 */
function ensureRealDirectoryChain(root: string, target: string): void {
  const relative = path.relative(root, target)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw extensionError('STORAGE_CONSISTENCY_ERROR', `目标路径越出扩展根目录：${target}`)
  }
  if (!relative) {
    ensureRealDirectory(root)
    return
  }
  let current = root
  for (const segment of relative.split(path.sep)) {
    if (!segment) continue
    current = path.join(current, segment)
    ensureRealDirectory(current)
  }
}

function cleanupMigrationTempEntries(directory: string): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (entry.name.startsWith(MIGRATION_TEMP_PREFIX)) {
      fs.rmSync(path.join(directory, entry.name), { recursive: true, force: true })
    }
  }
}

function cleanupMarkerTempFiles(directory: string): void {
  const prefix = `${LEGACY_EXTENSIONS_MIGRATION_MARKER}.tmp.`
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(prefix)) {
      fs.rmSync(path.join(directory, entry.name), { recursive: true, force: true })
    }
  }
}

/** 通过同父目录临时目录递归拷贝并原子重命名发布，避免留下半截目标目录。 */
function copyDirectoryAtomically(
  sourceDir: string,
  targetDir: string,
  options: { rejectHardlinks: boolean },
): void {
  const parentDir = path.dirname(targetDir)
  const tempDir = path.join(parentDir, `${MIGRATION_TEMP_PREFIX}${crypto.randomUUID()}`)
  const createdDirectories: string[] = [tempDir]
  fs.mkdirSync(tempDir, { mode: 0o700 })
  if (process.platform !== 'win32') fs.chmodSync(tempDir, 0o700)

  try {
    const copyTree = (src: string, dst: string): void => {
      const items = fs.readdirSync(src).sort((left, right) => left.localeCompare(right))
      for (const name of items) {
        const srcItem = path.join(src, name)
        const dstItem = path.join(dst, name)
        const stat = fs.lstatSync(srcItem)
        if (stat.isSymbolicLink()) {
          throw extensionError('STORAGE_CONSISTENCY_ERROR', `迁移源包含不允许的符号链接：${srcItem}`)
        }
        if (stat.isDirectory()) {
          fs.mkdirSync(dstItem, { mode: 0o700 })
          if (process.platform !== 'win32') fs.chmodSync(dstItem, 0o700)
          createdDirectories.push(dstItem)
          copyTree(srcItem, dstItem)
          continue
        }
        if (!stat.isFile()) {
          throw extensionError('STORAGE_CONSISTENCY_ERROR', `迁移源包含不允许的非常规文件：${srcItem}`)
        }
        if (options.rejectHardlinks && stat.nlink > 1) {
          throw extensionError('STORAGE_CONSISTENCY_ERROR', `扩展安装树不能包含硬链接：${srcItem}`)
        }
        const mode = (stat.mode & 0o111) ? 0o700 : 0o600
        copyRegularFile(srcItem, dstItem, mode)
      }
    }

    copyTree(sourceDir, tempDir)
    for (const directory of createdDirectories.sort((left, right) => right.length - left.length)) {
      fsyncDirectory(directory)
    }
    fs.renameSync(tempDir, targetDir)
    fsyncDirectory(parentDir)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

/** 分块创建独占新文件并刷盘，确保不产生硬链接且收紧 POSIX 权限。 */
function copyRegularFile(sourceFile: string, targetFile: string, mode: number): void {
  const srcFd = fs.openSync(sourceFile, 'r')
  try {
    const dstFd = fs.openSync(targetFile, 'wx', mode)
    try {
      const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES)
      let bytesRead = 0
      while ((bytesRead = fs.readSync(srcFd, buffer, 0, buffer.length, null)) > 0) {
        let offset = 0
        while (offset < bytesRead) {
          offset += fs.writeSync(dstFd, buffer, offset, bytesRead - offset)
        }
      }
      if (process.platform !== 'win32') fs.fchmodSync(dstFd, mode)
      fs.fsyncSync(dstFd)
    } finally {
      fs.closeSync(dstFd)
    }
  } finally {
    fs.closeSync(srcFd)
  }
}

function writeMigrationMarker(markerPath: string, payload: Record<string, unknown>): void {
  const tempPath = `${markerPath}.tmp.${crypto.randomUUID()}`
  const content = `${JSON.stringify(payload, null, 2)}\n`
  try {
    const fd = fs.openSync(tempPath, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, content, 'utf8')
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tempPath, markerPath)
    fsyncDirectory(path.dirname(markerPath))
  } finally {
    fs.rmSync(tempPath, { force: true })
  }
}

function fsyncDirectory(directory: string): void {
  if (process.platform === 'win32') return
  const fd = fs.openSync(directory, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}
