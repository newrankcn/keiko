import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BACKUP_SCOPES, GATEWAY_ERROR_CODES, type BackupScope } from '@keiko/protocol/gateway'
import { EXTENSION_API_VERSION } from '@keiko/protocol/extension/host'
import { computeSkillFilesHash, collectPackageFiles } from '../src/infrastructure/agent-skill-store.js'
import { BACKUP_RESTORE_DIR, applyPendingBackupRestore } from '../src/infrastructure/backup/backup-apply.js'
import { decryptBackupFile } from '../src/infrastructure/backup/backup-crypto.js'
import { parseBackupManifest } from '../src/infrastructure/backup/backup-manifest.js'
import { BackupService } from '../src/infrastructure/backup/backup-service.js'
import { extractBackupTarGz } from '../src/infrastructure/backup/backup-tar.js'
import { AgentStoreManager } from '../src/infrastructure/database/agent-store-manager.js'
import { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import { readExtensionArtifact } from '../src/infrastructure/extension-artifacts.js'
import { StorageInstanceLock } from '../src/infrastructure/instance-lock.js'
import { McpJsonConfigStore } from '../src/infrastructure/mcp-config-store.js'
import { ModelCredentialStore } from '../src/infrastructure/model-credential-store.js'
import { SettingsManager, type ModelProviderSetting } from '../src/infrastructure/settings-manager.js'
import { initializeStorageDirectories, resolveStoragePaths } from '../src/infrastructure/storage-path.js'
import { registerGatewayResponses } from '../src/transport/http/response.js'
import { registerBackupRoutes } from '../src/transport/http/routes/backup.js'

const extensionId = '@example/backup-fixture'
const version = '1.0.0'
const model: ModelProviderSetting = {
  id: 'example', name: '源提供商', api: 'openai-responses', baseUrl: 'https://models.example.test/v1', enabled: true,
  models: [{ id: 'example-model', name: 'Example Model', enabled: true, capabilities: ['tools'], maxOutputTokens: 8192 }],
}
const defaultModelId = `${model.id}/${model.models[0]!.id}`
const tempDirs: string[] = []
const cleanups: (() => void)[] = []

function tempDir() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-backup-test-')))
  tempDirs.push(directory)
  return directory
}

function fixture() {
  const root = tempDir()
  const userHome = path.join(root, 'home')
  fs.mkdirSync(userHome, { mode: 0o700 })
  const dataRoot = path.join(root, 'data-root')
  const paths = resolveStoragePaths({ dataRoot, dbPath: path.join(dataRoot, 'data', 'keiko.sqlite'), env: 'production' })
  initializeStorageDirectories(paths)
  const lock = new StorageInstanceLock(paths)
  lock.acquire()
  const global = new SqliteGlobalStore(paths, lock)
  const agents = new AgentStoreManager(paths, ['main'])
  const settings = new SettingsManager(paths.settingsFilePath)
  const backup = new BackupService({ globalStore: global, agentStores: agents, userHome, paths, runtimeMode: 'service' })
  let stopped = false
  const stop = () => {
    if (stopped) return
    backup.stop()
    agents.close()
    global.close()
    lock.release()
    stopped = true
  }
  cleanups.push(stop)
  const restart = () => {
    stop()
    lock.acquire()
    try { return applyPendingBackupRestore(paths, lock, userHome) }
    finally { lock.release() }
  }
  const installedExtensions = () => {
    lock.acquire()
    try {
      const reopened = new SqliteGlobalStore(paths, lock)
      try { return reopened.listExtensions() }
      finally { reopened.close() }
    } finally { lock.release() }
  }
  return { paths, lock, userHome, global, settings, backup, restart, installedExtensions }
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
}

function skillDirectory(userHome: string, name: string) {
  return path.join(userHome, '.agents', 'skills', name)
}

function writeSkill(userHome: string, directoryName: string, name: string, body: string) {
  const directory = skillDirectory(userHome, directoryName)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Test skill\n---\n\n${body}\n`)
  return directory
}

function extensionDirectory(data: ReturnType<typeof fixture>) {
  return path.join(data.paths.extensionsPath, encodeURIComponent(extensionId))
}

async function populate(source: ReturnType<typeof fixture>) {
  const artifactInput = path.join(source.paths.cachePath, 'extension-fixture')
  const packageRoot = path.join(artifactInput, 'node_modules', extensionId)
  writeJson(path.join(packageRoot, 'package.json'), {
    name: extensionId, version, type: 'module', exports: './index.js', engines: { keiko: '*' },
    keiko: {
      manifestVersion: 1, api: EXTENSION_API_VERSION,
      contributes: { configuration: { schemaVersion: 1, schema: { type: 'object', properties: { endpoint: { type: 'string' } }, additionalProperties: false } } },
    },
  })
  fs.writeFileSync(path.join(packageRoot, 'index.js'), 'export function activate() {}')
  writeJson(path.join(artifactInput, '.keiko-install.json'), {
    version: 1, packagePath: `node_modules/${extensionId}`,
    installation: { source: { kind: 'registry', spec: `${extensionId}@${version}` }, packageIntegrity: 'test-integrity', dependencies: [], approvedPermissions: [] },
  })
  const artifact = readExtensionArtifact(artifactInput, extensionId)
  const destination = path.join(extensionDirectory(source), 'packages', version, artifact.digest)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.renameSync(artifactInput, destination)
  source.global.saveExtension({
    extensionId, version, approvedDigests: [artifact.digest],
    installed: [{ version, digest: artifact.digest, packageName: extensionId, package: artifact.package, publicFiles: artifact.publicFiles, installation: artifact.installation }],
    unknownClientWrites: ['in-flight-write'],
  })
  writeJson(path.join(extensionDirectory(source), 'data', '.keiko-secrets.json'), { test: 'extension-secret-fixture' })
  new ModelCredentialStore(source.paths.modelCredentialsFilePath).set(model.id, 'provider-secret-fixture')
  source.settings.saveSettings({
    modelProviders: [model], defaultModelId, timeZone: 'UTC', limits: { maxModelTurns: 15 }, mcpCatalogLimits: { maxTools: 12 },
    extensions: { [extensionId]: { version, enabled: true, configVersion: 1, config: { endpoint: 'local-value' } } },
  })
  new McpJsonConfigStore(source.paths.mcpConfigFilePath).writeServer('example', {
    name: '源 MCP', enabled: true, transport: { type: 'streamable-http', url: 'https://mcp.example.test/mcp', headerKeys: ['Authorization'] },
    credentials: { Authorization: 'mcp-secret-fixture' },
  })
  const skill = writeSkill(source.userHome, 'manually-named-folder', 'example-skill', '源 Skill')
  fs.writeFileSync(path.join(skill, 'sample.txt'), 'Skill resource')
  writeJson(path.join(source.userHome, '.agents', '.skill-lock.json'), {
    version: 2, skills: { 'example-skill': { source: 'test-fixture', sourceType: 'manual', computedHash: computeSkillFilesHash(await collectPackageFiles(skill)), installedAt: '2025-01-01T00:00:00.000Z' } },
  })
  return artifact.digest
}

async function download(from: BackupService, scopes?: readonly BackupScope[], passphrase?: string) {
  const exported = await from.createExportStream(passphrase, undefined, scopes)
  return buffer(exported.stream)
}

function upload(to: BackupService, bytes: Buffer) {
  const session = to.initUpload('test.keiko-backup', bytes.length)
  for (let index = 0; index < session.totalChunks; index++) {
    to.appendUploadChunk(session.uploadId, index, bytes.subarray(index * session.chunkSize, (index + 1) * session.chunkSize))
  }
  return session.uploadId
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('备份范围', () => {
  it('从原 HTTP 入口选范围并返回预检摘要', async () => {
    const source = fixture()
    source.settings.saveSettings({ modelProviders: [model] })
    const app = Fastify()
    try {
      registerGatewayResponses(app)
      await registerBackupRoutes(app, source.backup)
      const status = await app.inject({ method: 'GET', url: '/v1/system/backups/status' })
      expect(status.json().data.supportedScopes).toEqual(BACKUP_SCOPES)
      const rejected = await app.inject({ method: 'POST', url: '/v1/system/backups/export', payload: { scopes: [] } })
      expect(rejected.statusCode).toBe(400)
      const exported = await app.inject({ method: 'POST', url: '/v1/system/backups/export', payload: { scopes: ['providers'] } })
      expect(exported.statusCode).toBe(200)
      expect(exported.headers['cache-control']).toBe('no-store')
      expect(exported.headers['content-type']).toBe('application/octet-stream')
      const uploadId = upload(source.backup, exported.rawPayload)
      const inspected = await app.inject({ method: 'POST', url: '/v1/system/backups/restore/inspect', payload: { uploadId } })
      expect(inspected.statusCode).toBe(200)
      expect(inspected.json().data).toMatchObject({
        manifest: { scopes: ['providers'] },
        scopeSummary: { added: 0, conflicts: [{ scope: 'providers', id: 'example' }] },
      })
    } finally {
      await app.close()
    }
  })

  it('验证范围参数并按白名单独立收集五个范围', async () => {
    const source = fixture()
    await populate(source)
    for (const invalid of [null, [], ['providers', 'providers'], ['unknown'], 'providers']) {
      await expect(source.backup.createExportStream(undefined, undefined, invalid)).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    }
    const snapshot = vi.spyOn(source.global, 'getDatabase')
    for (const scope of BACKUP_SCOPES) {
      const temporary = tempDir()
      const archivePath = path.join(temporary, 'archive')
      fs.writeFileSync(archivePath, await download(source.backup, [scope]))
      const staged = path.join(temporary, 'staged')
      const header = await decryptBackupFile(archivePath, undefined, async (stream) => {
        const extracted = await extractBackupTarGz(stream, staged)
        expect(parseBackupManifest(extracted.manifestRaw!)).toMatchObject({ scopes: [scope], databases: [] })
        for (const name of extracted.files.keys()) {
          expect(name === 'payload/scoped.json' || scope === 'skills' && name.startsWith('external/global-skills/skills/example-skill/') ||
            scope === 'extensions' && name.startsWith(`payload/extensions/${encodeURIComponent(extensionId)}/packages/`)).toBe(true)
        }
      })
      expect(header.formatVersion).toBe(2)
      const file = fs.readFileSync(path.join(staged, 'payload/scoped.json'), 'utf8')
      expect(Object.keys(JSON.parse(file))).toEqual([scope])
      expect(file).not.toContain('secret-fixture')
    }
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('复用加密上传和预检，将所选配置加入新实例，保留目标凭据与数据', async () => {
    const source = fixture()
    const digest = await populate(source)
    const target = fixture()
    const passphrase = 'test-backup-key'
    target.settings.saveSettings({ logging: { level: 'warn' }, limits: { maxModelTurns: 3 } })
    const gatewayToken = path.join(target.paths.configPath, 'gateway-token')
    fs.writeFileSync(gatewayToken, 'target-token')
    await target.global.createProject({ id: 'target-project', name: 'Target', directory: target.paths.dataRoot, createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' })
    const uploadId = upload(target.backup, await download(source.backup, BACKUP_SCOPES, passphrase))
    await expect(target.backup.inspectRestore(uploadId)).rejects.toMatchObject({ code: GATEWAY_ERROR_CODES.BACKUP_PASSPHRASE_REQUIRED })
    const inspection = await target.backup.inspectRestore(uploadId, passphrase)
    expect(inspection).toMatchObject({ encrypted: true, canApply: true, manifest: { formatVersion: 2, scopes: BACKUP_SCOPES } })
    expect(inspection.scopeSummary?.conflicts).toEqual([{ scope: 'runtime', id: 'limits.maxModelTurns' }])
    expect(target.global.listExtensions()).toEqual([])
    const key = 'apply-test'
    const pending = target.backup.applyRestore(inspection.restoreId, { preserveGatewayToken: false }, key)
    expect(pending.pendingRestore).toMatchObject({ preserveGatewayToken: true, scopes: BACKUP_SCOPES })
    expect(target.backup.applyRestore(inspection.restoreId, {}, key)).toEqual(pending)
    expect(target.restart()).toMatchObject({ status: 'succeeded', scopeSummary: inspection.scopeSummary })
    expect(target.settings.loadSettings()).toMatchObject({ modelProviders: [model], defaultModelId, timeZone: 'UTC', logging: { level: 'warn' }, limits: { maxModelTurns: 3 }, mcpCatalogLimits: { maxTools: 12 }, extensions: { [extensionId]: { enabled: false, config: { endpoint: 'local-value' } } } })
    expect(target.installedExtensions()).toMatchObject([{ extensionId, version, approvedDigests: [digest] }])
    expect(target.installedExtensions()[0]?.unknownClientWrites).toBeUndefined()
    expect(readExtensionArtifact(path.join(extensionDirectory(target), 'packages', version, digest)).digest).toBe(digest)
    expect(fs.existsSync(path.join(extensionDirectory(target), 'data'))).toBe(false)
    expect(fs.readFileSync(path.join(skillDirectory(target.userHome, 'example-skill'), 'sample.txt'), 'utf8')).toBe('Skill resource')
    const lockFile = path.join(target.userHome, '.agents/.skill-lock.json')
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf8')).skills['example-skill'].source).toBe('test-fixture')
    expect(new McpJsonConfigStore(target.paths.mcpConfigFilePath).getServer('example')).toMatchObject({ enabled: false, credentials: { Authorization: '' } })
    expect(fs.existsSync(target.paths.modelCredentialsFilePath)).toBe(false)
    expect(fs.readFileSync(gatewayToken, 'utf8')).toBe('target-token')
    target.lock.acquire()
    try {
      const reopened = new SqliteGlobalStore(target.paths, target.lock)
      try { expect(await reopened.getProject('target-project')).toMatchObject({ name: 'Target' }) }
      finally { reopened.close() }
    } finally { target.lock.release() }
  })

  it.each([false, true])('迁移默认 Agent 的模型引用，目标已有绑定 %s', async (alreadyBound) => {
    const source = fixture()
    source.settings.saveSettings({
      modelProviders: [model], defaultAgentId: 'assistant',
      agents: [{ id: 'main' }, { id: 'Assistant', modelId: defaultModelId }],
    })
    const target = fixture()
    const other = { ...model, id: 'target-only' }
    const currentModelId = other.id + '/' + other.models[0]!.id
    const extensionTools = { 'ext/sample/lookup': 'deny' }
    const companion = { layout: 'grid' }
    fs.writeFileSync(target.paths.settingsFilePath, JSON.stringify({
      version: 1, modelProviders: [other], defaultAgentId: 'main', companion,
      agents: [{ id: 'main', ...(alreadyBound ? { modelId: currentModelId } : {}), extensionTools }, { id: 'other', panel: 'list' }],
    }))
    const inspection = await target.backup.inspectRestore(upload(target.backup, await download(source.backup, ['providers'])))
    expect(inspection.scopeSummary).toEqual(alreadyBound
      ? { added: 1, conflicts: [{ scope: 'providers', id: 'settings.defaultModelId' }] }
      : { added: 2, conflicts: [] })
    target.backup.applyRestore(inspection.restoreId, {}, 'apply-test')
    expect(target.restart()).toMatchObject({ status: 'succeeded' })
    const settings = target.settings.loadSettings()
    const modelId = alreadyBound ? currentModelId : defaultModelId
    expect(settings.agents).toEqual([{ id: 'main', modelId }, { id: 'other' }])
    expect(settings.defaultModelId).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(target.paths.settingsFilePath, 'utf8'))).toMatchObject({ companion,
      agents: [{ id: 'main', modelId, extensionTools }, { id: 'other', panel: 'list' }],
    })
  })

  it('保留同名目标配置、手工目录中的 Skill，并在重启时检查预检后新增的冲突', async () => {
    const source = fixture()
    await populate(source)
    const target = fixture()
    target.settings.saveSettings({ modelProviders: [{ ...model, name: '目标提供商' }], defaultModelId: '' })
    const skill = writeSkill(target.userHome, 'another-folder-name', 'example-skill', '目标 Skill')
    const inspection = await target.backup.inspectRestore(upload(target.backup, await download(source.backup, ['providers', 'extensions', 'skills'])))
    expect(inspection.scopeSummary).toEqual({ added: 1, conflicts: [
      { scope: 'providers', id: 'example' }, { scope: 'providers', id: 'settings.defaultModelId' }, { scope: 'skills', id: 'example-skill' },
    ] })
    fs.mkdirSync(extensionDirectory(target))
    const existing = path.join(extensionDirectory(target), 'existing.txt')
    fs.writeFileSync(existing, 'target extension data')
    target.backup.applyRestore(inspection.restoreId, {}, 'apply-test')
    expect(target.restart()).toMatchObject({ status: 'succeeded', scopeSummary: { added: 0, conflicts: expect.arrayContaining([{ scope: 'extensions', id: extensionId }]) } })
    expect(target.settings.loadSettings()).toMatchObject({ modelProviders: [{ name: '目标提供商' }], defaultModelId: '' })
    expect(fs.readFileSync(existing, 'utf8')).toBe('target extension data')
    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8')).toContain('目标 Skill')
    expect(fs.existsSync(skillDirectory(target.userHome, 'example-skill'))).toBe(false)
  })

  it('配置写入失败时回滚已经发布的扩展包、安装记录和配置', async () => {
    const source = fixture()
    await populate(source)
    const target = fixture()
    target.settings.saveSettings({ timeZone: 'system' })
    const before = fs.readFileSync(target.paths.settingsFilePath)
    const inspection = await target.backup.inspectRestore(upload(target.backup, await download(source.backup, ['providers', 'extensions', 'mcp', 'skills'])))
    target.backup.applyRestore(inspection.restoreId, {}, 'apply-test')
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === target.paths.mcpConfigFilePath) {
        expect(fs.existsSync(extensionDirectory(target))).toBe(true)
        throw new Error('injected config write failure')
      }
      rename(from, to)
    })
    expect(target.restart()).toMatchObject({ status: 'failed', errorMessage: 'injected config write failure' })
    expect(target.installedExtensions()).toEqual([])
    expect(fs.existsSync(extensionDirectory(target))).toBe(false)
    expect(fs.existsSync(skillDirectory(target.userHome, 'example-skill'))).toBe(false)
    expect(fs.readFileSync(target.paths.settingsFilePath)).toEqual(before)
  })

  it('持锁恢复时拒绝暂存区中的未登记资源', async () => {
    const source = fixture()
    await populate(source)
    const target = fixture()
    const inspection = await target.backup.inspectRestore(upload(target.backup, await download(source.backup, ['skills'])))
    target.backup.applyRestore(inspection.restoreId, {}, 'apply-test')
    const staged = path.join(target.paths.runtimePath, BACKUP_RESTORE_DIR, inspection.restoreId, 'staged')
    fs.writeFileSync(path.join(staged, 'external/global-skills/skills/example-skill/extra.txt'), 'unlisted fixture')
    expect(target.restart()).toMatchObject({ status: 'failed', errorCode: GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID })
    expect(fs.existsSync(skillDirectory(target.userHome, 'example-skill'))).toBe(false)
  })

  it('重新核对已提交预检的归档清单', async () => {
    const source = fixture()
    source.settings.saveSettings({ timeZone: 'UTC' })
    const target = fixture()
    const inspection = await target.backup.inspectRestore(upload(target.backup, await download(source.backup, ['runtime'])))
    target.backup.applyRestore(inspection.restoreId, {}, 'apply-test')
    const staged = path.join(target.paths.runtimePath, BACKUP_RESTORE_DIR, inspection.restoreId, 'staged')
    fs.appendFileSync(path.join(staged, 'manifest.json'), '\n')
    expect(target.restart()).toMatchObject({ status: 'failed', errorCode: GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID })
    expect(fs.existsSync(target.paths.settingsFilePath)).toBe(false)
  })

  it('拒绝程序不认识的容器版本', async () => {
    const target = fixture()
    const header = Buffer.from(JSON.stringify({ format: 'keiko-backup', formatVersion: 3, encrypted: false }))
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(header.length)
    const uploadId = upload(target.backup, Buffer.concat([prefix, header]))
    await expect(target.backup.inspectRestore(uploadId)).rejects.toMatchObject({ code: GATEWAY_ERROR_CODES.BACKUP_VERSION_INCOMPATIBLE })
  })

  it.each([undefined, 'test-backup-key'])('省略范围时兼容 v1 全量恢复，口令 %s', async (passphrase) => {
    const source = fixture()
    source.settings.saveSettings({ timeZone: 'UTC' })
    fs.writeFileSync(path.join(source.paths.configPath, 'gateway-token'), 'source-token')
    const target = fixture()
    const gatewayToken = path.join(target.paths.configPath, 'gateway-token')
    fs.writeFileSync(gatewayToken, 'target-token')
    const archive = await download(source.backup, undefined, passphrase)
    expect(JSON.parse(archive.subarray(4, 4 + archive.readUInt32BE(0)).toString('utf8'))).toMatchObject({ formatVersion: 1, encrypted: Boolean(passphrase) })
    const inspection = await target.backup.inspectRestore(upload(target.backup, archive), passphrase)
    expect(inspection).toMatchObject({ canApply: true, manifest: { formatVersion: 1, counts: { agents: 1 } } })
    expect(inspection.manifest.scopes).toBeUndefined()
    target.backup.applyRestore(inspection.restoreId, {}, 'apply-test')
    expect(target.restart()).toMatchObject({ status: 'succeeded' })
    expect(target.settings.loadSettings().timeZone).toBe('UTC')
    expect(fs.readFileSync(gatewayToken, 'utf8')).toBe('target-token')
  })
})
