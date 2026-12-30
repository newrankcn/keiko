import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildKeikoSessionKey, createSessionFileRef, DEFAULT_AGENT_LIMITS, type RunExecutionConfig, type Session, type ToolResult } from '@keiko/protocol'
import { PiConversationStore } from '@keiko/pi-runtime'
import { AgentStoreManager } from '../src/infrastructure/database/agent-store-manager.js'
import { SqliteConversationEntries } from '../src/infrastructure/database/sqlite-conversation-entries.js'
import { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { StorageFacade } from '../src/infrastructure/database/storage-facade.js'
import { StorageInstanceLock } from '../src/infrastructure/instance-lock.js'
import { BackupService } from '../src/infrastructure/backup/backup-service.js'
import { applyPendingBackupRestore } from '../src/infrastructure/backup/backup-apply.js'
import { initializeStorageDirectories, resolveSessionStorageDirectory, resolveStoragePaths } from '../src/infrastructure/storage-path.js'
import { SandboxFileStore } from '../src/infrastructure/sandbox/sandbox-file-store.js'

const cleanup: Array<() => void> = []
const signal = new AbortController().signal
const name = 'mcp/sales/query'
const data = JSON.stringify({ results: [{ note: '报表😀', value: '[REDACTED]' }] }, null, 2)
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

/** 临时根目录和真实 SQLite 事务；不启动 Gateway、模型或网络服务。 */
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-file-ref-')))
  const userHome = path.join(root, 'home')
  fs.mkdirSync(userHome)
  const paths = resolveStoragePaths({ dataRoot: path.join(root, 'data'), env: 'production' })
  initializeStorageDirectories(paths)
  const open = () => {
    const lock = new StorageInstanceLock(paths)
    lock.acquire()
    const globalStore = new SqliteGlobalStore(paths, lock)
    const agents = new AgentStoreManager(paths, ['main', 'other'])
    const db = agents.getDatabase('main')
    const conversation = new PiConversationStore(new SqliteConversationEntries(agents))
    const coordinator = new StorageCoordinator()
    const store = new StorageFacade(globalStore, agents, coordinator, () => false, undefined, () => false, conversation)
    store.installSessionDeletions({ find: () => null, list: () => [], assertCreationKeyUnused: () => undefined, prepare: () => { throw new Error('unused') } })
    const files = new SandboxFileStore(paths, agents, store, coordinator)
    store.installToolResultFileCommitter((session, ids, mcp) => files.commitStagedFilesInTransaction(session, ids, mcp),
      (session, ids) => files.discardStagedFiles(session, ids), (session) => files.reclaimRevokedSessionFiles(session))
    const backup = new BackupService({ paths, globalStore, agentStores: agents, userHome, runtimeMode: 'service' })
    const close = () => {
      backup.stop()
      agents.close()
      globalStore.close()
      lock.release()
    }
    return { db, store, files, backup, conversation, close }
  }
  let services = open()
  cleanup.push(() => { services.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const restore = () => {
    const previous = services
    previous.close()
    const lock = new StorageInstanceLock(paths)
    lock.acquire()
    let receipt
    try { receipt = applyPendingBackupRestore(paths, lock, userHome) }
    finally { lock.release(); services = open() }
    return receipt
  }
  const makeSession = (id: string, agentId = 'main') => services.store.createSession({ id, agentId, title: 'Fixture',
    sessionKey: buildKeikoSessionKey(agentId, id), executionMode: 'host', projectId: null,
    createdAt: new Date().toISOString(), mode: 'normal', status: 'active' })
  const stage = (session: Session, runId: string, toolCallId: string) => services.files.stageMcpStructuredResult({ ...scope(session, runId),
    toolCallId, serverId: 'sales', toolName: 'query', jsonText: data, signal })
  const directory = (session: Session) => path.join(resolveSessionStorageDirectory(paths, session.agentId, session.id), 'session-files')
  return { paths, get services() { return services }, restore, makeSession, stage, directory }
}

function scope(session: Session, runId: string) {
  return { agentId: session.agentId, sessionId: session.id, runId, executionMode: 'host' as const }
}

async function start(f: ReturnType<typeof fixture>, session: Session, runId: string, nested = false) {
  const { store, conversation } = f.services
  const now = new Date().toISOString()
  const config: RunExecutionConfig = { ...scope(session, runId), modelId: 'offline', modelConfigFingerprint: 'fixture', systemPrompt: '',
    workingDirectory: { path: null, workDirectory: null }, accessPolicy: { version: 1, mode: 'full', rulesVersion: 'fixture' },
    resourceAccess: { version: 2, allowedRoots: [], autoAllowedRoots: [], enabledTools: ['read'], toolPolicy: {} },
    toolVersions: { read: 'builtin' }, limits: DEFAULT_AGENT_LIMITS,
    execution: { version: 1, baseSessionKey: session.sessionKey, runtimeKey: session.sessionKey, origin: { kind: 'local' } } }
  await store.createRunAtomic({ config, run: { ...scope(session, runId), id: runId, execution: config.execution, status: 'running',
    input: 'fixture', modelTurns: 0, createdAt: now, updatedAt: now, result: null, errorReason: null },
    createdEvent: { runId, seq: 1, type: 'run.created', timestamp: now, data: { runId, sessionId: session.id } },
    userMessage: { id: `input-${runId}`, sessionId: session.id, runId, role: 'user', recordId: '0', content: 'fixture', createdAt: now } })
  const parent = nested ? 'code' : undefined
  const toolCallId = 'dataset'
  const rawCall = { toolCallId: parent ?? toolCallId, name: parent ? 'codemode' : name, arguments: '{}' }
  const manager = await conversation.open(session, f.paths.dataRoot, runId)
  manager.appendMessage({ role: 'assistant', api: 'openai-responses', provider: 'openai', model: 'offline', stopReason: 'toolUse',
    timestamp: Date.parse(now), content: [{ type: 'toolCall', id: rawCall.toolCallId, name: rawCall.name, arguments: {} }],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
  await store.saveMessageAtomic({ id: `assistant-${runId}`, sessionId: session.id, runId, recordId: '0', role: 'assistant', createdAt: now,
    content: '', toolCalls: [rawCall] }, undefined, { requireNative: true })
  if (parent) await store.recordToolInvocation({ ...rawCall, runId, status: 'running' })
  await store.recordToolInvocation({ runId, toolCallId, parentToolCallId: parent, name, arguments: '{}', status: 'running',
    mcpServerId: 'sales', mcpCredentialVersion: 1, mcpConfigFingerprint: 'fixture' })
  const commit = (result: ToolResult, child = nested, fileCommitSignal?: AbortSignal) => store.saveToolResultAtomic({
    runId, toolCallId: result.toolCallId, result, fileCommitSignal,
    ...(child ? {} : { toolMessage: { id: `message-${result.toolCallId}`, sessionId: session.id, runId, recordId: '0', role: 'tool', content: result.output,
      toolCallId: result.toolCallId, createdAt: now } }),
    event: { runId, seq: 0, type: 'tool.finished', timestamp: now, data: { toolCallId: result.toolCallId, status: result.status } } })
  const read = (id: string) => f.services.files.readSessionFile(scope(session, runId), id, {}, 4096, signal)
  const finish = async () => {
    await store.transitionRunStatus({ runId, fromStatuses: ['running'], toStatus: 'completed',
      event: { runId, seq: 0, type: 'run.completed', timestamp: now, data: { result: 'done' } } })
    conversation.detach(session.id)
  }
  return { config, toolCallId, read, commit, finish }
}

function result(toolCallId: string, file?: { fileId: string; byteSize: number }): ToolResult {
  return { toolCallId, status: 'succeeded', isTruncated: false, durationMs: 0,
    output: file ? JSON.stringify({ fileRef: createSessionFileRef(file.fileId, file.byteSize), text: '独立说明' }) : 'done',
    ...(file ? { stagedFileIds: [file.fileId] } : {}) }
}

describe('MCP 会话文件的原子事实', () => {
  it('子调用成功后即能读回；父脚本失败、同形文本和跨会话/Agent 不会改变可读权限', async () => {
    const f = fixture()
    const s = await f.makeSession('session-a')
    const r = await start(f, s, 'main-run', true)
    const staged = await f.stage(s, 'main-run', r.toolCallId)
    await expect(r.read(staged.fileId)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const ready = await r.commit(result(r.toolCallId, staged))
    expect(ready).toMatchObject({ status: 'succeeded', fileRef: createSessionFileRef(staged.fileId, staged.byteSize) })
    expect(ready.stagedFileIds).toBeUndefined()
    expect(ready.attachments).toBeUndefined()
    const forged = await r.commit({ ...result('code'), status: 'failed', output: ready.output }, false)
    expect(forged.fileRef).toBeUndefined()
    expect((await f.services.store.getToolInvocation('main-run', r.toolCallId))?.result?.fileRef).toEqual(ready.fileRef)
    await expect(r.read(staged.fileId)).resolves.toEqual({ text: data, next: null })
    expect(await f.services.files.listFiles(s.id)).toEqual([])
    await expect(f.services.files.readFileContent(s.id, staged.fileId)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    for (const other of [await f.makeSession('session-b'), await f.makeSession('session-c', 'other')]) {
      const run = await start(f, other, `run-${other.id}`)
      await expect(run.read(staged.fileId)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    }
    fs.writeFileSync(path.join(f.directory(s), `${staged.fileId}.json`), data.replace('报表', '测试'))
    await expect(r.read(staged.fileId)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    await expect(f.services.backup.createExportStream()).rejects.toMatchObject({ code: 'BACKUP_FAILED' })
  })

  it('回滚本地成果提交后只记录稳定失败，并清理原件和暂存；已取消时也不发布', async () => {
    const f = fixture()
    for (const scenario of ['rollback', 'cancel', 'script-abort', 'shutdown'] as const) {
      const s = await f.makeSession(`session-${scenario}`)
      const nested = scenario === 'script-abort'
      const r = await start(f, s, `run-${scenario}`, nested)
      const staged = await f.stage(s, `run-${scenario}`, r.toolCallId)
      if (scenario === 'cancel') await f.services.store.transitionRunStatus({ runId: `run-${scenario}`, fromStatuses: ['running'], toStatus: 'cancelling' })
      if (scenario === 'rollback') vi.spyOn(f.services.conversation, 'persistToolResult').mockImplementationOnce(() => { throw new Error('private rollback failure') })
      const commitSignal = scenario === 'script-abort' || scenario === 'shutdown' ? AbortSignal.abort(scenario) : undefined
      const output = 'MCP 调用已返回，本地未保存结果文件。'
      const errorCode = scenario === 'cancel' || scenario === 'script-abort' ? 'TOOL_CANCELLED' : 'MCP_RESULT_DELIVERY_FAILED'
      if (scenario === 'script-abort') {
        await r.commit({ ...result(r.toolCallId), status: 'failed', errorCode, output })
      }
      const failure = await r.commit(result(r.toolCallId, staged), nested, commitSignal)
      expect(failure).toMatchObject({ status: 'failed', errorCode, output })
      expect(failure.output).not.toMatch(/session-file:|private rollback/)
      expect(failure.fileRef).toBeUndefined()
      expect(f.services.db.prepare('SELECT 1 FROM attachments WHERE id = ?').get(staged.fileId)).toBeUndefined()
      expect(fs.existsSync(path.join(f.directory(s), `${staged.fileId}.json`))).toBe(false)
    }
  })

  it('文件写入时磁盘写满保留存储错误码，不留下暂存记录', async () => {
    const f = fixture()
    const s = await f.makeSession('session-full')
    const r = await start(f, s, 'run-full')
    const open = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(Object.assign(new Error('private disk path'), { code: 'ENOSPC' }))
    try {
      await expect(f.stage(s, 'run-full', r.toolCallId)).rejects.toMatchObject({
        code: 'ATTACHMENT_STORAGE_FULL', message: '附件存储空间不足，请释放空间后重试',
      })
    } finally { open.mockRestore() }
    expect(f.services.db.prepare('SELECT 1 FROM attachments WHERE session_id = ?').get(s.id)).toBeUndefined()
  })

  it('整轮编辑撤销原件，备份恢复只保留与 SQLite 快照匹配的文件', async () => {
    const source = fixture()
    const s = await source.makeSession('session-a')
    const r = await start(source, s, 'run-a')
    const staged = await source.stage(s, 'run-a', r.toolCallId)
    const saved = await r.commit(result(r.toolCallId, staged))
    expect(saved.fileRef).toBeDefined()
    const uncommitted = await source.stage(s, 'run-a', 'lost-call')
    await r.finish()
    await expect(r.read(staged.fileId)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const orphan = path.join(source.directory(s), 'orphan.json')
    fs.writeFileSync(orphan, 'should not be saved')
    const { stream } = await source.services.backup.createExportStream()
    const bytes = await buffer(stream)
    const target = fixture()
    const upload = target.services.backup.initUpload('fixture.keiko-backup', bytes.length)
    for (let index = 0; index < upload.totalChunks; index++) {
      target.services.backup.appendUploadChunk(upload.uploadId, index, bytes.subarray(index * upload.chunkSize, (index + 1) * upload.chunkSize))
    }
    const inspection = await target.services.backup.inspectRestore(upload.uploadId)
    expect(inspection.blockers).toEqual([])
    target.services.backup.applyRestore(inspection.restoreId, {}, 'restore-file-ref')
    expect(target.restore()).toMatchObject({ status: 'succeeded' })
    expect(fs.readdirSync(target.directory(s))).toEqual([`${staged.fileId}.json`])
    await target.services.files.reconcileOnStartup()
    expect(target.services.db.prepare('SELECT 1 FROM attachments WHERE id = ?').get(uncommitted.fileId)).toBeUndefined()
    const recovered = await start(target, s, 'run-after-restore')
    await expect(recovered.read(staged.fileId)).resolves.toEqual({ text: data, next: null })

    expect((await source.services.store.reopenRunAtomic({ runId: 'run-a', config: r.config,
      input: { kind: 'edit', input: '修订任务', idempotencyKey: 'edit-source' } })).changed).toBe(true)
    expect(fs.existsSync(path.join(source.directory(s), `${staged.fileId}.json`))).toBe(false)
    await source.services.files.reconcileOnStartup()
    expect(fs.existsSync(orphan)).toBe(false)
  })
})
