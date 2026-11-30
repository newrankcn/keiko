import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BackupManifest, BackupRestoreResultRecord, PendingBackupRestoreSummary } from '@keiko/protocol/gateway'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { KeikoStorageError, STORAGE_ERROR_CODES } from '@keiko/protocol'
import type { StorageInstanceLock } from '../instance-lock.js'
import type { StoragePaths } from '../storage-path.js'
import { GATEWAY_TOKEN_FILE_NAME } from '../gateway-credentials.js'

export const PENDING_RESTORE_FILE = 'pending-restore.json'
export const LAST_RESTORE_RESULT_FILE = 'last-restore-result.json'
export const BACKUP_RESTORE_DIR = 'backup-restore'
export const RESTORE_ROLLBACK_DIR = 'restore-rollback'

/** 落盘在 runtime/pending-restore.json 的待重启恢复意图。 */
export interface PendingBackupRestoreRecord extends PendingBackupRestoreSummary {
  version: 1
  stagedDirectory: string
}

interface SwapMove {
  target: string
  rollback?: string
}

/** 读取待重启恢复记录；缺失返回 null，损坏时返回 null 避免阻断正常状态查询。 */
export function readPendingBackupRestore(runtimePath: string): PendingBackupRestoreRecord | null {
  const file = path.join(runtimePath, PENDING_RESTORE_FILE)
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PendingBackupRestoreRecord>
    if (
      parsed?.version !== 1 ||
      typeof parsed.restoreId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(parsed.restoreId) ||
      typeof parsed.stagedDirectory !== 'string' ||
      typeof parsed.preserveGatewayToken !== 'boolean'
    ) {
      return null
    }
    return parsed as PendingBackupRestoreRecord
  } catch {
    return null
  }
}

/** 读取最近一次启动期恢复结果；缺失或不可读返回 null。 */
export function readLastBackupRestoreResult(runtimePath: string): BackupRestoreResultRecord | null {
  const file = path.join(runtimePath, LAST_RESTORE_RESULT_FILE)
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BackupRestoreResultRecord>
    if (parsed?.version !== 1 || (parsed.status !== 'succeeded' && parsed.status !== 'failed')) return null
    return parsed as BackupRestoreResultRecord
  } catch {
    return null
  }
}

/** 原子写入 runtime JSON 状态文件并收紧 0600 权限。 */
export function writeRuntimeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600)
    if (process.platform === 'win32' && fs.existsSync(filePath)) fs.rmSync(filePath, { force: true })
    fs.renameSync(tmp, filePath)
    if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/**
 * 启动期原子切换入口：必须在获取 StorageInstanceLock 之后、读取配置或打开任何数据库之前调用。
 * 切换前将现有资产移入 runtime/restore-rollback/<restoreId>/；任一步失败立即逆序回滚并保留原服务可用。
 */
export function applyPendingBackupRestore(paths: StoragePaths, lock: StorageInstanceLock): BackupRestoreResultRecord | null {
  if (!lock.acquired) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_LOCKED, '启动期恢复必须在持有存储实例锁后执行。')
  }
  const pendingFile = path.join(paths.runtimePath, PENDING_RESTORE_FILE)
  const pending = readPendingBackupRestore(paths.runtimePath)
  if (!pending) return null

  const expectedStaged = path.join(paths.runtimePath, BACKUP_RESTORE_DIR, pending.restoreId, 'staged')
  const rollbackRoot = path.join(paths.runtimePath, RESTORE_ROLLBACK_DIR, pending.restoreId)
  const appliedMoves: SwapMove[] = []
  let preservedTokenContent: string | undefined

  const recordResult = (result: BackupRestoreResultRecord): BackupRestoreResultRecord => {
    writeRuntimeJsonAtomic(path.join(paths.runtimePath, LAST_RESTORE_RESULT_FILE), result)
    fs.rmSync(pendingFile, { force: true })
    return result
  }

  try {
    if (path.resolve(pending.stagedDirectory) !== path.resolve(expectedStaged)) {
      throw restoreError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, '待恢复暂存目录路径与记录不一致')
    }
    assertRealDirectory(expectedStaged)
    const manifestPath = path.join(expectedStaged, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BackupManifest
    verifyStagedFiles(expectedStaged, manifest)

    // 若保留当前 Gateway Token，先读取现有文件内容，待 config 目录替换完毕后回写。
    const targetTokenPath = path.join(paths.configPath, GATEWAY_TOKEN_FILE_NAME)
    if (pending.preserveGatewayToken && fs.existsSync(targetTokenPath)) {
      const stat = fs.lstatSync(targetTokenPath)
      if (stat.isFile() && !stat.isSymbolicLink()) {
        preservedTokenContent = fs.readFileSync(targetTokenPath, 'utf8')
      }
    }

    fs.mkdirSync(rollbackRoot, { recursive: true, mode: 0o700 })
    const payloadDir = path.join(expectedStaged, 'payload')

    // 1. 顶层配置文件（keiko.json / mcp.json）
    for (const fileName of ['keiko.json', 'mcp.json']) {
      const src = path.join(payloadDir, fileName)
      const dst = path.join(paths.dataRoot, fileName)
      swapPath(src, dst, path.join(rollbackRoot, 'data-root', fileName), appliedMoves)
    }

    // 2. config/ 目录（含凭据、vault.json、identity、update.json）
    swapPath(
      path.join(payloadDir, 'config'),
      paths.configPath,
      path.join(rollbackRoot, 'data-root', 'config'),
      appliedMoves,
      true,
    )
    if (preservedTokenContent !== undefined) {
      fs.mkdirSync(paths.configPath, { recursive: true, mode: 0o700 })
      fs.writeFileSync(targetTokenPath, preservedTokenContent, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') fs.chmodSync(targetTokenPath, 0o600)
    }

    // 3. 全局 SQLite（支持自定义 DB_PATH）与 data/telemetry.sqlite、data/pi
    const stagedGlobalDb = path.join(payloadDir, 'data', 'keiko.sqlite')
    if (fs.existsSync(stagedGlobalDb)) {
      removeSidecars(paths.dbPath)
      fs.mkdirSync(path.dirname(paths.dbPath), { recursive: true, mode: 0o700 })
      swapPath(stagedGlobalDb, paths.dbPath, path.join(rollbackRoot, 'global-db', path.basename(paths.dbPath)), appliedMoves)
    }
    const telemetryTarget = path.join(paths.dataPath, 'telemetry.sqlite')
    removeSidecars(telemetryTarget)
    swapPath(
      path.join(payloadDir, 'data', 'telemetry.sqlite'),
      telemetryTarget,
      path.join(rollbackRoot, 'data-root', 'data', 'telemetry.sqlite'),
      appliedMoves,
    )
    swapPath(
      path.join(payloadDir, 'data', 'pi'),
      path.join(paths.dataPath, 'pi'),
      path.join(rollbackRoot, 'data-root', 'data', 'pi'),
      appliedMoves,
    )
    // 清理可重建的 skill-bundles 缓存，避免残留旧快照。
    fs.rmSync(path.join(paths.dataPath, 'skill-bundles'), { recursive: true, force: true })

    // 4. agents/、extensions/、workspace/ 目录
    for (const dirName of ['agents', 'extensions', 'workspace'] as const) {
      swapPath(
        path.join(payloadDir, dirName),
        path.join(paths.dataRoot, dirName),
        path.join(rollbackRoot, 'data-root', dirName),
        appliedMoves,
        dirName !== 'workspace',
      )
    }

    // 5. 外部全局 Skill（~/.agents/skills 与 ~/.agents/.skill-lock.json）
    const externalGlobalSkills = path.join(expectedStaged, 'external', 'global-skills')
    if (fs.existsSync(externalGlobalSkills)) {
      const agentsHome = path.join(os.homedir(), '.agents')
      fs.mkdirSync(agentsHome, { recursive: true, mode: 0o700 })
      const externalRollback = path.join(agentsHome, `.keiko-restore-rollback-${pending.restoreId}`)
      const srcSkillsDir = path.join(externalGlobalSkills, 'skills')
      const srcLockFile = path.join(externalGlobalSkills, '.skill-lock.json')
      if (fs.existsSync(srcSkillsDir)) {
        swapPath(srcSkillsDir, path.join(agentsHome, 'skills'), path.join(externalRollback, 'skills'), appliedMoves)
      }
      if (fs.existsSync(srcLockFile)) {
        swapPath(srcLockFile, path.join(agentsHome, '.skill-lock.json'), path.join(externalRollback, '.skill-lock.json'), appliedMoves)
      }
    }

    // 6. POSIX 平台收紧受管目录 0700、文件 0600/0700 权限，满足各凭据与数据库加载器的强校验。
    if (process.platform !== 'win32') {
      tightenPermissions(paths.dataRoot, new Set(['runtime', 'logs', 'cache', 'worktrees']))
      if (fs.existsSync(paths.dbPath)) fs.chmodSync(paths.dbPath, 0o600)
    }

    // 清理已完成应用的暂存目录，保留 rollbackRoot 供人工兜底。
    fs.rmSync(path.join(paths.runtimePath, BACKUP_RESTORE_DIR, pending.restoreId), { recursive: true, force: true })

    return recordResult({
      version: 1,
      restoreId: pending.restoreId,
      status: 'succeeded',
      appliedAt: new Date().toISOString(),
      sourceVersion: pending.sourceVersion,
      sourceCreatedAt: pending.sourceCreatedAt,
      preserveGatewayToken: pending.preserveGatewayToken,
      rollbackDirectory: rollbackRoot,
    })
  } catch (error) {
    // 任一步异常立即逆序回滚全部已替换路径，确保原实例数据完好。
    for (const move of [...appliedMoves].reverse()) {
      try {
        fs.rmSync(move.target, { recursive: true, force: true })
        if (move.rollback && fs.existsSync(move.rollback)) {
          movePath(move.rollback, move.target)
        }
      } catch {
        // 回滚尽力还原其余路径，保留首次失败诊断。
      }
    }
    const err = error as Error & { code?: string }
    return recordResult({
      version: 1,
      restoreId: pending.restoreId,
      status: 'failed',
      appliedAt: new Date().toISOString(),
      sourceVersion: pending.sourceVersion,
      sourceCreatedAt: pending.sourceCreatedAt,
      preserveGatewayToken: pending.preserveGatewayToken,
      rollbackDirectory: fs.existsSync(rollbackRoot) ? rollbackRoot : undefined,
      errorCode: err.code ?? GATEWAY_ERROR_CODES.BACKUP_FAILED,
      errorMessage: err.message || '启动期数据恢复切换失败，已自动回滚原数据',
    })
  }
}

/** 复核暂存目录中 manifest 登记的全部文件与 SHA-256，防止重启间隙被篡改或缺失。 */
function verifyStagedFiles(stagedDir: string, manifest: BackupManifest): void {
  if (!manifest || manifest.format !== 'keiko-backup' || manifest.formatVersion !== 1 || !Array.isArray(manifest.files)) {
    throw restoreError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, '待恢复清单格式无效')
  }
  for (const entry of manifest.files) {
    const target = path.join(stagedDir, entry.path)
    const stat = fs.lstatSync(target)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.bytes) {
      throw restoreError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, `待恢复文件缺失或大小变化：${entry.path}`)
    }
    const actual = sha256File(target)
    if (actual !== entry.sha256) {
      throw restoreError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, `待恢复文件校验失败：${entry.path}`)
    }
  }
}

/** 将现有 target 移入 rollback，再将 src 移入 target；若 src 不存在但 ensureEmptyDir=true 则重建空目录。 */
function swapPath(
  src: string,
  target: string,
  rollback: string,
  appliedMoves: SwapMove[],
  ensureEmptyDir = false,
): void {
  const hasSrc = fs.existsSync(src)
  const hasTarget = fs.existsSync(target)
  if (!hasSrc && !hasTarget) {
    if (ensureEmptyDir) fs.mkdirSync(target, { recursive: true, mode: 0o700 })
    return
  }
  let savedRollback: string | undefined
  if (hasTarget) {
    fs.mkdirSync(path.dirname(rollback), { recursive: true, mode: 0o700 })
    movePath(target, rollback)
    savedRollback = rollback
  }
  appliedMoves.push({ target, rollback: savedRollback })
  if (hasSrc) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    movePath(src, target)
  } else if (ensureEmptyDir) {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 })
  }
}

/** 优先同卷原子 rename；跨设备（EXDEV）时降级为安全复制后删除源。 */
function movePath(src: string, dst: string): void {
  try {
    fs.renameSync(src, dst)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: false })
    fs.rmSync(src, { recursive: true, force: true })
  }
}

function removeSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true })
  }
}

function tightenPermissions(rootDir: string, skipTopLevel: ReadonlySet<string>): void {
  const walk = (dir: string, depth: number): void => {
    fs.chmodSync(dir, 0o700)
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (depth === 0 && skipTopLevel.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile()) {
        const mode = fs.lstatSync(full).mode
        fs.chmodSync(full, (mode & 0o100) ? 0o700 : 0o600)
      }
    }
  }
  walk(rootDir, 0)
}

function assertRealDirectory(directory: string): void {
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw restoreError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, `待恢复暂存目录无效：${directory}`)
  }
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const buffer = Buffer.allocUnsafe(256 * 1024)
  try {
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function restoreError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
