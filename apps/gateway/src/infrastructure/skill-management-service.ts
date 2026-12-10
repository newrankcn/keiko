import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SKILL_UPLOAD_LIMITS,
  normalizeAgentId,
  type AgentLocalSkillListResponse,
  type GlobalSkillListResponse,
  type ManagedSkillItem,
  type SkillDetailResponse,
  type SkillDiagnostic,
  type SkillInstallCommitInput,
  type SkillInstallCommitItemResult,
  type SkillInstallCommitResponse,
  type SkillInstallStageResponse,
  type SkillInstallTarget,
  type SkillLockEntry,
  type SkillLockSourceType,
  type SkillManagementPort,
  type SkillSource,
  type SkillStageCandidate,
  type SkillUploadInitResponse,
} from '@keiko/protocol'
import {
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  MAX_CANDIDATES,
  MAX_ENTRY_BYTES,
  MAX_SCAN_DEPTH,
  MAX_SCAN_ENTRIES,
  SKILL_NAME_PATTERN,
  assertNoSymlinkPath,
  canonicalizeHostPath,
  collectPackageFiles,
  computeSkillFilesHash,
  decodeUtf8,
  parseSkillDocument,
  resolveBuiltinSkillsRoot,
  type SkillPackageFile,
} from './agent-skill-store.js'
import { unpackSkillPayloadToDirectory } from './skill-archive.js'
import { stageSkillFromHttpUrl } from './skill-http-source.js'

const STAGE_TTL_MS = 15 * 60 * 1000
const UPLOAD_TTL_MS = 15 * 60 * 1000
const MAX_ACTIVE_STAGES = 32
const MAX_ACTIVE_UPLOADS = 16

interface SkillLockDocument {
  version: 2
  skills: Record<string, SkillLockEntry>
}

interface ScannedPackage {
  packageRoot: string
  relativeDir: string
  name?: string
  description?: string
  explicitOnly: boolean
  files: SkillPackageFile[]
  totalBytes: number
  computedHash: string
  valid: boolean
  diagnostics: SkillDiagnostic[]
}

interface ActiveStageRecord {
  stageId: string
  directory: string
  expiresAtMs: number
  sourceType: SkillLockSourceType
  sourceLabel: string
  sourceUrl?: string
  ref?: string
  candidates: Map<string, ScannedPackage>
  response: SkillInstallStageResponse
}

interface ActiveUploadRecord {
  uploadId: string
  fileName: string
  totalBytes: number
  chunkSize: number
  totalChunks: number
  directory: string
  receivedChunks: Map<number, number>
  receivedBytes: number
  expiresAtMs: number
}

export interface SkillManagementServiceOptions {
  dataRoot: string
  cachePath: string
  userHome?: string
  hasAgent: (agentId: string) => boolean
  enterAgentOperation?: (agentId: string) => () => void
}

function managementError(code: string, message: string, diagnostics?: readonly SkillDiagnostic[]): Error & { code: string; diagnostics?: readonly SkillDiagnostic[] } {
  return Object.assign(new Error(message), { code, ...(diagnostics ? { diagnostics } : {}) })
}

/**
 * Keiko 技能安装与管理服务（复刻 npx skills 4 步流，强制 --copy 实体落盘）。
 * 全局落盘至 ~/.agents/skills（锁文件 ~/.agents/.skill-lock.json），
 * Agent 专属落盘至 <dataRoot>/agents/<agentId>/skills（锁文件 skills-lock.json）。
 */
export class SkillManagementService implements SkillManagementPort {
  private readonly dataRoot: string
  private readonly cacheRoot: string
  private readonly stagingRoot: string
  private readonly uploadsRoot: string
  private readonly userHome: string
  private readonly hasAgent: (agentId: string) => boolean
  private readonly enterAgentOperation?: (agentId: string) => () => void
  private readonly stages = new Map<string, ActiveStageRecord>()
  private readonly uploads = new Map<string, ActiveUploadRecord>()
  private readonly targetLocks = new Map<string, Promise<unknown>>()

  constructor(options: SkillManagementServiceOptions) {
    this.dataRoot = canonicalizeHostPath(options.dataRoot)
    this.cacheRoot = path.join(canonicalizeHostPath(options.cachePath), 'skills')
    this.stagingRoot = path.join(this.cacheRoot, 'staging')
    this.uploadsRoot = path.join(this.cacheRoot, 'uploads')
    this.userHome = canonicalizeHostPath(options.userHome ?? os.homedir())
    this.hasAgent = options.hasAgent
    this.enterAgentOperation = options.enterAgentOperation
    this.cleanupLeftoverCacheSync()
  }

  /** 启动时清理上次进程遗留的暂存与分片缓存目录，不触碰任何已安装技能。 */
  private cleanupLeftoverCacheSync(): void {
    for (const dir of [this.stagingRoot, this.uploadsRoot]) {
      try {
        fsSync.rmSync(dir, { recursive: true, force: true })
      } catch {
        // 清理失败不影响服务启动，后续使用前仍会按需创建。
      }
    }
  }

  private globalSkillsRoot(): string {
    return path.join(this.userHome, '.agents', 'skills')
  }

  private globalLockFile(): string {
    return path.join(this.userHome, '.agents', '.skill-lock.json')
  }

  private agentSkillsRoot(agentId: string): string {
    const normalized = normalizeAgentId(agentId)
    return path.join(this.dataRoot, 'agents', normalized, 'skills')
  }

  private agentLockFile(agentId: string): string {
    const normalized = normalizeAgentId(agentId)
    return path.join(this.dataRoot, 'agents', normalized, 'skills-lock.json')
  }

  private assertAgentExists(rawAgentId: string): string {
    const agentId = normalizeAgentId(rawAgentId)
    if (!this.hasAgent(agentId)) {
      throw managementError('AGENT_NOT_FOUND', `Agent 不存在：${agentId}`)
    }
    return agentId
  }

  private async withTargetLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.targetLocks.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(work)
    const tail = current.finally(() => {
      if (this.targetLocks.get(key) === tail) this.targetLocks.delete(key)
    })
    this.targetLocks.set(key, tail)
    return current
  }

  private async sweepExpired(): Promise<void> {
    const now = Date.now()
    for (const [id, stage] of this.stages) {
      if (stage.expiresAtMs <= now) {
        this.stages.delete(id)
        await fs.rm(stage.directory, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    for (const [id, upload] of this.uploads) {
      if (upload.expiresAtMs <= now) {
        this.uploads.delete(id)
        await fs.rm(upload.directory, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  async listGlobal(): Promise<GlobalSkillListResponse> {
    const [userScan, builtinScan, lock] = await Promise.all([
      scanSkillsDirectory(this.globalSkillsRoot(), 'user'),
      scanSkillsDirectory(resolveBuiltinSkillsRoot(), 'builtin'),
      readLockFile(this.globalLockFile()),
    ])

    const userNames = new Set(userScan.validPackages.map((item) => item.name!))
    const skills: ManagedSkillItem[] = []

    for (const pkg of userScan.validPackages) {
      const name = pkg.name!
      skills.push({
        name,
        description: pkg.description!,
        source: 'user',
        scope: 'global',
        explicitOnly: pkg.explicitOnly,
        writable: true,
        fileCount: pkg.files.length,
        totalBytes: pkg.totalBytes,
        computedHash: pkg.computedHash,
        ...(lock.skills[name] ? { lock: lock.skills[name] } : {}),
      })
    }

    for (const pkg of builtinScan.validPackages) {
      const name = pkg.name!
      skills.push({
        name,
        description: pkg.description!,
        source: 'builtin',
        scope: 'global',
        explicitOnly: pkg.explicitOnly,
        writable: false,
        fileCount: pkg.files.length,
        totalBytes: pkg.totalBytes,
        computedHash: pkg.computedHash,
        ...(userNames.has(name) ? { overriddenBy: 'user' as const } : {}),
      })
    }

    skills.sort((a, b) => a.name.localeCompare(b.name) || (a.source === 'user' ? -1 : 1))
    return {
      skills,
      diagnostics: [...userScan.diagnostics, ...builtinScan.diagnostics],
    }
  }

  async listAgentLocal(rawAgentId: string): Promise<AgentLocalSkillListResponse> {
    const agentId = this.assertAgentExists(rawAgentId)
    const [agentScan, lock] = await Promise.all([
      scanSkillsDirectory(this.agentSkillsRoot(agentId), 'agent'),
      readLockFile(this.agentLockFile(agentId)),
    ])

    const skills: ManagedSkillItem[] = agentScan.validPackages
      .map((pkg) => {
        const name = pkg.name!
        return {
          name,
          description: pkg.description!,
          source: 'agent' as const,
          scope: 'agent' as const,
          explicitOnly: pkg.explicitOnly,
          writable: true,
          fileCount: pkg.files.length,
          totalBytes: pkg.totalBytes,
          computedHash: pkg.computedHash,
          ...(lock.skills[name] ? { lock: lock.skills[name] } : {}),
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))

    return {
      agentId,
      skills,
      diagnostics: agentScan.diagnostics,
    }
  }

  async getDetail(
    target: SkillInstallTarget,
    rawName: string,
    requestedSource?: Extract<SkillSource, 'agent' | 'user' | 'builtin'>,
  ): Promise<SkillDetailResponse> {
    const name = validateSkillNameParam(rawName)
    if (target.scope === 'global') {
      const wantBuiltin = requestedSource === 'builtin'
      const [userScan, builtinScan, lock] = await Promise.all([
        wantBuiltin ? Promise.resolve(null) : scanSkillsDirectory(this.globalSkillsRoot(), 'user'),
        !requestedSource || wantBuiltin ? scanSkillsDirectory(resolveBuiltinSkillsRoot(), 'builtin') : Promise.resolve(null),
        readLockFile(this.globalLockFile()),
      ])

      const userPkg = userScan?.validPackages.find((item) => item.name === name)
      if (userPkg && !wantBuiltin) {
        return buildSkillDetailResponse(userPkg, 'user', 'global', true, lock.skills[name])
      }
      const builtinPkg = builtinScan?.validPackages.find((item) => item.name === name)
      if (builtinPkg) {
        const overriddenBy = (await scanSkillsDirectory(this.globalSkillsRoot(), 'user')).validPackages.some((item) => item.name === name)
          ? ('user' as const)
          : undefined
        return buildSkillDetailResponse(builtinPkg, 'builtin', 'global', false, undefined, overriddenBy)
      }
      throw managementError('SKILL_NOT_FOUND', `全局技能不存在：${name}`)
    }

    const agentId = this.assertAgentExists(target.agentId)
    const [agentScan, lock] = await Promise.all([
      scanSkillsDirectory(this.agentSkillsRoot(agentId), 'agent'),
      readLockFile(this.agentLockFile(agentId)),
    ])
    const agentPkg = agentScan.validPackages.find((item) => item.name === name)
    if (!agentPkg) {
      throw managementError('SKILL_NOT_FOUND', `Agent ${agentId} 未安装技能：${name}`)
    }
    return buildSkillDetailResponse(agentPkg, 'agent', 'agent', true, lock.skills[name])
  }

  async remove(target: SkillInstallTarget, rawName: string): Promise<void> {
    const name = validateSkillNameParam(rawName)
    if (target.scope === 'global') {
      await this.withTargetLock('global', async () => {
        const root = this.globalSkillsRoot()
        const scan = await scanSkillsDirectory(root, 'user')
        const pkg = scan.validPackages.find((item) => item.name === name)
        if (!pkg) {
          const builtin = await scanSkillsDirectory(resolveBuiltinSkillsRoot(), 'builtin')
          if (builtin.validPackages.some((item) => item.name === name)) {
            throw managementError('SKILL_READ_ONLY', `内置技能不可卸载：${name}`)
          }
          throw managementError('SKILL_NOT_FOUND', `全局技能不存在：${name}`)
        }
        await removeSkillPackageSafely(root, pkg.packageRoot)
        await removeLockEntry(this.globalLockFile(), name)
      })
      return
    }

    const agentId = this.assertAgentExists(target.agentId)
    const release = this.enterAgentOperation?.(agentId)
    try {
      await this.withTargetLock(`agent:${agentId}`, async () => {
        const root = this.agentSkillsRoot(agentId)
        const scan = await scanSkillsDirectory(root, 'agent')
        const pkg = scan.validPackages.find((item) => item.name === name)
        if (!pkg) throw managementError('SKILL_NOT_FOUND', `Agent ${agentId} 未安装技能：${name}`)
        await removeSkillPackageSafely(root, pkg.packageRoot)
        await removeLockEntry(this.agentLockFile(agentId), name)
      })
    } finally {
      release?.()
    }
  }

  async stageUploadedFile(fileName: string, bytes: Buffer, signal?: AbortSignal): Promise<SkillInstallStageResponse> {
    await this.sweepExpired()
    const cleanFileName = sanitizeFileName(fileName)
    return this.createStageFromPayload(cleanFileName, bytes, signal)
  }

  async initChunkedUpload(fileName: string, totalBytes: number): Promise<SkillUploadInitResponse> {
    await this.sweepExpired()
    if (this.uploads.size >= MAX_ACTIVE_UPLOADS) {
      throw managementError('SKILL_CATALOG_TOO_LARGE', '当前同时进行的上传会话过多，请稍后重试')
    }
    const cleanFileName = sanitizeFileName(fileName)
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > SKILL_UPLOAD_LIMITS.maxUploadBytes) {
      throw managementError(
        'SKILL_ARCHIVE_INVALID',
        `文件大小不合法（最大 ${Math.floor(SKILL_UPLOAD_LIMITS.maxUploadBytes / (1024 * 1024))} MiB）`,
      )
    }

    const uploadId = crypto.randomUUID()
    const chunkSize = SKILL_UPLOAD_LIMITS.chunkBytes
    const totalChunks = Math.ceil(totalBytes / chunkSize)
    const directory = path.join(this.uploadsRoot, uploadId)
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    const expiresAtMs = Date.now() + UPLOAD_TTL_MS
    this.uploads.set(uploadId, {
      uploadId,
      fileName: cleanFileName,
      totalBytes,
      chunkSize,
      totalChunks,
      directory,
      receivedChunks: new Map(),
      receivedBytes: 0,
      expiresAtMs,
    })
    return {
      uploadId,
      chunkSize,
      maxFileBytes: SKILL_UPLOAD_LIMITS.maxUploadBytes,
      expiresAt: new Date(expiresAtMs).toISOString(),
    }
  }

  async appendUploadChunk(uploadId: string, index: number, bytes: Buffer): Promise<{ receivedBytes: number }> {
    await this.sweepExpired()
    const session = this.uploads.get(uploadId)
    if (!session) throw managementError('SKILL_STAGE_NOT_FOUND', '上传会话不存在或已过期')
    if (!Number.isSafeInteger(index) || index < 0 || index >= session.totalChunks) {
      throw managementError('INVALID_ARGUMENTS', `分片序号越界：${index}`)
    }
    const expectedSize = index === session.totalChunks - 1
      ? session.totalBytes - index * session.chunkSize
      : session.chunkSize
    if (bytes.byteLength !== expectedSize) {
      throw managementError('SKILL_ARCHIVE_INVALID', `分片 ${index} 长度与预期不符（期望 ${expectedSize}，实际 ${bytes.byteLength}）`)
    }

    const chunkPath = path.join(session.directory, `${String(index).padStart(6, '0')}.part`)
    await fs.writeFile(chunkPath, bytes, { mode: 0o600 })
    const previousSize = session.receivedChunks.get(index) ?? 0
    session.receivedChunks.set(index, bytes.byteLength)
    session.receivedBytes += bytes.byteLength - previousSize
    session.expiresAtMs = Date.now() + UPLOAD_TTL_MS
    return { receivedBytes: session.receivedBytes }
  }

  async completeChunkedUpload(uploadId: string, signal?: AbortSignal): Promise<SkillInstallStageResponse> {
    await this.sweepExpired()
    const session = this.uploads.get(uploadId)
    if (!session) throw managementError('SKILL_STAGE_NOT_FOUND', '上传会话不存在或已过期')
    if (session.receivedChunks.size !== session.totalChunks || session.receivedBytes !== session.totalBytes) {
      throw managementError('SKILL_ARCHIVE_INVALID', '分片尚未全部上传完成')
    }
    this.uploads.delete(uploadId)
    try {
      const parts: Buffer[] = []
      for (let i = 0; i < session.totalChunks; i++) {
        signal?.throwIfAborted()
        const chunkPath = path.join(session.directory, `${String(i).padStart(6, '0')}.part`)
        parts.push(await fs.readFile(chunkPath))
      }
      const assembled = Buffer.concat(parts, session.totalBytes)
      return await this.createStageFromPayload(session.fileName, assembled, signal)
    } finally {
      await fs.rm(session.directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async abortChunkedUpload(uploadId: string): Promise<void> {
    const session = this.uploads.get(uploadId)
    if (!session) return
    this.uploads.delete(uploadId)
    await fs.rm(session.directory, { recursive: true, force: true }).catch(() => undefined)
  }

  async stageFromHttp(url: string, signal?: AbortSignal): Promise<SkillInstallStageResponse> {
    await this.sweepExpired()
    if (this.stages.size >= MAX_ACTIVE_STAGES) {
      throw managementError('SKILL_CATALOG_TOO_LARGE', '当前待确认的安装预检过多，请稍后重试')
    }
    const stageId = crypto.randomUUID()
    const directory = path.join(this.stagingRoot, stageId)
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const resolved = await stageSkillFromHttpUrl(url, directory, signal)
      const scanRoot = await resolveStageScanRoot(directory, resolved.scanSubpath)
      return await this.finalizeStage({
        stageId,
        directory,
        scanRoot,
        sourceType: resolved.sourceType,
        sourceLabel: resolved.sourceLabel,
        sourceUrl: resolved.sourceUrl,
        ref: resolved.ref,
      })
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  async commitStage(input: SkillInstallCommitInput, signal?: AbortSignal): Promise<SkillInstallCommitResponse> {
    await this.sweepExpired()
    const stage = this.stages.get(input.stageId)
    if (!stage) throw managementError('SKILL_STAGE_NOT_FOUND', '安装预检已过期或不存在，请重新获取来源')

    const skillNames = [...new Set(input.skillNames)]
    if (!skillNames.length) throw managementError('INVALID_ARGUMENTS', '请至少选择一个要安装的技能')
    if (!input.targets.length) throw managementError('INVALID_ARGUMENTS', '请至少选择一个安装目标')

    const selectedPackages: ScannedPackage[] = []
    for (const name of skillNames) {
      const pkg = stage.candidates.get(name)
      if (!pkg || !pkg.valid) {
        throw managementError('SKILL_INVALID', `所选技能不可安装：${name}`)
      }
      selectedPackages.push(pkg)
    }

    // 去重并校验目标合法性
    const normalizedTargets = deduplicateTargets(input.targets, (id) => this.assertAgentExists(id))
    const overwrite = input.overwrite === true
    const results: SkillInstallCommitItemResult[] = []

    for (const target of normalizedTargets) {
      signal?.throwIfAborted()
      const lockKey = target.scope === 'global' ? 'global' : `agent:${target.agentId}`
      const releaseAgent = target.scope === 'agent' ? this.enterAgentOperation?.(target.agentId) : undefined
      try {
        const targetResults = await this.withTargetLock(lockKey, async () => {
          const skillsRoot = target.scope === 'global' ? this.globalSkillsRoot() : this.agentSkillsRoot(target.agentId)
          const lockFile = target.scope === 'global' ? this.globalLockFile() : this.agentLockFile(target.agentId)
          await ensureRealDirectory(skillsRoot)
          const existingScan = await scanSkillsDirectory(skillsRoot, target.scope === 'global' ? 'user' : 'agent')
          const existingByName = new Map(existingScan.validPackages.map((item) => [item.name!, item.packageRoot]))
          const batch: SkillInstallCommitItemResult[] = []

          for (const pkg of selectedPackages) {
            signal?.throwIfAborted()
            const name = pkg.name!
            try {
              const targetDir = path.join(skillsRoot, name)
              const existingDir = existingByName.get(name)
              const directExists = await pathExists(targetDir)
              const caseConflict = await findCaseConflictingEntry(skillsRoot, name)
              const hasExisting = Boolean(existingDir) || directExists || Boolean(caseConflict)

              if (hasExisting && !overwrite) {
                batch.push({
                  skillName: name,
                  target,
                  status: 'conflict',
                  code: 'SKILL_NAME_CONFLICT',
                  message: `目标位置已存在同名技能「${name}」`,
                })
                continue
              }

              // 若旧技能曾以不同目录名手工放入，覆盖时先移除旧目录避免同源重名冲突。
              const obsoleteDir = existingDir && path.resolve(existingDir) !== path.resolve(targetDir) ? existingDir : undefined
              await atomicCopySkillFiles(skillsRoot, name, pkg.files, caseConflict)
              if (obsoleteDir) {
                await removeSkillPackageSafely(skillsRoot, obsoleteDir)
              }

              const lockEntry: SkillLockEntry = {
                source: stage.sourceLabel,
                sourceType: stage.sourceType,
                ...(stage.sourceUrl ? { sourceUrl: stage.sourceUrl } : {}),
                ...(stage.ref ? { ref: stage.ref } : {}),
                ...(pkg.relativeDir && pkg.relativeDir !== '.' ? { skillPath: pkg.relativeDir } : {}),
                computedHash: pkg.computedHash,
                installedAt: new Date().toISOString(),
              }
              await upsertLockEntry(lockFile, name, lockEntry)

              batch.push({
                skillName: name,
                target,
                status: hasExisting ? 'overwritten' : 'installed',
              })
            } catch (error) {
              const code = (error as { code?: string }).code ?? 'SKILL_INVALID'
              const message = error instanceof Error ? error.message : '技能安装失败'
              batch.push({ skillName: name, target, status: 'failed', code, message })
            }
          }
          return batch
        })
        results.push(...targetResults)
      } finally {
        releaseAgent?.()
      }
    }

    // 若全部无冲突则自动清理暂存；存在 conflict 时保留 stageId 供用户确认覆盖后直接重试。
    const hasConflict = results.some((item) => item.status === 'conflict')
    if (!hasConflict) {
      this.stages.delete(stage.stageId)
      await fs.rm(stage.directory, { recursive: true, force: true }).catch(() => undefined)
    }

    return { results }
  }

  async discardStage(stageId: string): Promise<void> {
    const stage = this.stages.get(stageId)
    if (!stage) return
    this.stages.delete(stageId)
    await fs.rm(stage.directory, { recursive: true, force: true }).catch(() => undefined)
  }

  private async createStageFromPayload(
    fileName: string,
    bytes: Buffer,
    signal?: AbortSignal,
  ): Promise<SkillInstallStageResponse> {
    if (this.stages.size >= MAX_ACTIVE_STAGES) {
      throw managementError('SKILL_CATALOG_TOO_LARGE', '当前待确认的安装预检过多，请稍后重试')
    }
    const stageId = crypto.randomUUID()
    const directory = path.join(this.stagingRoot, stageId)
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const kind = await unpackSkillPayloadToDirectory(fileName, bytes, directory, { signal })
      return await this.finalizeStage({
        stageId,
        directory,
        scanRoot: directory,
        sourceType: kind === 'skill-md' ? 'skill-md' : 'archive',
        sourceLabel: fileName,
      })
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  private async finalizeStage(params: {
    stageId: string
    directory: string
    scanRoot: string
    sourceType: SkillLockSourceType
    sourceLabel: string
    sourceUrl?: string
    ref?: string
  }): Promise<SkillInstallStageResponse> {
    const scan = await scanSkillsDirectory(params.scanRoot, 'user')
    if (scan.allPackages.length === 0) {
      throw managementError('SKILL_INVALID', '未在来源中发现任何 SKILL.md 文件', scan.diagnostics)
    }

    const byNameCount = new Map<string, number>()
    for (const pkg of scan.allPackages) {
      if (pkg.name) byNameCount.set(pkg.name, (byNameCount.get(pkg.name) ?? 0) + 1)
    }

    const candidatesMap = new Map<string, ScannedPackage>()
    const stageCandidates: SkillStageCandidate[] = []
    const extraDiagnostics: SkillDiagnostic[] = []

    for (const pkg of scan.allPackages) {
      const duplicated = Boolean(pkg.name && (byNameCount.get(pkg.name) ?? 0) > 1)
      const diagnostics = [...pkg.diagnostics]
      let valid = pkg.valid
      if (duplicated) {
        valid = false
        const conflictDiag: SkillDiagnostic = {
          code: 'SKILL_NAME_CONFLICT',
          name: pkg.name,
          message: `同一来源内存在多个同名技能：${pkg.name}`,
        }
        diagnostics.push(conflictDiag)
        extraDiagnostics.push(conflictDiag)
      }
      if (valid && pkg.name) {
        candidatesMap.set(pkg.name, pkg)
      }
      stageCandidates.push({
        name: pkg.name ?? path.basename(pkg.packageRoot),
        description: pkg.description ?? '',
        explicitOnly: pkg.explicitOnly,
        skillPath: pkg.relativeDir,
        fileCount: pkg.files.length,
        totalBytes: pkg.totalBytes,
        computedHash: pkg.computedHash,
        valid,
        diagnostics,
      })
    }

    stageCandidates.sort((a, b) => Number(b.valid) - Number(a.valid) || a.name.localeCompare(b.name))
    const expiresAtMs = Date.now() + STAGE_TTL_MS
    const response: SkillInstallStageResponse = {
      stageId: params.stageId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      sourceType: params.sourceType,
      sourceLabel: params.sourceLabel,
      ...(params.sourceUrl ? { sourceUrl: params.sourceUrl } : {}),
      ...(params.ref ? { ref: params.ref } : {}),
      skills: stageCandidates,
      diagnostics: [...scan.diagnostics, ...extraDiagnostics],
    }

    this.stages.set(params.stageId, {
      stageId: params.stageId,
      directory: params.directory,
      expiresAtMs,
      sourceType: params.sourceType,
      sourceLabel: params.sourceLabel,
      sourceUrl: params.sourceUrl,
      ref: params.ref,
      candidates: candidatesMap,
      response,
    })

    return response
  }
}

/** 按管理端规则扫描单个 Skill 根目录。备份可仅保留元数据，并在打包时重新核验文件。 */
export async function scanSkillsDirectory(
  root: string,
  source: SkillSource,
  options: { retainFiles?: boolean; signal?: AbortSignal } = {},
): Promise<{ validPackages: ScannedPackage[]; allPackages: ScannedPackage[]; diagnostics: SkillDiagnostic[] }> {
  const diagnostics: SkillDiagnostic[] = []
  let rootStat: fsSync.Stats
  try {
    await assertNoSymlinkPath(root)
    rootStat = await fs.lstat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { validPackages: [], allPackages: [], diagnostics }
    }
    diagnostics.push({ code: 'SKILL_SOURCE_UNAVAILABLE', source, message: '技能目录不可访问或包含符号链接' })
    return { validPackages: [], allPackages: [], diagnostics }
  }
  if (!rootStat.isDirectory()) {
    diagnostics.push({ code: 'SKILL_SOURCE_UNAVAILABLE', source, message: '技能目录不是有效文件夹' })
    return { validPackages: [], allPackages: [], diagnostics }
  }

  const candidateRoots: string[] = []
  const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }]
  let scannedEntries = 0
  while (queue.length > 0) {
    options.signal?.throwIfAborted()
    const current = queue.shift()!
    const entries = (await fs.readdir(current.directory, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name))
    scannedEntries += entries.length
    if (scannedEntries > MAX_SCAN_ENTRIES) {
      diagnostics.push({ code: 'SKILL_CATALOG_TOO_LARGE', source, message: '技能目录条目过多' })
      break
    }
    if (entries.some((entry) => entry.name === 'SKILL.md' && entry.isFile())) {
      candidateRoots.push(current.directory)
      if (candidateRoots.length > MAX_CANDIDATES) {
        diagnostics.push({ code: 'SKILL_CATALOG_TOO_LARGE', source, message: '技能候选数量超过上限' })
        break
      }
      continue
    }
    if (current.depth >= MAX_SCAN_DEPTH) continue
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || !entry.isDirectory()) continue
      const nextDir = path.join(current.directory, entry.name)
      try {
        await assertNoSymlinkPath(nextDir)
        queue.push({ directory: nextDir, depth: current.depth + 1 })
      } catch {
        diagnostics.push({ code: 'SKILL_SOURCE_UNAVAILABLE', source, message: `跳过符号链接目录：${entry.name}` })
      }
    }
  }

  const allPackages: ScannedPackage[] = []
  const byName = new Map<string, ScannedPackage[]>()

  for (const packageRoot of candidateRoots.sort()) {
    options.signal?.throwIfAborted()
    const relativeRaw = path.relative(root, packageRoot).split(path.sep).join('/')
    const relativeDir = relativeRaw || '.'
    try {
      const files = await collectPackageFiles(packageRoot, options.signal)
      const entry = files.find((file) => file.relativePath === 'SKILL.md')
      if (!entry) throw managementError('SKILL_INVALID', '缺少 SKILL.md')
      if (entry.bytes.byteLength > MAX_ENTRY_BYTES) throw managementError('SKILL_INVALID', 'SKILL.md 超过 64 KiB 上限')
      const parsed = parseSkillDocument(entry.bytes)
      if (!parsed.name || parsed.name.length > 64 || !SKILL_NAME_PATTERN.test(parsed.name)) {
        const err = managementError('SKILL_INVALID', 'Skill 名称仅支持小写字母、数字和单个连字符（≤ 64 字符）') as Error & { skillName?: string }
        err.skillName = parsed.name
        throw err
      }
      if (!parsed.description || parsed.description.length > 1024) {
        const err = managementError('SKILL_INVALID', 'Skill description 不能为空且不能超过 1024 字符') as Error & { skillName?: string }
        err.skillName = parsed.name
        throw err
      }
      const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
      if (files.length > MAX_BUNDLE_FILES || totalBytes > MAX_BUNDLE_BYTES) {
        const err = managementError('SKILL_INVALID', 'Skill 文件数或总大小超出限制') as Error & { skillName?: string }
        err.skillName = parsed.name
        throw err
      }
      const pkgDiagnostics: SkillDiagnostic[] = []
      if (parsed.allowedTools !== undefined) {
        pkgDiagnostics.push({
          code: 'SKILL_ALLOWED_TOOLS_IGNORED',
          source,
          name: parsed.name,
          message: 'allowed-tools 不影响 Keiko 工具授权策略',
        })
      }
      const pkg: ScannedPackage = {
        packageRoot,
        relativeDir,
        name: parsed.name,
        description: parsed.description,
        explicitOnly: parsed.explicitOnly,
        files: options.retainFiles === false ? [] : files,
        totalBytes,
        computedHash: computeSkillFilesHash(files),
        valid: true,
        diagnostics: pkgDiagnostics,
      }
      allPackages.push(pkg)
      const list = byName.get(parsed.name) ?? []
      list.push(pkg)
      byName.set(parsed.name, list)
    } catch (error) {
      options.signal?.throwIfAborted()
      const code = (error as { code?: string }).code ?? 'SKILL_INVALID'
      const skillName = (error as { skillName?: string }).skillName
      const message = error instanceof Error ? error.message : 'Skill 定义不合法'
      const diag: SkillDiagnostic = { code, source, ...(skillName ? { name: skillName } : {}), message }
      diagnostics.push(diag)
      allPackages.push({
        packageRoot,
        relativeDir,
        name: skillName,
        description: '',
        explicitOnly: false,
        files: [],
        totalBytes: 0,
        computedHash: '',
        valid: false,
        diagnostics: [diag],
      })
    }
  }

  const validPackages: ScannedPackage[] = []
  for (const [name, list] of byName) {
    if (list.length > 1) {
      diagnostics.push({
        code: 'SKILL_NAME_CONFLICT',
        source,
        name,
        message: `同一来源内存在多个同名技能：${name}`,
      })
      continue
    }
    const pkg = list[0]!
    diagnostics.push(...pkg.diagnostics)
    validPackages.push(pkg)
  }

  return { validPackages, allPackages, diagnostics }
}

function buildSkillDetailResponse(
  pkg: ScannedPackage,
  source: Extract<SkillSource, 'agent' | 'user' | 'builtin'>,
  scope: 'global' | 'agent',
  writable: boolean,
  lock?: SkillLockEntry,
  overriddenBy?: SkillSource,
): SkillDetailResponse {
  const entry = pkg.files.find((file) => file.relativePath === 'SKILL.md')
  if (!entry) throw managementError('SKILL_INVALID', 'SKILL.md 缺失')
  return {
    skill: {
      name: pkg.name!,
      description: pkg.description!,
      source,
      scope,
      explicitOnly: pkg.explicitOnly,
      writable,
      fileCount: pkg.files.length,
      totalBytes: pkg.totalBytes,
      computedHash: pkg.computedHash,
      ...(overriddenBy ? { overriddenBy } : {}),
      ...(lock ? { lock } : {}),
    },
    entryContent: decodeUtf8(entry.bytes, 'SKILL.md'),
    files: pkg.files.map((file) => ({ path: file.relativePath, size: file.bytes.byteLength })),
  }
}

/** 适配 GitHub/GitLab tarball 自动生成的单一顶层目录与子路径定位。 */
async function resolveStageScanRoot(stageDirectory: string, scanSubpath?: string): Promise<string> {
  if (!scanSubpath) return stageDirectory
  const cleanSubpath = scanSubpath.replace(/^\/+|\/+$/g, '')
  if (!cleanSubpath || cleanSubpath.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw managementError('INVALID_ARGUMENTS', `子路径不合法：${scanSubpath}`)
  }
  const direct = path.join(stageDirectory, ...cleanSubpath.split('/'))
  if (await isRealDirectory(direct)) return direct

  const topEntries = (await fs.readdir(stageDirectory, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith('.'))
  if (topEntries.length === 1 && topEntries[0]!.isDirectory()) {
    const nested = path.join(stageDirectory, topEntries[0]!.name, ...cleanSubpath.split('/'))
    if (await isRealDirectory(nested)) return nested
  }
  throw managementError('SKILL_NOT_FOUND', `仓库中未找到指定子目录：${cleanSubpath}`)
}

async function isRealDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(target)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

async function ensureRealDirectory(directory: string): Promise<void> {
  await assertNoSymlinkPath(directory)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await assertNoSymlinkPath(directory)
  const stat = await fs.lstat(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw managementError('SKILL_SOURCE_UNAVAILABLE', `技能目录不是真实文件夹：${directory}`)
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target)
    return true
  } catch {
    return false
  }
}

async function findCaseConflictingEntry(parentDir: string, name: string): Promise<string | undefined> {
  try {
    const entries = await fs.readdir(parentDir)
    return entries.find((entry) => entry.toLowerCase() === name.toLowerCase() && entry !== name)
  } catch {
    return undefined
  }
}

/** 将技能实体文件原子复制到目标根目录，支持覆盖失败时自动回滚旧版本。 */
async function atomicCopySkillFiles(
  skillsRoot: string,
  skillName: string,
  files: readonly SkillPackageFile[],
  caseConflictName?: string,
): Promise<void> {
  const targetDir = path.join(skillsRoot, skillName)
  const tempDir = path.join(skillsRoot, `.tmp-install-${crypto.randomUUID()}`)
  const backupDir = path.join(skillsRoot, `.tmp-backup-${crypto.randomUUID()}`)
  const existingPath = caseConflictName ? path.join(skillsRoot, caseConflictName) : targetDir
  let backedUp = false

  await fs.mkdir(tempDir, { recursive: true, mode: 0o700 })
  try {
    for (const file of files) {
      const dest = path.join(tempDir, ...file.relativePath.split('/'))
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
      const executable = (file.mode & 0o111) !== 0
      await fs.writeFile(dest, file.bytes, { mode: executable ? 0o700 : 0o600, flag: 'wx' })
    }

    if (await pathExists(existingPath)) {
      await assertNoSymlinkPath(existingPath)
      await fs.rename(existingPath, backupDir)
      backedUp = true
    }

    try {
      await fs.rename(tempDir, targetDir)
    } catch (error) {
      if (backedUp) {
        await fs.rename(backupDir, existingPath).catch(() => undefined)
        backedUp = false
      }
      throw error
    }

    if (backedUp) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/** 仅允许删除技能根目录内的非符号链接子目录，绝不删除根目录本身或越界路径。 */
async function removeSkillPackageSafely(skillsRoot: string, packageRoot: string): Promise<void> {
  await assertNoSymlinkPath(skillsRoot)
  await assertNoSymlinkPath(packageRoot)
  const resolvedRoot = path.resolve(skillsRoot)
  const resolvedPkg = path.resolve(packageRoot)
  const rel = path.relative(resolvedRoot, resolvedPkg)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw managementError('SKILL_SOURCE_UNAVAILABLE', '待卸载技能路径超出允许目录范围')
  }
  await fs.rm(resolvedPkg, { recursive: true, force: false })
}

async function readLockFile(lockFile: string): Promise<SkillLockDocument> {
  try {
    await assertNoSymlinkPath(lockFile)
    return parseSkillLock(await fs.readFile(lockFile, 'utf8'))
  } catch {
    return { version: 2, skills: {} }
  }
}

/** 统一解析管理和备份使用的技能锁记录，兼容旧版来源字段。 */
export function parseSkillLock(raw: string): SkillLockDocument {
  try {
    const parsed = JSON.parse(raw) as { skills?: Record<string, unknown> }
    if (!parsed || typeof parsed !== 'object' || !parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills)) {
      return { version: 2, skills: {} }
    }
    const skills: Record<string, SkillLockEntry> = {}
    for (const [name, value] of Object.entries(parsed.skills)) {
      if (name.length > 64 || !SKILL_NAME_PATTERN.test(name) || !value || typeof value !== 'object' || Array.isArray(value)) continue
      const record = value as Record<string, unknown>
      if (typeof record.source !== 'string' || typeof record.computedHash !== 'string') continue
      skills[name] = {
        source: record.source,
        sourceType: isValidSourceType(record.sourceType) ? record.sourceType : 'manual',
        ...(typeof record.sourceUrl === 'string' ? { sourceUrl: record.sourceUrl } : {}),
        ...(typeof record.ref === 'string' ? { ref: record.ref } : {}),
        ...(typeof record.skillPath === 'string' ? { skillPath: record.skillPath } : {}),
        computedHash: record.computedHash,
        installedAt: typeof record.installedAt === 'string' ? record.installedAt : '',
      }
    }
    return { version: 2, skills }
  } catch {
    return { version: 2, skills: {} }
  }
}

async function writeLockFile(lockFile: string, doc: SkillLockDocument): Promise<void> {
  const dir = path.dirname(lockFile)
  await ensureRealDirectory(dir)
  await assertNoSymlinkPath(lockFile)
  const temp = path.join(dir, `.tmp-lock-${crypto.randomUUID()}.json`)
  try {
    await fs.writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    await fs.rename(temp, lockFile)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function upsertLockEntry(lockFile: string, name: string, entry: SkillLockEntry): Promise<void> {
  const doc = await readLockFile(lockFile)
  doc.skills[name] = entry
  await writeLockFile(lockFile, doc)
}

async function removeLockEntry(lockFile: string, name: string): Promise<void> {
  const doc = await readLockFile(lockFile)
  if (!(name in doc.skills)) return
  delete doc.skills[name]
  await writeLockFile(lockFile, doc)
}

function isValidSourceType(value: unknown): value is SkillLockSourceType {
  return (
    value === 'archive' ||
    value === 'skill-md' ||
    value === 'well-known' ||
    value === 'github' ||
    value === 'gitlab' ||
    value === 'http' ||
    value === 'manual'
  )
}

function validateSkillNameParam(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64 || !SKILL_NAME_PATTERN.test(trimmed)) {
    throw managementError('INVALID_ARGUMENTS', `技能名称不合法：${raw}`)
  }
  return trimmed
}

function sanitizeFileName(raw: string): string {
  const base = path.basename(raw.trim().replace(/\\/g, '/'))
  if (!base || base === '.' || base === '..' || /[\u0000-\u001f\u007f]/.test(base) || base.length > 200) {
    return 'skill-upload.zip'
  }
  return base
}

function deduplicateTargets(
  targets: readonly SkillInstallTarget[],
  assertAgent: (agentId: string) => string,
): SkillInstallTarget[] {
  const seen = new Set<string>()
  const result: SkillInstallTarget[] = []
  for (const target of targets) {
    if (target.scope === 'global') {
      if (!seen.has('global')) {
        seen.add('global')
        result.push({ scope: 'global' })
      }
    } else if (target.scope === 'agent') {
      const agentId = assertAgent(target.agentId)
      const key = `agent:${agentId}`
      if (!seen.has(key)) {
        seen.add(key)
        result.push({ scope: 'agent', agentId })
      }
    } else {
      throw managementError('INVALID_ARGUMENTS', '不支持的技能安装目标类型')
    }
  }
  return result
}
