import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGzip } from 'node:zlib'
import type { Readable } from 'node:stream'
import Database from 'better-sqlite3'
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator'
import {
  BACKUP_LIMITS,
  BACKUP_SCOPES,
  GATEWAY_ERROR_CODES,
  type BackupDatabaseManifestEntry,
  type BackupManifest,
  type BackupRestoreApplyInput,
  type BackupRestoreInspection,
  type BackupScopeSummary,
  type BackupStatusResponse,
  type BackupUploadChunkResponse,
  type BackupUploadInitResponse,
  type BackupWarning,
} from '@keiko/protocol/gateway'
import type { StoragePaths } from '../storage-path.js'
import type { SqliteGlobalStore } from '../database/sqlite-global-store.js'
import type { AgentStoreManager } from '../database/agent-store-manager.js'
import { resolveGatewayDrizzleDir } from '../app-root.js'
import { readKeikoVersion } from '../keiko-version.js'
import {
  createBackupContainerTransform,
  decryptBackupFile,
  normalizeOptionalBackupPassphrase,
} from './backup-crypto.js'
import { BackupTarWriter, extractBackupTarGz } from './backup-tar.js'
import { invalidBackupArchive, parseBackupManifest, parseBackupScopes } from './backup-manifest.js'
import { planScopedRestore, readScopedBackup, verifyScopedSkills, writeScopedBackup } from './backup-scoped.js'
import { managedFileBackupEntries, pinSessionFileBackup, skipDerivedSessionFiles, verifySessionFileBackup } from './backup-session-files.js'
import {
  BACKUP_RESTORE_DIR,
  PENDING_RESTORE_FILE,
  readLastBackupRestoreResult,
  readPendingBackupRestore,
  writeRuntimeJsonAtomic,
  type PendingBackupRestoreRecord,
} from './backup-apply.js'

const UPLOAD_TTL_MS = 15 * 60 * 1000
const STAGE_TTL_MS = 30 * 60 * 1000
const MAX_ACTIVE_UPLOADS = 2

interface UploadSession {
  uploadId: string
  fileName: string
  totalBytes: number
  chunkSize: number
  totalChunks: number
  directory: string
  filePath: string
  receivedChunks: Set<number>
  receivedBytes: number
  expiresAtMs: number
}

interface StagedRestoreSession {
  restoreId: string
  directory: string
  stagedDirectory: string
  inspection: BackupRestoreInspection
  manifestSha256?: string
  expiresAtMs: number
}

export interface BackupServiceDependencies {
  paths: StoragePaths
  globalStore: SqliteGlobalStore
  agentStores: AgentStoreManager
  userHome?: string
  runtimeMode: 'desktop' | 'service'
  backupTelemetry?: (destinationPath: string) => Promise<boolean>
}

export interface ExportBackupStreamResult {
  fileName: string
  stream: Readable
}

const migrationChains = new Map<'global' | 'agent' | 'telemetry', readonly MigrationMeta[]>()

/**
 * 全量与按项备份的导出及恢复协调服务。
 * 在线导出流式打包，发布全量归档前先获取 SQLite 快照。
 * 恢复先上传和预检，由下次启动持实例锁后应用。
 */
export class BackupService {
  private readonly uploads = new Map<string, UploadSession>()
  private readonly staged = new Map<string, StagedRestoreSession>()
  private readonly tempRoot: string
  private readonly restoreRoot: string
  private activeExport = false
  private activeInspect = false
  private lastApplyKey?: string

  constructor(private readonly deps: BackupServiceDependencies) {
    this.tempRoot = path.join(deps.paths.cachePath, 'backups')
    this.restoreRoot = path.join(deps.paths.runtimePath, BACKUP_RESTORE_DIR)
  }

  /** 查询待重启生效的恢复事务与最近一次启动期恢复结果。 */
  getStatus(): BackupStatusResponse {
    const pending = readPendingBackupRestore(this.deps.paths.runtimePath)
    return {
      runtimeMode: this.deps.runtimeMode,
      supportedScopes: BACKUP_SCOPES,
      pendingRestore: pending
        ? {
            restoreId: pending.restoreId,
            stagedAt: pending.stagedAt,
            appliedAt: pending.appliedAt,
            sourceVersion: pending.sourceVersion,
            sourceCreatedAt: pending.sourceCreatedAt,
            preserveGatewayToken: pending.preserveGatewayToken,
            counts: pending.counts,
            ...(pending.scopes ? { scopes: pending.scopes } : {}),
          }
        : null,
      lastResult: readLastBackupRestoreResult(this.deps.paths.runtimePath),
    }
  }

  /**
   * 创建在线备份流，省略范围时包括 SQLite 快照，提供口令时启用加密。
   * 口令校验、密钥派生与全量备份的 SQLite 快照在返回流前完成。
   */
  async createExportStream(passphrase?: unknown, signal?: AbortSignal, scopesInput?: unknown): Promise<ExportBackupStreamResult> {
    const scopes = scopesInput === undefined ? undefined : parseBackupScopes(scopesInput)
    const validPassphrase = normalizeOptionalBackupPassphrase(passphrase)
    if (this.activeExport) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_BUSY, '当前已有备份正在导出，请等待完成后重试')
    }
    this.activeExport = true
    const createdAt = new Date().toISOString()
    const tempDir = path.join(this.tempRoot, `export-${crypto.randomUUID()}`)
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.activeExport = false
      if (!scopes) fs.rmSync(tempDir, { recursive: true, force: true })
    }

    try {
      signal?.throwIfAborted()
      let vaultSnapshot: Buffer | undefined
      const sessionFiles: Awaited<ReturnType<typeof pinSessionFileBackup>> = []
      const dbSnapshots: Array<{
        archivePath: string
        tempPath: string
        role: 'global' | 'agent' | 'telemetry'
        agentId?: string
        userVersion: number
      }> = []

      if (!scopes) {
        fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 })
        // 紧邻读取 vault.json 与 SQLite 快照，缩短跨介质时间窗口。
        try {
          const vaultStat = fs.lstatSync(this.deps.paths.vaultConfigFilePath)
          if (vaultStat.isFile() && !vaultStat.isSymbolicLink()) {
            vaultSnapshot = fs.readFileSync(this.deps.paths.vaultConfigFilePath)
          }
        } catch {
          // 未初始化保险库时不存在 vault.json，跳过即可。
        }

        const globalTemp = path.join(tempDir, 'global.sqlite')
        await this.deps.globalStore.getDatabase().backup(globalTemp)
        dbSnapshots.push({
          archivePath: 'payload/data/keiko.sqlite',
          tempPath: globalTemp,
          role: 'global',
          userVersion: readSqliteUserVersion(globalTemp),
        })

        for (const agentDb of this.deps.agentStores.listDatabases()) {
          signal?.throwIfAborted()
          const agentTemp = path.join(tempDir, `agent-${agentDb.agentId}.sqlite`)
          await this.deps.agentStores.getDatabase(agentDb.agentId).backup(agentTemp)
          try {
            for (const file of await pinSessionFileBackup(this.deps.paths, agentDb.agentId, agentTemp, tempDir, signal)) sessionFiles.push(file)
          } catch (error) {
            signal?.throwIfAborted()
            throw Object.assign(backupError(GATEWAY_ERROR_CODES.BACKUP_FAILED, '无法核对会话文件和数据库快照，请重试备份'), { cause: error })
          }
          dbSnapshots.push({
            archivePath: `payload/agents/${agentDb.agentId}/agent.sqlite`,
            tempPath: agentTemp,
            role: 'agent',
            agentId: agentDb.agentId,
            userVersion: readSqliteUserVersion(agentTemp),
          })
        }

        if (this.deps.backupTelemetry) {
          const telemetryTemp = path.join(tempDir, 'telemetry.sqlite')
          try {
            const backedUp = await this.deps.backupTelemetry(telemetryTemp)
            if (backedUp && fs.existsSync(telemetryTemp)) {
              dbSnapshots.push({
                archivePath: 'payload/data/telemetry.sqlite',
                tempPath: telemetryTemp,
                role: 'telemetry',
                userVersion: readSqliteUserVersion(telemetryTemp),
              })
            }
          } catch {
            // 观测库降级或不可用不阻断主业务备份。
          }
        }
      }

      signal?.throwIfAborted()
      const containerTransform = await createBackupContainerTransform(validPassphrase, createdAt, scopes ? 2 : 1)
      if (signal?.aborted) {
        containerTransform.destroy()
        signal.throwIfAborted()
      }

      const gzip = createGzip({ level: 6 })
      gzip.pipe(containerTransform)
      gzip.on('error', (error) => containerTransform.destroy(error))
      const tarWriter = new BackupTarWriter(gzip)
      const onAbort = () => {
        gzip.destroy(new Error('Backup export aborted'))
        containerTransform.destroy(new Error('Backup export aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      // 流式写入归档，浏览器可在归档完成前开始下载。
      void (async () => {
        try {
          if (scopes) {
            const scoped = await writeScopedBackup(tarWriter, this.deps.paths, this.deps.globalStore, this.deps.userHome ?? os.homedir(), scopes, signal)
            await finishExport(tarWriter, createdAt, [], scoped, scopes)
            return
          }
          const dbManifest: BackupDatabaseManifestEntry[] = []
          const seenPaths = new Set<string>()

          if (vaultSnapshot) {
            await tarWriter.addBuffer('payload/config/vault.json', vaultSnapshot, 0o600, true)
            seenPaths.add('payload/config/vault.json')
          }

          for (const snapshot of dbSnapshots) {
            const entry = await tarWriter.addDiskFile(snapshot.archivePath, snapshot.tempPath, signal)
            if (entry) {
              seenPaths.add(snapshot.archivePath)
              dbManifest.push({
                path: snapshot.archivePath,
                role: snapshot.role,
                ...(snapshot.agentId ? { agentId: snapshot.agentId } : {}),
                userVersion: snapshot.userVersion,
                bytes: entry.bytes,
                sha256: entry.sha256,
              })
            }
          }

          // 顶层宿主配置文件
          for (const fileName of ['keiko.json', 'mcp.json']) {
            const diskPath = path.join(this.deps.paths.dataRoot, fileName)
            if (fs.existsSync(diskPath)) {
              const archivePath = `payload/${fileName}`
              await tarWriter.addDiskFile(archivePath, diskPath, signal)
              seenPaths.add(archivePath)
            }
          }

          // config/ 目录（排除临时文件与锁文件）
          await addDirectoryRecursive(tarWriter, this.deps.paths.configPath, 'payload/config', {
            seenPaths,
            signal,
            shouldSkip: (name) => isTransientName(name),
          })

          // data/pi/ 目录
          await addDirectoryRecursive(tarWriter, path.join(this.deps.paths.dataPath, 'pi'), 'payload/data/pi', {
            seenPaths,
            signal,
            shouldSkip: (name) => isTransientName(name),
          })

          for (const file of sessionFiles) {
            const entry = await tarWriter.addDiskFile(file.archivePath, file.tempPath, signal)
            if (entry?.sha256 !== file.sha256 || entry.bytes !== file.byteSize) {
              throw backupError(GATEWAY_ERROR_CODES.BACKUP_FAILED, '会话文件与数据库快照不一致，未生成完整备份')
            }
            seenPaths.add(file.archivePath)
          }

          // agents/ 目录（排除 SQLite 原文件、暂存、受管原件的实时目录及沙盒投影）
          await addDirectoryRecursive(tarWriter, this.deps.paths.agentsPath, 'payload/agents', {
            seenPaths,
            signal,
            shouldSkip: (name, archivePath) =>
              isTransientName(name) ||
              name === '.staging' ||
              skipDerivedSessionFiles(name, archivePath) ||
              name === 'agent.sqlite' ||
              name === 'agent.sqlite-wal' ||
              name === 'agent.sqlite-shm',
          })

          // extensions/ 目录（含包产物与扩展私有数据/凭据）
          await addDirectoryRecursive(tarWriter, this.deps.paths.extensionsPath, 'payload/extensions', {
            seenPaths,
            signal,
            shouldSkip: (name) => isTransientName(name),
          })

          // workspace/ 受管工作区目录
          await addDirectoryRecursive(tarWriter, path.join(this.deps.paths.dataRoot, 'workspace'), 'payload/workspace', {
            seenPaths,
            signal,
            shouldSkip: (name) => isTransientName(name),
          })

          // 外部全局 Skill（~/.agents/skills 与 ~/.agents/.skill-lock.json）
          const agentsHome = path.join(this.deps.userHome ?? os.homedir(), '.agents')
          const globalSkillsDir = path.join(agentsHome, 'skills')
          const globalSkillsLock = path.join(agentsHome, '.skill-lock.json')
          let includesGlobalSkills = false
          if (fs.existsSync(globalSkillsDir)) {
            await addDirectoryRecursive(tarWriter, globalSkillsDir, 'external/global-skills/skills', {
              seenPaths,
              signal,
              shouldSkip: (name) => isTransientName(name),
            })
            includesGlobalSkills = true
          }
          if (fs.existsSync(globalSkillsLock)) {
            await tarWriter.addDiskFile('external/global-skills/.skill-lock.json', globalSkillsLock, signal)
            includesGlobalSkills = true
          }

          const extensionIds = new Set<string>()
          for (const file of tarWriter.manifestFiles) {
            const match = /^payload\/extensions\/([^/]+)\//.exec(file.path)
            if (match?.[1]) extensionIds.add(match[1])
          }

          await finishExport(tarWriter, createdAt, dbManifest, {
            includesGlobalSkills,
            extensions: extensionIds.size,
            hasVault: Boolean(vaultSnapshot),
          })
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error))
          gzip.destroy(err)
          containerTransform.destroy(err)
        } finally {
          signal?.removeEventListener('abort', onAbort)
          release()
        }
      })()

      containerTransform.once('close', () => {
        if (!gzip.writableFinished) gzip.destroy(new Error('Backup export closed'))
      })
      // 消费方可能尚未订阅 error；保留原始流错误供下游读取。
      containerTransform.on('error', () => undefined)

      const stamp = createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-')
      return {
        fileName: `keiko-backup-${stamp}.keiko-backup`,
        stream: containerTransform,
      }
    } catch (error) {
      release()
      throw error
    }
  }

  /** 初始化恢复归档的分片上传会话；新上传自动清理已过期的历史临时会话。 */
  initUpload(fileName: string, totalBytes: number): BackupUploadInitResponse {
    this.cleanupExpired()
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
      throw backupError('INVALID_ARGUMENTS', '备份文件大小必须为正整数')
    }
    if (totalBytes > BACKUP_LIMITS.maxArchiveBytes) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, '备份文件超出最大允许体积（8 GiB）')
    }
    if (this.uploads.size >= MAX_ACTIVE_UPLOADS) {
      // 淘汰最旧的未完成会话，避免反复重试上传时阻塞。
      const oldest = [...this.uploads.values()].sort((a, b) => a.expiresAtMs - b.expiresAtMs)[0]
      if (oldest) this.removeUpload(oldest.uploadId)
    }

    const uploadId = crypto.randomUUID()
    const chunkSize = BACKUP_LIMITS.maxChunkRequestBytes
    const totalChunks = Math.ceil(totalBytes / chunkSize)
    const directory = path.join(this.tempRoot, `upload-${uploadId}`)
    const filePath = path.join(directory, 'archive.part')
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const fd = fs.openSync(filePath, 'wx', 0o600)
    fs.closeSync(fd)

    const expiresAtMs = Date.now() + UPLOAD_TTL_MS
    this.uploads.set(uploadId, {
      uploadId,
      fileName: fileName.slice(0, 200),
      totalBytes,
      chunkSize,
      totalChunks,
      directory,
      filePath,
      receivedChunks: new Set(),
      receivedBytes: 0,
      expiresAtMs,
    })

    return {
      uploadId,
      fileName: fileName.slice(0, 200),
      totalBytes,
      chunkSize,
      totalChunks,
      expiresAt: new Date(expiresAtMs).toISOString(),
    }
  }

  /** 按精确偏移将单个分片直接写入 `.part` 文件，无需二次合并。 */
  appendUploadChunk(uploadId: string, index: number, data: Buffer): BackupUploadChunkResponse {
    this.cleanupExpired()
    const session = this.uploads.get(uploadId)
    if (!session) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_SESSION_NOT_FOUND, '备份上传会话不存在或已过期')
    }
    if (!Number.isInteger(index) || index < 0 || index >= session.totalChunks) {
      throw backupError('INVALID_ARGUMENTS', '分片序号超出范围')
    }
    const offset = index * session.chunkSize
    const expectedLength = Math.min(session.chunkSize, session.totalBytes - offset)
    if (data.length !== expectedLength) {
      throw backupError('INVALID_ARGUMENTS', `分片 ${index} 大小不匹配，期望 ${expectedLength} 字节`)
    }

    const fd = fs.openSync(session.filePath, 'r+')
    try {
      fs.writeSync(fd, data, 0, data.length, offset)
    } finally {
      fs.closeSync(fd)
    }
    if (!session.receivedChunks.has(index)) {
      session.receivedChunks.add(index)
      session.receivedBytes += data.length
    }
    session.expiresAtMs = Date.now() + UPLOAD_TTL_MS

    return {
      uploadId,
      chunkIndex: index,
      receivedChunks: session.receivedChunks.size,
      totalChunks: session.totalChunks,
      receivedBytes: session.receivedBytes,
      totalBytes: session.totalBytes,
    }
  }

  /** 主动取消并清理上传会话。 */
  abortUpload(uploadId: string): void {
    this.removeUpload(uploadId)
  }

  /**
   * 流式解包至隔离暂存区并校验容器及文件。全量归档检查数据库和 Vault；
   * 按项归档检查范围、资源和目标冲突。
   * 仅预检成功时清理上传文件；若因缺少口令或口令错误失败，保留 uploadId 供直接重试。
   */
  async inspectRestore(uploadId: string, passphrase?: unknown, signal?: AbortSignal): Promise<BackupRestoreInspection> {
    this.cleanupExpired()
    if (this.activeInspect) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_BUSY, '正在预检其他备份，请稍后重试')
    }
    const upload = this.uploads.get(uploadId)
    if (!upload) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_SESSION_NOT_FOUND, '备份上传会话不存在或已过期')
    }
    if (upload.receivedChunks.size !== upload.totalChunks || upload.receivedBytes !== upload.totalBytes) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, '备份文件尚未上传完整')
    }

    this.activeInspect = true
    const restoreId = crypto.randomUUID()
    const restoreDir = path.join(this.restoreRoot, restoreId)
    const stagedDir = path.join(restoreDir, 'staged')

    try {
      // 新预检自动清理旧的未提交暂存目录（保留已生效 pending-restore.json 所引用的目录）。
      this.cleanupUnusedStagedDirectories()
      fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 })

      let extracted: Awaited<ReturnType<typeof extractBackupTarGz>> | undefined
      const header = await decryptBackupFile(
        upload.filePath,
        passphrase,
        async (plaintext) => {
          extracted = await extractBackupTarGz(plaintext, stagedDir, signal)
        },
        signal,
      )
      if (!extracted?.manifestRaw) {
        throw backupError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, '备份归档缺少 manifest.json')
      }

      const manifest = parseBackupManifest(extracted.manifestRaw)
      if (manifest.formatVersion !== header.formatVersion) throw invalidBackupArchive('容器与清单的备份版本不一致')
      verifyExtractedAgainstManifest(extracted.files, manifest)
      fs.writeFileSync(path.join(stagedDir, 'manifest.json'), extracted.manifestRaw, { mode: 0o600 })

      let scopeSummary: BackupScopeSummary | undefined
      let blockers: string[] = []
      let warnings: BackupWarning[]
      if (manifest.scopes) {
        const backup = readScopedBackup(stagedDir, manifest)
        await verifyScopedSkills(stagedDir, backup, signal)
        scopeSummary = planScopedRestore(this.deps.paths, this.deps.globalStore, this.deps.userHome ?? os.homedir(), backup).summary
        warnings = backupPlatformWarnings(manifest)
      } else {
        ({ blockers, warnings } = verifyStagedDatabasesAndVault(stagedDir, manifest))
      }
      const createdAt = new Date().toISOString()
      const expiresAtMs = Date.now() + STAGE_TTL_MS
      const inspection: BackupRestoreInspection = {
        restoreId,
        encrypted: header.encrypted,
        createdAt,
        expiresAt: new Date(expiresAtMs).toISOString(),
        manifest: {
          formatVersion: manifest.formatVersion,
          ...(manifest.scopes ? { scopes: manifest.scopes } : {}),
          keikoVersion: manifest.keikoVersion,
          sourcePlatform: manifest.sourcePlatform,
          sourceArch: manifest.sourceArch,
          createdAt: manifest.createdAt,
          includesGlobalSkills: manifest.includesGlobalSkills,
          counts: manifest.counts,
          warnings: manifest.warnings,
        },
        ...(scopeSummary ? { scopeSummary } : {}),
        canApply: blockers.length === 0,
        blockers,
        warnings,
        defaultPreserveGatewayToken: true,
      }

      this.staged.set(restoreId, {
        restoreId,
        directory: restoreDir,
        stagedDirectory: stagedDir,
        inspection,
        ...(manifest.scopes ? { manifestSha256: crypto.createHash('sha256').update(extracted.manifestRaw).digest('hex') } : {}),
        expiresAtMs,
      })
      // 解包校验完毕后立即清理上传原始加密文件，释放磁盘空间。
      this.removeUpload(uploadId)
      return inspection
    } catch (error) {
      fs.rmSync(restoreDir, { recursive: true, force: true })
      throw error
    } finally {
      this.activeInspect = false
    }
  }

  /** 确认提交待重启恢复；原子写入 runtime/pending-restore.json，不改动当前运行中的业务文件。 */
  applyRestore(restoreId: string, input: BackupRestoreApplyInput, idempotencyKey: string): BackupStatusResponse {
    this.cleanupExpired()
    if (!idempotencyKey || !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(idempotencyKey)) {
      throw backupError('MISSING_IDEMPOTENCY_KEY', '必须提供有效的 Idempotency-Key')
    }
    const existingPending = readPendingBackupRestore(this.deps.paths.runtimePath)
    if (existingPending && existingPending.restoreId === restoreId && this.lastApplyKey === idempotencyKey) {
      return this.getStatus()
    }
    const session = this.staged.get(restoreId)
    if (!session) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_SESSION_NOT_FOUND, '待恢复预检会话不存在或已过期，请重新上传预检')
    }
    if (!session.inspection.canApply) {
      throw backupError(
        GATEWAY_ERROR_CODES.BACKUP_VERSION_INCOMPATIBLE,
        session.inspection.blockers.join('；') || '当前备份未通过预检，无法应用恢复',
      )
    }

    const scopes = session.inspection.manifest.scopes
    const preserveGatewayToken = scopes ? true : input.preserveGatewayToken ?? true
    const record: PendingBackupRestoreRecord = {
      version: 1,
      restoreId,
      stagedDirectory: session.stagedDirectory,
      stagedAt: session.inspection.createdAt,
      appliedAt: new Date().toISOString(),
      sourceVersion: session.inspection.manifest.keikoVersion,
      sourceCreatedAt: session.inspection.manifest.createdAt,
      preserveGatewayToken,
      counts: session.inspection.manifest.counts,
      ...(scopes ? { scopes, manifestSha256: session.manifestSha256 } : {}),
    }
    writeRuntimeJsonAtomic(path.join(this.deps.paths.runtimePath, PENDING_RESTORE_FILE), record)
    this.lastApplyKey = idempotencyKey

    // 清理除本次提交外的所有其他旧暂存目录。
    for (const [id, item] of this.staged.entries()) {
      if (id !== restoreId) {
        this.staged.delete(id)
        fs.rmSync(item.directory, { recursive: true, force: true })
      }
    }
    return this.getStatus()
  }

  /** 撤销已提交但尚未重启生效的待恢复标记，并清理对应暂存目录。 */
  cancelPendingRestore(): BackupStatusResponse {
    const pending = readPendingBackupRestore(this.deps.paths.runtimePath)
    fs.rmSync(path.join(this.deps.paths.runtimePath, PENDING_RESTORE_FILE), { force: true })
    if (pending) {
      this.staged.delete(pending.restoreId)
      fs.rmSync(path.join(this.restoreRoot, pending.restoreId), { recursive: true, force: true })
    }
    this.lastApplyKey = undefined
    return this.getStatus()
  }

  /** 停机清理所有临时上传和未提交的暂存目录（保留已提交的 pending-restore）。 */
  stop(): void {
    for (const uploadId of [...this.uploads.keys()]) {
      this.removeUpload(uploadId)
    }
    this.cleanupUnusedStagedDirectories()
  }

  private removeUpload(uploadId: string): void {
    const session = this.uploads.get(uploadId)
    if (!session) return
    this.uploads.delete(uploadId)
    fs.rmSync(session.directory, { recursive: true, force: true })
  }

  private cleanupExpired(): void {
    const now = Date.now()
    for (const [id, session] of this.uploads.entries()) {
      if (session.expiresAtMs <= now) this.removeUpload(id)
    }
    const pendingId = readPendingBackupRestore(this.deps.paths.runtimePath)?.restoreId
    for (const [id, session] of this.staged.entries()) {
      if (id !== pendingId && session.expiresAtMs <= now) {
        this.staged.delete(id)
        fs.rmSync(session.directory, { recursive: true, force: true })
      }
    }
  }

  private cleanupUnusedStagedDirectories(): void {
    const pendingId = readPendingBackupRestore(this.deps.paths.runtimePath)?.restoreId
    for (const [id, session] of this.staged.entries()) {
      if (id !== pendingId) {
        this.staged.delete(id)
        fs.rmSync(session.directory, { recursive: true, force: true })
      }
    }
    if (!fs.existsSync(this.restoreRoot)) return
    for (const entry of fs.readdirSync(this.restoreRoot, { withFileTypes: true })) {
      if (entry.name !== pendingId) {
        fs.rmSync(path.join(this.restoreRoot, entry.name), { recursive: true, force: true })
      }
    }
  }
}

async function addDirectoryRecursive(
  writer: BackupTarWriter,
  diskRoot: string,
  archivePrefix: string,
  options: {
    seenPaths: Set<string>
    signal?: AbortSignal
    shouldSkip?: (name: string, archivePath: string) => boolean
  },
): Promise<void> {
  if (!fs.existsSync(diskRoot)) return
  let rootStat: fs.Stats
  try {
    rootStat = fs.lstatSync(diskRoot)
  } catch {
    return
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return

  const walk = async (currentDisk: string, currentArchive: string): Promise<void> => {
    options.signal?.throwIfAborted()
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(currentDisk, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      const nextArchive = `${currentArchive}/${entry.name}`
      if (options.shouldSkip?.(entry.name, nextArchive)) continue
      const nextDisk = path.join(currentDisk, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(nextDisk, nextArchive)
      } else if (entry.isFile() && !options.seenPaths.has(nextArchive)) {
        await writer.addDiskFile(nextArchive, nextDisk, options.signal)
        options.seenPaths.add(nextArchive)
      }
    }
  }
  await walk(diskRoot, archivePrefix)
}

function isTransientName(name: string): boolean {
  return name.includes('.tmp.') || name.endsWith('.lock') || name === '.DS_Store'
}

function readSqliteUserVersion(filePath: string): number {
  const db = new Database(filePath, { readonly: true })
  try {
    const value = db.pragma('user_version', { simple: true })
    return typeof value === 'number' ? value : 0
  } finally {
    db.close()
  }
}

async function finishExport(
  writer: BackupTarWriter, createdAt: string, databases: BackupDatabaseManifestEntry[],
  assets: { includesGlobalSkills: boolean; extensions: number; hasVault?: boolean; warnings?: BackupWarning[] },
  scopes?: BackupManifest['scopes'],
): Promise<void> {
  const manifest: BackupManifest = {
    format: 'keiko-backup',
    formatVersion: scopes ? 2 : 1,
    ...(scopes ? { scopes } : {}),
    keikoVersion: readKeikoVersion(),
    sourcePlatform: process.platform,
    sourceArch: process.arch,
    createdAt,
    includesGlobalSkills: assets.includesGlobalSkills,
    counts: {
      files: writer.manifestFiles.length,
      bytes: writer.manifestFiles.reduce((sum, item) => sum + item.bytes, 0),
      agents: databases.filter((item) => item.role === 'agent').length,
      extensions: assets.extensions,
      hasVault: assets.hasVault ?? false,
      hasTelemetry: databases.some((item) => item.role === 'telemetry'),
    },
    files: [...writer.manifestFiles],
    databases,
    warnings: [...writer.skippedWarnings, ...(assets.warnings ?? [])],
  }
  await writer.addBuffer('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'), 0o600, false)
  await writer.finish()
}

function verifyExtractedAgainstManifest(
  extractedFiles: Map<string, { bytes: number; mode: number; sha256: string }>,
  manifest: BackupManifest,
): void {
  if (extractedFiles.size !== manifest.files.length) {
    throw backupError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, '归档文件数量与清单不一致')
  }
  for (const expected of manifest.files) {
    const actual = extractedFiles.get(expected.path)
    if (!actual || actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256 ||
        (manifest.scopes && actual.mode !== expected.mode)) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, `归档文件完整性校验失败：${expected.path}`)
    }
  }
}

function backupPlatformWarnings(manifest: BackupManifest): BackupWarning[] {
  const warnings = [...manifest.warnings]
  if (manifest.sourcePlatform !== process.platform || manifest.sourceArch !== process.arch) {
    warnings.push({
      code: 'CROSS_PLATFORM_BACKUP',
      message: manifest.scopes
        ? '备份来源与当前系统平台或架构不同，请核对扩展原生依赖和 MCP 命令路径'
        : `备份来源为 ${manifest.sourcePlatform}/${manifest.sourceArch}，当前设备为 ${process.platform}/${process.arch}；外部项目路径和含原生二进制的扩展可能需要在恢复后调整`,
    })
  }
  return warnings
}

/** 3 项底线校验：SQLite 完整性与外键、迁移链防降级、Vault 密钥与密文成对检查。 */
function verifyStagedDatabasesAndVault(
  stagedDir: string,
  manifest: BackupManifest,
): { blockers: string[]; warnings: BackupWarning[] } {
  const blockers: string[] = []
  const warnings = backupPlatformWarnings(manifest)
  const managedFiles = managedFileBackupEntries(manifest.files)

  let hasGlobalDb = false
  for (const dbEntry of manifest.databases) {
    const dbPath = path.join(stagedDir, dbEntry.path)
    if (!fs.existsSync(dbPath)) {
      blockers.push(`缺少数据库文件：${dbEntry.path}`)
      continue
    }
    if (dbEntry.role === 'global') hasGlobalDb = true
    const chain = readMigrationChain(dbEntry.role)
    const db = new Database(dbPath, { readonly: true })
    try {
      const integrity = db.pragma('integrity_check', { simple: true })
      if (integrity !== 'ok') {
        blockers.push(`数据库完整性校验失败：${dbEntry.path}`)
        continue
      }
      const fkErrors = db.pragma('foreign_key_check') as unknown[]
      if (fkErrors.length > 0) {
        blockers.push(`数据库外键一致性校验失败：${dbEntry.path}`)
        continue
      }
      const userVersion = db.pragma('user_version', { simple: true })
      if (typeof userVersion !== 'number' || userVersion < 1) {
        blockers.push(`数据库结构版本无效：${dbEntry.path}`)
        continue
      }
      if (userVersion > chain.length) {
        throw backupError(
          GATEWAY_ERROR_CODES.BACKUP_VERSION_INCOMPATIBLE,
          `备份中的 ${dbEntry.role} 数据库版本（v${userVersion}）高于当前程序支持版本（v${chain.length}），请先升级 Keiko 再导入`,
        )
      }
      // 校验已应用迁移历史前缀与当前程序一致。
      const history = db.prepare('SELECT id, hash, created_at AS createdAt FROM __drizzle_migrations ORDER BY id').all() as {
        id: number
        hash: string
        createdAt: number
      }[]
      if (history.length !== userVersion) {
        blockers.push(`数据库迁移记录与版本号不一致：${dbEntry.path}`)
        continue
      }
      for (const [idx, row] of history.entries()) {
        const expected = chain[idx]!
        if (row.id !== idx + 1 || row.hash !== expected.hash || row.createdAt !== expected.folderMillis) {
          blockers.push(`数据库迁移历史与当前发行链不兼容：${dbEntry.path}`)
          break
        }
      }
      if (dbEntry.role === 'agent') {
        if (!dbEntry.agentId) throw new Error('Agent 备份缺少归属身份')
        verifySessionFileBackup(db, dbEntry.agentId, managedFiles)
      }
      // Vault 成对校验：全局库存在保险库密文时必须同时存在合法的 config/vault.json。
      if (dbEntry.role === 'global') {
        const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault_items'").get()
        if (table) {
          const count = (db.prepare('SELECT count(*) AS total FROM vault_items').get() as { total: number }).total
          if (count > 0) {
            const vaultFile = path.join(stagedDir, 'payload', 'config', 'vault.json')
            if (!isValidVaultConfigFile(vaultFile)) {
              blockers.push('备份中包含保险库加密记录，但缺少有效的 config/vault.json 密钥文件')
            }
          }
        }
      }
    } catch (error) {
      if ((error as { code?: string }).code === GATEWAY_ERROR_CODES.BACKUP_VERSION_INCOMPATIBLE) throw error
      blockers.push(`无法读取数据库 ${dbEntry.path}：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      db.close()
    }
  }

  if (managedFiles.size) blockers.push('备份包含未与同一数据库快照绑定的会话文件')
  if (!hasGlobalDb) {
    blockers.push('备份中缺少核心全局数据库 keiko.sqlite')
  }

  return { blockers, warnings }
}

function readMigrationChain(role: 'global' | 'agent' | 'telemetry'): readonly MigrationMeta[] {
  const cached = migrationChains.get(role)
  if (cached) return cached
  const migrations = readMigrationFiles({
    migrationsFolder: resolveGatewayDrizzleDir(role),
  })
  migrationChains.set(role, migrations)
  return migrations
}

function isValidVaultConfigFile(filePath: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
    return Boolean(
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.kdfSalt === 'string' &&
      typeof parsed.wrappedUvk === 'string' &&
      Buffer.from(parsed.kdfSalt, 'base64').length === 16 &&
      Buffer.from(parsed.wrappedUvk, 'base64').length >= 29,
    )
  } catch {
    return false
  }
}

function backupError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
