import fs from 'node:fs'
import path from 'node:path'
import { normalizeAgentId } from '@keiko/protocol'
import type { SkillLockEntry } from '@keiko/protocol'
import type { BackupManifest, BackupScope, BackupScopeSummary, BackupWarning } from '@keiko/protocol/gateway'
import {
  isExtensionId, isExtensionVersion, normalizeExtensionConfig, normalizeExtensionPermissions,
  validateExtensionRecord, validateExtensionSetting, type ExtensionRecord, type ExtensionSetting,
} from '@keiko/protocol/extension/host'
import {
  canonicalizeHostPath, collectPackageFiles, computeSkillFilesHash, MAX_SCAN_DEPTH, MAX_SCAN_ENTRIES,
  MAX_ENTRY_BYTES, parseSkillDocument, SKILL_NAME_PATTERN,
} from '../agent-skill-store.js'
import type { SqliteGlobalStore } from '../database/sqlite-global-store.js'
import { readExtensionArtifact } from '../extension-artifacts.js'
import { McpJsonConfigStore, parseMcpJsonDocument, serializeMcpJsonDocument } from '../mcp-config-store.js'
import { hashCanonicalRevision, SettingsManager, validateSettingsSchema, type KeikoSettings } from '../settings-manager.js'
import { parseSkillLock, scanSkillsDirectory } from '../skill-management-service.js'
import type { StoragePaths } from '../storage-path.js'
import { invalidBackupArchive } from './backup-manifest.js'
import type { BackupTarWriter } from './backup-tar.js'

const DOCUMENT_PATH = 'payload/scoped.json'
const EXTENSIONS_PATH = 'payload/extensions'
const SKILLS_PATH = 'external/global-skills/skills'
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024

/** 按项归档的内部元数据。扩展的完整安装信息从校验通过的包产物重建。 */
interface ScopedDocument {
  providers?: Pick<KeikoSettings, 'modelProviders' | 'defaultModelId'>
  runtime?: Pick<KeikoSettings, 'timeZone' | 'limits' | 'mcpCatalogLimits'>
  extensions?: { id: string; packages: { version: string; digest: string }[]; setting?: ExtensionSetting }[]
  skills?: Record<string, SkillLockEntry | null>
  mcp?: Record<string, unknown>
}

/** 从目标配置中合并出的写入计划，可在在线预检和启动持锁时重新计算。 */
interface ScopedRestorePlan {
  summary: BackupScopeSummary
  settings?: KeikoSettings
  mcp?: Record<string, unknown>
  skillLock?: Record<string, unknown>
  skillNames: string[]
  extensions: ExtensionRecord[]
}

/** 将已勾选配置和资源写入现有 tar 流。凭据目录、私有数据和数据库均不参与收集。 */
export async function writeScopedBackup(
  writer: BackupTarWriter, paths: StoragePaths, globalStore: SqliteGlobalStore, userHome: string,
  scopes: readonly BackupScope[], signal?: AbortSignal,
): Promise<{ warnings: BackupWarning[]; extensions: number; includesGlobalSkills: boolean }> {
  const document: ScopedDocument = {}
  const warnings: BackupWarning[] = []
  const settings: KeikoSettings = scopes.some((scope) => scope === 'providers' || scope === 'extensions' || scope === 'runtime')
    ? readSettings(paths) : { version: 1 }
  if (scopes.includes('providers')) {
    document.providers = {
      modelProviders: settings.modelProviders ?? [],
      defaultModelId: configuredDefaultAgent(settings)?.modelId ?? settings.defaultModelId,
    }
  }
  if (scopes.includes('runtime')) {
    document.runtime = { timeZone: settings.timeZone, limits: settings.limits, mcpCatalogLimits: settings.mcpCatalogLimits }
  }
  if (scopes.includes('mcp')) {
    const source = new McpJsonConfigStore(paths.mcpConfigFilePath).read()
    document.mcp = serializeMcpJsonDocument({ version: 1, mcpServers: Object.fromEntries(
      Object.entries(source.mcpServers).map(([id, server]) => [id, {
        ...server,
        enabled: false,
        credentials: Object.fromEntries(Object.keys(server.credentials).map((key) => [key, ''])),
        oauthClientSecret: undefined,
      }]),
    ) })
  }
  if (scopes.includes('extensions')) {
    document.extensions = []
    const source = globalStore.listExtensions()
    for (const record of source) {
      signal?.throwIfAborted()
      const id = record.extensionId
      if (record.operation || !record.installed.length) {
        warnings.push({ code: 'BACKUP_EXTENSION_SKIPPED', message: '扩展没有可迁移的安装记录：' + id })
        continue
      }
      const packages: NonNullable<ScopedDocument['extensions']>[number]['packages'] = []
      const originalSetting = settings.extensions && Object.hasOwn(settings.extensions, id) ? settings.extensions[id] : undefined
      let setting: ExtensionSetting | undefined
      for (const { version, digest } of record.installed) {
        signal?.throwIfAborted()
        const relative = extensionPackagePath(id, version, digest)
        const archive = EXTENSIONS_PATH + '/' + relative
        let artifact: ReturnType<typeof readExtensionArtifact>
        try {
          if (!record.approvedDigests.includes(digest)) throw invalidBackupArchive('扩展安装摘要未获确认')
          const parent = path.join(paths.extensionsPath, encodeURIComponent(id))
          assertDirectory(parent)
          assertDirectory(path.join(parent, 'packages'))
          assertDirectory(path.join(parent, 'packages', version))
          artifact = readExtensionArtifact(path.join(paths.extensionsPath, relative), id)
          verifyExtensionArtifact(artifact, version, digest, id)
        } catch {
          warnings.push({ code: 'BACKUP_EXTENSION_SKIPPED', path: archive, message: '跳过缺失或未通过校验的扩展版本' })
          continue
        }
        if (originalSetting?.version === version) {
          try {
            normalizeExtensionConfig(artifact.package.keiko, originalSetting.config, originalSetting.configVersion)
            setting = { version, enabled: false, configVersion: originalSetting.configVersion, config: originalSetting.config }
          } catch {
            setting = undefined
          }
        }
        for (const [name, file] of artifact.files) {
          signal?.throwIfAborted()
          await writer.addBuffer(archive + '/' + name, file.content, file.executable ? 0o700 : 0o600)
        }
        packages.push({ version, digest })
      }
      if (originalSetting && !setting) warnings.push({ code: 'BACKUP_EXTENSION_CONFIG_SKIPPED', message: '跳过版本缺失或不兼容的扩展配置：' + id })
      if (packages.length) document.extensions.push({ id, packages, setting })
    }
  }
  if (scopes.includes('skills')) {
    document.skills = Object.create(null) as NonNullable<ScopedDocument['skills']>
    const { root, lock } = skillPaths(userHome)
    const scan = await scanSkillsDirectory(root, 'user', { retainFiles: false, signal })
    for (const item of scan.diagnostics) warnings.push({ code: item.code, message: item.message })
    let sourceLock: Record<string, SkillLockEntry> = {}
    try {
      const lockContents = readSkillLockFile(lock)
      if (lockContents) sourceLock = parseSkillLock(lockContents).skills
    } catch {
      warnings.push({ code: 'BACKUP_SKILL_LOCK_SKIPPED', message: '无法读取全局 Skill 锁记录，仍将导出通过校验的 Skill 文件' })
    }
    for (const pkg of scan.validPackages) {
      signal?.throwIfAborted()
      const name = pkg.name!
      let files: Awaited<ReturnType<typeof collectPackageFiles>>
      try {
        files = await collectPackageFiles(pkg.packageRoot, signal)
        if (computeSkillFilesHash(files) !== pkg.computedHash) throw invalidBackupArchive('Skill 文件已变化')
      } catch {
        signal?.throwIfAborted()
        warnings.push({ code: 'BACKUP_SKILL_SKIPPED', message: '跳过备份期间变化或不可读的 Skill：' + name })
        continue
      }
      document.skills[name] = Object.hasOwn(sourceLock, name) ? sourceLock[name]! : null
      for (const file of files) {
        signal?.throwIfAborted()
        await writer.addBuffer(SKILLS_PATH + '/' + name + '/' + file.relativePath, file.bytes, file.mode & 0o111 ? 0o700 : 0o600)
      }
    }
  }
  const content = encodeScopedJson(document)
  if (content.length > MAX_DOCUMENT_BYTES) throw Object.assign(new Error('按项备份配置超出体积上限'), { code: 'BACKUP_FAILED' })
  await writer.addBuffer(DOCUMENT_PATH, content)
  return { warnings, extensions: document.extensions?.length ?? 0, includesGlobalSkills: Object.keys(document.skills ?? {}).length > 0 }
}

/** 读取已校验文件的按项配置，按清单声明校验每个路径、摘要和安装事实。 */
export function readScopedBackup(directory: string, manifest: BackupManifest) {
  const scopes = manifest.scopes
  if (!scopes) throw invalidBackupArchive('按项备份缺少范围')
  const files = new Set(manifest.files.map((file) => file.path))
  const metadata = manifest.files.find((file) => file.path === DOCUMENT_PATH)
  if (!metadata || metadata.bytes > MAX_DOCUMENT_BYTES) throw invalidBackupArchive('按项备份配置缺失或过大')
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path.join(directory, DOCUMENT_PATH))))
  } catch {
    throw invalidBackupArchive('按项备份配置不是有效的 UTF-8 JSON')
  }
  const raw = readObject(parsed, scopes)
  if (scopes.some((scope) => !Object.hasOwn(raw, scope))) throw invalidBackupArchive('按项备份内容与声明范围不一致')

  const providers = raw.providers === undefined ? undefined : readObject(raw.providers, ['modelProviders', 'defaultModelId'])
  const runtime = raw.runtime === undefined ? undefined : readObject(raw.runtime, ['timeZone', 'limits', 'mcpCatalogLimits'])
  const settings = { version: 1, ...providers, ...runtime } as KeikoSettings
  if (providers && !Array.isArray(providers.modelProviders)) throw invalidBackupArchive('按项备份缺少提供商定义')
  const mcp = raw.mcp === undefined ? undefined : parseMcpJsonDocument(raw.mcp)
  if (mcp && Object.values(mcp.mcpServers).some((server) => server.enabled || Object.values(server.credentials).some(Boolean))) {
    throw invalidBackupArchive('按项备份的 MCP 服务必须禁用且不能包含凭据值')
  }

  const extensions = new Map<string, { record: ExtensionRecord; setting?: ExtensionSetting }>()
  if (raw.extensions !== undefined) {
    if (!Array.isArray(raw.extensions)) throw invalidBackupArchive('按项备份扩展清单无效')
    const extensionNames = new Set<string>()
    const confirmedSettings: [string, ExtensionSetting][] = []
    for (const value of raw.extensions as unknown[]) {
      const { id, packages, setting } = readObject(value, ['id', 'packages', 'setting'])
      if (!isExtensionId(id) || extensionNames.has(id.toLowerCase()) || !Array.isArray(packages) || !packages.length) {
        throw invalidBackupArchive('按项备份含无效或重复的扩展记录')
      }
      extensionNames.add(id.toLowerCase())
      const record: ExtensionRecord = { extensionId: id, version: null, approvedDigests: [], installed: [] }
      for (const descriptor of packages as unknown[]) {
        const { version, digest } = readObject(descriptor, ['version', 'digest'])
        if (!isExtensionVersion(version) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || record.approvedDigests.includes(digest)) {
          throw invalidBackupArchive('按项备份含无效或重复的扩展产物：' + id)
        }
        const prefix = EXTENSIONS_PATH + '/' + extensionPackagePath(id, version, digest)
        if (!files.has(prefix + '/.keiko-install.json')) throw invalidBackupArchive('缺少扩展安装文件：' + id)
        const artifact = readExtensionArtifact(path.join(directory, prefix), id)
        verifyExtensionArtifact(artifact, version, digest, id)
        for (const file of artifact.files.keys()) {
          if (!files.delete(prefix + '/' + file)) throw invalidBackupArchive('扩展产物包含未登记文件：' + id)
        }
        record.version = version
        record.approvedDigests.push(digest)
        record.installed.push({ version, digest, package: artifact.package, packageName: id, publicFiles: artifact.publicFiles, installation: artifact.installation })
      }
      validateExtensionRecord(record)
      if (setting !== undefined) {
        readObject(setting, ['version', 'enabled', 'configVersion', 'config'])
        validateExtensionSetting(setting)
        const installed = record.installed.findLast((item) => item.version === setting.version)
        if (!installed || setting.enabled !== false) throw invalidBackupArchive('扩展配置引用无效或试图启用扩展：' + id)
        normalizeExtensionConfig(installed.package.keiko, setting.config, setting.configVersion)
        confirmedSettings.push([id, setting])
      }
      extensions.set(id, { record, setting })
    }
    settings.extensions = Object.fromEntries(confirmedSettings)
  }
  validateSettingsSchema(settings)

  const skills = new Map<string, SkillLockEntry | null>()
  if (raw.skills !== undefined) {
    const entries = readObject(raw.skills)
    const normalized = parseSkillLock(JSON.stringify({ skills: entries })).skills
    for (const [name, lock] of Object.entries(entries)) {
      if (name.length > 64 || !SKILL_NAME_PATTERN.test(name) ||
          (lock !== null && (!Object.hasOwn(normalized, name) || hashCanonicalRevision(normalized[name]) !== hashCanonicalRevision(lock))) ||
          !files.has(SKILLS_PATH + '/' + name + '/SKILL.md')) {
        throw invalidBackupArchive('按项备份含无效的 Skill 或锁记录：' + name)
      }
      skills.set(name, lock === null ? null : normalized[name]!)
    }
  }
  files.delete(DOCUMENT_PATH)
  for (const file of files) {
    const [, name, ...parts] = file.startsWith(SKILLS_PATH + '/') ? file.slice(SKILLS_PATH.length).split('/') : []
    if (!name || !skills.has(name) || !parts.length || parts.some((part) => part === '.git' || part === 'node_modules')) {
      throw invalidBackupArchive('按项备份包含范围之外的文件')
    }
  }
  return { settings, mcp, extensions, skills }
}

/** 预检按管理端的扫描规则确认每个 Skill 的正文、名称及资源限制。 */
export async function verifyScopedSkills(
  directory: string, backup: ReturnType<typeof readScopedBackup>, signal?: AbortSignal,
): Promise<void> {
  if (!backup.skills.size) return
  const scan = await scanSkillsDirectory(path.join(directory, SKILLS_PATH), 'user', { retainFiles: false, signal })
  if (scan.validPackages.length !== backup.skills.size || scan.validPackages.some((pkg) => !pkg.name || pkg.name !== pkg.relativeDir || !backup.skills.has(pkg.name))) {
    throw invalidBackupArchive('备份中的 Skill 未通过名称、正文或资源校验')
  }
}

/** 按目标当前状态生成只新增的计划。数据库、包目录或配置中的任何同名项均视为冲突。 */
export function planScopedRestore(
  paths: StoragePaths, globalStore: SqliteGlobalStore | undefined, userHome: string, backup: ReturnType<typeof readScopedBackup>,
): ScopedRestorePlan {
  const summary: BackupScopeSummary = { added: 0, conflicts: [] }
  const plan: ScopedRestorePlan = { summary, skillNames: [], extensions: [] }
  const readsSettings = Object.keys(backup.settings).length > 1
  const target: KeikoSettings = readsSettings ? readSettings(paths) : { version: 1 }
  const next: KeikoSettings = { ...target }
  const conflict = (scope: BackupScope, id: string) => summary.conflicts.push({ scope, id })
  let settingsChanged = false

  if (backup.settings.modelProviders) {
    const current = target.modelProviders ?? []
    const providerIds = new Set(current.map((item) => item.id))
    const incoming = backup.settings.modelProviders.filter((item) => {
      if (!providerIds.has(item.id)) return true
      conflict('providers', item.id)
      return false
    })
    if (incoming.length) {
      next.modelProviders = [...current, ...incoming]
      summary.added += incoming.length
      settingsChanged = true
    }
    const defaultModel = backup.settings.defaultModelId
    const targetAgent = configuredDefaultAgent(target)
    if (defaultModel && next.modelProviders?.some((provider) =>
      provider.enabled && provider.models.some((model) => model.enabled && provider.id + '/' + model.id === defaultModel),
    )) {
      if (target.defaultModelId !== undefined || targetAgent?.modelId !== undefined) {
        conflict('providers', 'settings.defaultModelId')
      } else {
        if (targetAgent && target.agents) {
          next.agents = target.agents.map((agent) => agent === targetAgent ? { ...agent, modelId: defaultModel } : agent)
        } else {
          next.defaultModelId = defaultModel
        }
        summary.added++
        settingsChanged = true
      }
    }
  }

  for (const key of ['limits', 'mcpCatalogLimits'] as const) {
    const existing = target[key] ?? {}
    const missing = Object.entries(backup.settings[key] ?? {}).filter(([name]) => {
      if (!Object.hasOwn(existing, name)) return true
      conflict('runtime', key + '.' + name)
      return false
    })
    if (missing.length) {
      next[key] = { ...existing, ...Object.fromEntries(missing) }
      summary.added += missing.length
      settingsChanged = true
    }
  }
  if (backup.settings.timeZone !== undefined) {
    if (target.timeZone === undefined) {
      next.timeZone = backup.settings.timeZone
      summary.added++
      settingsChanged = true
    } else conflict('runtime', 'timeZone')
  }

  if (backup.extensions.size) {
    if (!globalStore) throw new Error('扩展恢复需要目标全局存储')
    const ids = new Set([...globalStore.listExtensions().map((record) => record.extensionId), ...Object.keys(target.extensions ?? {})].map((id) => id.toLowerCase()))
    const occupied = directoryNames(paths.extensionsPath)
    const extensionSettings = new Map(Object.entries(target.extensions ?? {}))
    for (const [id, { record, setting }] of backup.extensions) {
      const encoded = encodeURIComponent(id)
      if (ids.has(id.toLowerCase()) || occupied.has(encoded.toLowerCase())) {
        conflict('extensions', id)
        continue
      }
      plan.extensions.push(record)
      if (setting) {
        extensionSettings.set(id, setting)
        settingsChanged = true
      }
      summary.added++
    }
    if (extensionSettings.size !== Object.keys(target.extensions ?? {}).length) next.extensions = Object.fromEntries(extensionSettings)
  }
  if (settingsChanged) {
    validateSettingsSchema(next)
    plan.settings = next
  }

  if (backup.mcp && Object.keys(backup.mcp.mcpServers).length) {
    const targetMcp = new McpJsonConfigStore(paths.mcpConfigFilePath).read()
    const additions = Object.entries(backup.mcp.mcpServers).filter(([id]) => {
      if (!Object.hasOwn(targetMcp.mcpServers, id)) return true
      conflict('mcp', id)
      return false
    })
    if (additions.length) {
      plan.mcp = serializeMcpJsonDocument({ version: 1, mcpServers: { ...targetMcp.mcpServers, ...Object.fromEntries(additions) } })
      summary.added += additions.length
    }
  }

  if (backup.skills.size) {
    const { root, lock } = skillPaths(userHome)
    const names = targetSkillNames(root)
    const occupied = directoryNames(root)
    const current = readSkillLockFile(lock)
    let lockDoc: Record<string, unknown> = { version: 2, skills: {} }
    if (current) {
      try { lockDoc = readObject(JSON.parse(current)) }
      catch { throw invalidBackupArchive('目标实例的全局 Skill 锁记录格式无效') }
    }
    const entries = readObject(lockDoc.skills)
    const additions: [string, SkillLockEntry][] = []
    for (const [name, item] of backup.skills) {
      if (names === null || names.has(name) || occupied.has(name) || Object.hasOwn(entries, name)) {
        conflict('skills', name)
        continue
      }
      plan.skillNames.push(name)
      if (item) additions.push([name, item])
      summary.added++
    }
    if (additions.length) plan.skillLock = { ...lockDoc, skills: { ...entries, ...Object.fromEntries(additions) } }
  }
  return plan
}

/** 返回两个全局 Skill 位置；不解析任何来自归档的绝对路径。 */
export function skillPaths(userHome: string) {
  const home = path.join(canonicalizeHostPath(userHome), '.agents')
  if (optionalStat(home)) assertDirectory(home)
  return { root: path.join(home, 'skills'), lock: path.join(home, '.skill-lock.json') }
}

/** 返回按项归档中已校验标识对应的资源路径。 */
export function scopedAssetPaths(staged: string, scope: 'extensions' | 'skills', id: string): string {
  return scope === 'extensions' ? path.join(staged, EXTENSIONS_PATH, encodeURIComponent(id)) : path.join(staged, SKILLS_PATH, id)
}

/** 使用与宿主配置文件一致的 UTF-8 JSON 编码。 */
export function encodeScopedJson(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
}

/** 核对包身份、内容摘要和安装授权范围。 */
function verifyExtensionArtifact(artifact: ReturnType<typeof readExtensionArtifact>, version: string, digest: string, id: string): void {
  const declared = new Set(normalizeExtensionPermissions(artifact.package.keiko.permissions))
  const approved = normalizeExtensionPermissions(artifact.installation.approvedPermissions)
  if (artifact.digest !== digest || artifact.package.version !== version || approved.some((permission) => !declared.has(permission))) {
    throw invalidBackupArchive('扩展产物校验失败：' + id + '@' + version)
  }
}

function extensionPackagePath(id: string, version: string, digest: string): string {
  return [encodeURIComponent(id), 'packages', version, digest].join('/')
}

function readObject(value: unknown, allowed?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || allowed && Object.keys(value).some((key) => !allowed.includes(key))) {
    throw invalidBackupArchive('按项备份的配置对象包含未知字段或类型错误')
  }
  return value as Record<string, unknown>
}

/** 按 Gateway 启动顺序选择磁盘设置中的默认 Agent。 */
function configuredDefaultAgent(settings: KeikoSettings) {
  if (!settings.agents) return undefined
  const id = normalizeAgentId(settings.defaultAgentId ?? 'main')
  return settings.agents.find((agent) => normalizeAgentId(agent.id) === id) ?? settings.agents[0]
}

function readSettings(paths: StoragePaths): KeikoSettings {
  const stat = optionalStat(paths.settingsFilePath)
  if (stat && !stat.isFile()) throw invalidBackupArchive('当前 keiko.json 不是常规文件')
  return new SettingsManager(paths.settingsFilePath).loadSettings({ createIfMissing: false })
}

function readSkillLockFile(file: string): string | undefined {
  const stat = optionalStat(file)
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > MAX_DOCUMENT_BYTES) throw invalidBackupArchive('Skill 锁记录的文件类型或大小无效')
  return fs.readFileSync(file, 'utf8')
}

function optionalStat(target: string): fs.Stats | undefined {
  return fs.lstatSync(target, { throwIfNoEntry: false })
}

function assertDirectory(target: string): void {
  if (!fs.lstatSync(target).isDirectory()) throw invalidBackupArchive('备份资产路径必须是实际目录')
}

function directoryNames(root: string): Set<string> {
  if (!optionalStat(root)) return new Set()
  assertDirectory(root)
  return new Set(fs.readdirSync(root).map((name) => name.toLowerCase()))
}

/** 离线冲突检测沿用 Skill 的发现边界，按正文名称保护手工以其他目录名安装的技能。 */
function targetSkillNames(root: string): Set<string> | null {
  const names = new Set<string>()
  if (!optionalStat(root)) return names
  assertDirectory(root)
  const queue = [{ directory: root, depth: 0 }]
  let seen = 0
  for (const { directory, depth } of queue) {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
    seen += entries.length
    if (seen > MAX_SCAN_ENTRIES) return null
    if (entries.some((entry) => entry.name === 'SKILL.md' && entry.isFile())) {
      if (depth === 0) return null
      const entry = path.join(directory, 'SKILL.md')
      if (fs.lstatSync(entry).size <= MAX_ENTRY_BYTES) {
        try { names.add(parseSkillDocument(fs.readFileSync(entry)).name) }
        catch { /* 无法使用的 Skill 仍由其目录名保护。 */ }
      }
      continue
    }
    if (depth < MAX_SCAN_DEPTH) {
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          queue.push({ directory: path.join(directory, entry.name), depth: depth + 1 })
        }
      }
    }
  }
  return names
}
