import { createHash } from 'node:crypto'
import { linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { buildKeikoSessionKey, CHAT_ATTACHMENT_LIMITS, sandboxChatFilePath, type RunExecutionConfig, type Session } from '@keiko/protocol'
import { PiConversationStore } from '@keiko/pi-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SqliteAgentStore } from '../src/infrastructure/database/sqlite-agent-store.js'
import { SqliteConversationEntries } from '../src/infrastructure/database/sqlite-conversation-entries.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { ChatAttachmentService } from '../src/infrastructure/chat-attachment-service.js'
import { SandboxFileStore } from '../src/infrastructure/sandbox/sandbox-file-store.js'
import { resolveSessionStorageDirectory, resolveStoragePaths } from '../src/infrastructure/storage-path.js'

const documentFixture = (name: string) => readFileSync(new URL(`./fixtures/chat-documents/${name}`, import.meta.url))
const cleanup: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dispose of cleanup.splice(0)) dispose()
})

/** 在临时目录与内存 Agent 库中走完整迁移链，图片解码复用 1 像素 PNG 样本。 */
function fixture(executionMode: 'host' | 'sandbox' = 'host') {
  const dataRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'keiko-attachments-')))
  const db = new Database(':memory:')
  cleanup.push(() => { db.close(); rmSync(dataRoot, { recursive: true, force: true }) })
  migrateStorage(db, 'agent')
  const agentId = 'main'
  const sessionId = 'session-a'
  const now = new Date().toISOString()
  const sessionKey = buildKeikoSessionKey(agentId, sessionId)
  const manager = { getDatabase: () => db, assertAvailable: () => undefined, listDatabases: () => [{ agentId }] }
  const session = { id: sessionId, agentId, sessionKey, executionMode, projectId: null, createdAt: now, status: 'active', mode: 'normal' } as Session
  const other = { ...session, id: 'session-b', sessionKey: buildKeikoSessionKey(agentId, 'session-b') }
  for (const item of [session, other]) db.prepare('INSERT INTO sessions (id, session_key, agent_id, created_at, execution_mode) VALUES (?, ?, ?, ?, ?)')
    .run(item.id, item.sessionKey, agentId, now, executionMode)
  const paths = resolveStoragePaths({ dataRoot })
  const root = resolveSessionStorageDirectory(paths, agentId, sessionId)
  const coordinator = new StorageCoordinator()
  const storage = { getSession: async (id: string) => [session, other].find((item) => item.id === id), assertSessionUsable: vi.fn() }
  const files = new SandboxFileStore(paths, manager as never, storage as never, coordinator)
  const modelError = vi.fn<() => import('@keiko/protocol').ImageInputModelError | undefined>(() => undefined)
  const service = () => new ChatAttachmentService(paths, manager as never, storage as never, coordinator, modelError, files)
  const chat = service()
  const entries = new SqliteConversationEntries(manager as never)
  const agent = () => new SqliteAgentStore(manager as never, agentId, undefined,
    new PiConversationStore(entries), () => undefined, { find: () => null } as never)
  const inputs = new SqliteSessionInputs(db)
  const state = (id: string) => db.prepare('SELECT state FROM attachments WHERE id = ?').pluck().get(id)
  const text = (key: string, content = '<xml/>') => chat.uploadFromWeb(sessionId, Buffer.from(content), '', 'settings.xml', key)
  const upload = (value: string) => files.uploadFile({ sessionId, fileName: 'log.txt', mimeType: 'text/plain', bytes: Buffer.from(value), idempotencyKey: value })
  const maintain = () => (service() as unknown as { cleanup(): Promise<void> }).cleanup()
  const context = { agentId, sessionId, runId: 'run_1' }
  const read = (id: string) => chat.readText(context, id, new AbortController().signal)
  const report = (fileName: string) => files.stageSandboxOutputFile({ ...context, category: 'report', fileName, mimeType: 'text/plain',
    toolCallId: 'tc', bytes: Buffer.from(fileName) })
  return { db, agent, entries, files, chat, modelError, inputs, session, sessionId, other, root, state, text, upload, maintain, read, report, context, now }
}

describe('对话暂存、受理、授权与回收', () => {
  it('队列按提交顺序受理，替换、失败、共享引用、回滚和失效重试不破坏历史', async () => {
    const { db, chat, files, modelError, inputs, text, sessionId, other, state, maintain, read } = fixture()
    const a = await text('first')
    expect(await text('first')).toEqual(a)
    await expect(text('first', '不同内容')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    const c = await text('third', 'last')
    expect(modelError).not.toHaveBeenCalled()
    const b = await chat.uploadFromWeb(sessionId, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'), '', 'error.png')
    const ids = [a.id, b.id, c.id]
    expect(await chat.resolve(sessionId, ids, true)).toEqual([a, b, c])
    await expect(chat.resolve(other.id, ids, true)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    await expect(chat.resolve(sessionId, ids, false)).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(chat.content(sessionId, a.id)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const enqueue = db.transaction((attachmentIds: readonly string[], key: string) => inputs.enqueue(sessionId, { input: '/plan', attachmentIds }, key))
    expect(() => enqueue([...ids, 'fil_' + crypto.randomUUID()], 'rollback')).toThrow()
    expect(ids.map(state)).toEqual(['staging', 'staging', 'staging'])
    const ref = enqueue(ids, 'mixed')
    expect(inputs.snapshot(sessionId).inputs[0]?.attachments).toEqual([a, b, c])
    expect(await files.listFiles(sessionId)).toEqual([])
    expect(() => enqueue([...ids].reverse(), 'mixed')).toThrow(/不同消息/)
    await expect(read(a.id)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const shared = enqueue([a.id], 'shared')
    db.transaction(() => { inputs.claim(shared, 1); inputs.fail(shared, 'MODEL_NOT_FOUND') })()
    expect(() => db.transaction(() => { inputs.cancel(sessionId, ref, 1); throw new Error('rollback') })()).toThrow('rollback')
    expect(ids.map(state)).toEqual(['ready', 'ready', 'ready'])
    db.transaction(() => inputs.edit(sessionId, ref, 1, { input: '仅正文' }))()
    expect(ids.map(state)).toEqual(['ready', 'deleting', 'deleting'])
    expect(enqueue(ids, 'mixed')).toBe(ref)
    db.transaction(() => inputs.cancel(sessionId, shared, 3))()
    await maintain()
    expect(ids.map(state)).toEqual([undefined, undefined, undefined])
  })

  it('直发摘要跨存储实例重放，正式提交才授权；最后一次编辑立即撤销权限，不回收独立资源', async () => {
    const { db, agent, chat, context, inputs, now, session, sessionId, state, read, text, upload, maintain } = fixture()
    const original = await text('one', '\ufeff一\n二')
    const independent = await upload('独立资源')
    const attachments = await chat.resolve(sessionId, [original.id, independent.id], true)
    expect(attachments[1]).not.toHaveProperty('source')
    expect(attachments[1]).not.toHaveProperty('virtualPath')
    const { agentId, runId } = context
    const execution = { version: 1, baseSessionKey: session.sessionKey, runtimeKey: session.sessionKey, origin: { kind: 'local' } } as const
    const submission = { keyHash: 'a'.repeat(64), requestHash: 'b'.repeat(64) }
    const config = { modelId: 'test', execution, sessionMode: 'plan' } as RunExecutionConfig
    await agent().createRunAtomic({ run: { id: runId, sessionId, agentId, execution, status: 'running', modelTurns: 0, input: '/plan', attachments,
      createdAt: now, updatedAt: now, result: null, errorReason: null }, submission, config,
      userMessage: { id: 'msg_1', recordId: '0', sessionId, runId, content: '/plan', attachments, role: 'user', createdAt: now },
      createdEvent: { runId, seq: 1, type: 'run.created', timestamp: now, data: { sessionId, runId } } })
    expect(await agent().findRunSubmission(sessionId, submission)).toMatchObject({ id: runId, attachments })
    await expect(agent().findRunSubmission(sessionId, { ...submission, requestHash: 'c'.repeat(64) })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    expect(await agent().getSession(sessionId)).toMatchObject({ title: '附件消息', mode: 'plan' })
    expect(await read(original.id)).toBe('一\n二')
    expect(await read(independent.id)).toBe('独立资源')
    expect(chat.inputAttachments(session, runId)).toEqual(attachments)
    const additional = await text('steer', '仅引导尚未送达')
    const eventRef = db.prepare("SELECT CAST(id AS TEXT) FROM run_events WHERE run_id = ? AND type = 'run.created'").pluck().get(runId) as string
    const ref = db.transaction(() => {
      const id = inputs.enqueue(sessionId, { input: '', attachmentIds: [additional.id, original.id] }, 'steer')
      inputs.claim(id, 1, { runId, eventRef })
      return id
    })()
    expect(chat.inputAttachments(session, runId, ref)).toEqual([additional, original])
    expect(() => chat.inputAttachments(session, 'another', ref)).toThrow()
    await expect(read(additional.id)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    db.transaction(() => { inputs.release(ref); inputs.cancel(sessionId, ref, 3) })()
    expect(() => chat.inputAttachments(session, runId, ref)).toThrow()
    expect(state(original.id)).toBe('ready')
    db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(runId)
    await expect(read(original.id)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    expect(state(original.id)).toBe('ready')
    await agent().reopenRunAtomic({ runId, input: { kind: 'edit', input: '新需求', idempotencyKey: 'edit', attachmentIds: [] }, attachments: [], config })
    expect(await agent().findRunSubmission(sessionId, submission)).toMatchObject({ id: runId, input: '新需求' })
    expect(state(original.id)).toBe('deleting')
    await maintain()
    expect(state(original.id)).toBeUndefined()
    expect(state(independent.id)).toBe('ready')
  })

  it('拒绝被替换字节，过期暂存不会被沙盒对账发布或清除，聊天维护重试删除失败', async () => {
    const { text, db, chat, files, sessionId, maintain, state, root } = fixture()
    const item = await text('stale')
    writeFileSync(path.join(root, 'attachments', item.id + '.txt'), 'abcdef')
    await expect(chat.resolve(sessionId, [item.id], true)).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    db.prepare('UPDATE attachments SET created_at = ? WHERE id = ?').run(new Date(0).toISOString(), item.id)
    await files.reconcileOnStartup()
    expect(state(item.id)).toBe('staging')
    await expect(chat.resolve(sessionId, [item.id], true)).rejects.toMatchObject({ unavailableAttachmentIds: [item.id] })
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('busy'))
    await expect(maintain()).rejects.toThrow('busy')
    expect(state(item.id)).toBe('deleting')
    await maintain()
    expect(state(item.id)).toBeUndefined()
    expect((await text('stale')).id).not.toBe(item.id)
  })
})

describe('文档准入与正式送达', () => {
  it.each(['host', 'sandbox'] as const)('%s 引导落实后才授权同一文档片段，普通和沙盒均使用本地副本', async (mode) => {
    const { chat, db, inputs, entries, agent, session, other, sessionId, context, now } = fixture(mode)
    const bytes = documentFixture('sample.xlsx')
    await expect(chat.uploadFromWeb(sessionId, documentFixture('not-a-workbook.zip'), '', 'report.xlsx'))
      .rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(chat.uploadFromWeb(sessionId, Buffer.of(0, 255), 'text/plain', 'fake.txt')).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(chat.uploadFromWeb(sessionId, Buffer.alloc(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 1), '', 'huge.pdf'))
      .rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' })
    await expect(chat.upload(sessionId, bytes, '', 'report.xlsx')).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    const item = await chat.uploadFromWeb(sessionId, bytes, 'text/plain', 'report.data', 'xlsx')
    expect(item).toMatchObject({ kind: 'file', documentFormat: 'xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    expect(await chat.uploadFromWeb(sessionId, bytes, '', 'report.data', 'xlsx')).toEqual(item)
    const { agentId, runId } = context
    const execution = { version: 1, baseSessionKey: session.sessionKey, runtimeKey: session.sessionKey, origin: { kind: 'local' } } as const
    await agent().createRunAtomic({ run: { id: runId, sessionId, agentId, execution, status: 'running', modelTurns: 0, input: '检查资料',
      createdAt: now, updatedAt: now, result: null, errorReason: null }, config: { modelId: 'test', execution, executionMode: mode } as RunExecutionConfig,
      userMessage: { id: 'msg_1', recordId: '0', sessionId, runId, content: '检查资料', role: 'user', createdAt: now },
      createdEvent: { runId, seq: 1, type: 'run.created', timestamp: now, data: { sessionId, runId } } })
    const read = (scope = context) => chat.readDocument(scope, item.id, { sheet: 'Report', row: 4, column: 3, rows: 1, columns: 3 }, 512, new AbortController().signal)
    await expect(read()).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const eventRef = db.prepare("SELECT CAST(id AS TEXT) FROM run_events WHERE run_id = ? AND type = 'run.created'").pluck().get(runId) as string
    const ref = db.transaction(() => inputs.enqueue(sessionId, { input: '', attachmentIds: [item.id] }, 'xlsx-message'))()
    await expect(read()).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const claimed = db.transaction(() => inputs.claim(ref, 1, { runId, eventRef }))()
    await expect(read()).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const attachments = await chat.resolve(sessionId, [item.id], true, { kind: 'queued', inputRef: ref, revision: claimed.revision, steerRunId: runId })
    entries.transaction(agentId, () => entries.append(session, runId, [{ id: 'steer', parentId: null, timestamp: now, type: 'custom_message',
      customType: 'keiko.user-input', content: [{ type: 'text', text: '模型清单' }], display: false, details: { runId, inputRef: ref } }]))
    await expect(read()).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const messageId = `msg_input_${ref}`
    await agent().saveMessageAtomic({ id: messageId, recordId: '0', sessionId, runId, content: '', attachments, role: 'user', createdAt: now },
      { runId, seq: 0, type: 'message.committed', timestamp: now, data: { messageId, inputRef: ref } })
    expect(inputs.get(ref, sessionId).record.state).toBe('delivered')
    await expect(read()).resolves.toEqual({ format: 'xlsx', sheet: 'Report', column: 3, rows: [{ row: 4, cells: ['detail', 42, 6] }], nextRow: 5 })
    await expect(read({ ...context, sessionId: other.id })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    await expect(read({ ...context, agentId: 'unrelated' })).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(read({ ...context, runId: 'unrelated' })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    expect((await chat.content(sessionId, item.id)).bytes).toEqual(bytes)
  })
})

describe('沙盒消息级附件', () => {
  it('只发附件可排队，正式送达才进入当前会话的只读投影，修改消息后撤销最后引用', async () => {
    const { db, session, sessionId, other, chat, files, text, agent, inputs, context, now, state, read, maintain } = fixture('sandbox')
    const bytes = documentFixture('sample.xlsx')
    const upload = () => chat.uploadFromWeb(sessionId, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '销售.XLSX', 'book')
    const binary = await upload()
    const csv = await text('table', '产品,销量\nA,2')
    expect(await upload()).toEqual(binary)
    await expect(chat.resolve(other.id, [binary.id], true)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    await expect(chat.resolve(sessionId, [binary.id], false)).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(chat.content(sessionId, binary.id)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const mounted = files.prepareMessageFilesDirectory(session)
    expect(readdirSync(mounted)).toEqual([])
    expect(await files.listFiles(sessionId)).toEqual([])

    const ids = [binary.id, csv.id]
    const ref = db.transaction(() => inputs.enqueue(sessionId, { input: '', attachmentIds: ids }, 'only-files'))()
    expect(inputs.snapshot(sessionId).inputs[0]).toMatchObject({ input: '', attachments: [binary, csv] })
    const claimed = db.transaction(() => inputs.claim(ref, 1))()
    expect(state(binary.id)).toBe('ready')
    expect(await files.listFiles(sessionId)).toEqual([])
    expect(readdirSync(files.prepareMessageFilesDirectory(session))).toEqual([])

    const { agentId, runId } = context
    const execution = { version: 1, baseSessionKey: session.sessionKey, runtimeKey: session.sessionKey, origin: { kind: 'local' } } as const
    const config = { modelId: 'test', execution, executionMode: 'sandbox', sessionMode: 'normal' } as RunExecutionConfig
    const attachments = await chat.resolve(sessionId, ids, true)
    await agent().createRunAtomic({
      run: { id: runId, sessionId, agentId, execution, status: 'running', modelTurns: 0, input: '', attachments,
        createdAt: now, updatedAt: now, result: null, errorReason: null },
      config, inputRevision: claimed.revision,
      userMessage: { id: 'msg_run_1', recordId: '0', sessionId, runId, content: '', attachments, role: 'user', createdAt: now },
      createdEvent: { runId, seq: 1, type: 'run.created', timestamp: now, data: { sessionId, runId, inputRef: ref } },
    })
    expect(inputs.get(ref, sessionId).record.state).toBe('delivered')
    expect(await agent().getRun(runId)).toMatchObject({ input: '', attachments: [binary, csv] })
    expect(await chat.resolve(sessionId, ids, true)).toEqual(attachments)
    expect(await read(csv.id)).toBe('产品,销量\nA,2')
    await expect(read(binary.id)).rejects.toThrow(/attachment_document_read/)

    const virtualPath = sandboxChatFilePath(binary)
    expect(virtualPath).toBe(`/attachments/${binary.id}.xlsx`)
    expect(await files.listFilePage(sessionId, { search: '销售.xlsx' })).toMatchObject({ items: [{ id: binary.id, virtualPath }], nextCursor: null })
    expect(await files.listFilePage(other.id, { search: '销售.xlsx' })).toEqual({ items: [], nextCursor: null })
    await expect(files.listFilePage(sessionId, { search: 'other', cursor: binary.id })).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    expect(files.prepareMessageFilesDirectory(session)).toBe(mounted)
    expect(readFileSync(path.join(mounted, path.posix.basename(virtualPath)))).toEqual(bytes)
    expect(readdirSync(files.prepareMessageFilesDirectory(other))).toEqual([])
    expect((await chat.content(sessionId, binary.id)).bytes).toEqual(bytes)

    db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(runId)
    await agent().reopenRunAtomic({ runId, input: { kind: 'edit', input: '只看正文', idempotencyKey: 'edit', attachmentIds: [] }, attachments: [], config })
    expect(state(binary.id)).toBe('deleting')
    expect(await files.listFiles(sessionId)).toEqual([])
    expect(readdirSync(files.prepareMessageFilesDirectory(session))).toEqual([])
    await maintain()
    expect(state(binary.id)).toBeUndefined()
  })

  it('旧超限清单重启后可续发、改正文与下载，同键返回原记录但不能换序或重新发送', async () => {
    const { db, session, sessionId, chat, files, agent, inputs, context, now, root } = fixture('sandbox')
    const legacy = await chat.uploadFromWeb(sessionId, Buffer.from('占位'), '', 'legacy.dat')
    const text = await chat.uploadFromWeb(sessionId, Buffer.from('资料'), '', 'notes.txt')
    const ids = [legacy.id, text.id]
    const request = { input: '', attachmentIds: ids }
    const ref = db.transaction(() => inputs.enqueue(sessionId, request, 'before-upgrade'))()
    // 模拟旧版本已经受理的沙盒副本：原标记和存储路径不变，没有新版内容准入标记。
    const bytes = Buffer.alloc(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 1, 0xff)
    const sha = createHash('sha256').update(bytes).digest('hex')
    const storageKey = db.prepare('SELECT storage_key FROM attachments WHERE id = ?').pluck().get(legacy.id) as string
    writeFileSync(path.join(root, 'attachments', storageKey), bytes)
    db.prepare(`UPDATE attachments SET metadata = json_set(json_remove(metadata, '$.chatFileAdmission'),
      '$.byteSize', ?, '$.sha256', ?, '$.mimeType', 'application/octet-stream') WHERE id = ?`).run(bytes.length, sha, legacy.id)
    expect(() => db.transaction(() => inputs.enqueue(sessionId, request, 'new-key'))()).toThrow(/新消息/)
    await expect(chat.resolve(sessionId, ids, true)).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' })
    expect(db.transaction(() => inputs.enqueue(sessionId, request, 'before-upgrade'))()).toBe(ref)
    const edited = { ...request, input: '仅修改正文' }
    const edit = { kind: 'edit-input', inputRef: ref, revision: 1 } as const
    const original = await chat.resolve(sessionId, ids, true, edit)
    await expect(chat.resolve(sessionId, [...ids].reverse(), true, edit)).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' })
    db.transaction(() => { inputs.edit(sessionId, ref, 1, edited); inputs.claim(ref, 2) })()
    const restored = new SqliteSessionInputs(db)
    db.transaction(() => { restored.recover() })()
    const claimed = db.transaction(() => restored.claim(ref, 4))()
    const attachments = await chat.resolve(sessionId, ids, true, { kind: 'queued', inputRef: ref, revision: claimed.revision })
    expect(attachments).toEqual(original)

    const { agentId, runId } = context
    const execution = { version: 1, baseSessionKey: session.sessionKey, runtimeKey: session.sessionKey, origin: { kind: 'local' } } as const
    const config = { modelId: 'test', execution, executionMode: 'sandbox' } as RunExecutionConfig
    await agent().createRunAtomic({ run: { id: runId, sessionId, agentId, execution, status: 'running', modelTurns: 0, input: edited.input, attachments,
      createdAt: now, updatedAt: now, result: null, errorReason: null }, config, inputRevision: claimed.revision,
      userMessage: { id: 'msg_1', recordId: '0', sessionId, runId, content: edited.input, attachments, role: 'user', createdAt: now },
      createdEvent: { runId, seq: 1, type: 'run.created', timestamp: now, data: { sessionId, runId, inputRef: ref } } })
    expect(restored.get(ref, sessionId).record.state).toBe('delivered')
    const [item] = attachments
    expect(item).toMatchObject({ id: legacy.id, byteSize: bytes.length, sha256: sha })
    expect((await chat.content(sessionId, legacy.id)).bytes.equals(bytes)).toBe(true)
    expect(await files.listFiles(sessionId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: legacy.id, virtualPath: sandboxChatFilePath(legacy) })]))
    db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(runId)
    const reuse = { kind: 'edit-run', runId } as const
    await expect(chat.resolve(sessionId, ids, true, reuse)).resolves.toEqual(attachments)
    await expect(chat.resolve(sessionId, [...ids].reverse(), true, reuse)).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' })
    await agent().reopenRunAtomic({ runId, input: { kind: 'edit', input: '保留原文件', idempotencyKey: 'edit', attachmentIds: ids }, attachments, config })
    expect(await agent().getRun(runId)).toMatchObject({ input: '保留原文件', attachments })
    expect(db.transaction(() => inputs.enqueue(sessionId, request, 'before-upgrade'))()).toBe(ref)
  })

  it('识别为图片时仍要求视觉能力，不把图片存为 Python 数据文件', async () => {
    const { chat, files, sessionId, modelError } = fixture('sandbox')
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    modelError.mockReturnValueOnce('MODEL_IMAGE_UNSUPPORTED')
    await expect(chat.uploadFromWeb(sessionId, bytes, 'application/octet-stream', 'scan.bin')).rejects.toMatchObject({ code: 'MODEL_IMAGE_UNSUPPORTED' })
    const image = await chat.uploadFromWeb(sessionId, bytes, 'application/octet-stream', 'scan.bin')
    expect(image).toMatchObject({ kind: 'image', mimeType: 'image/png', width: 1, height: 1 })
    expect(await files.listFiles(sessionId)).toEqual([])
  })
})

describe('沙盒历史规模、发布与中断恢复', () => {
  it.each([[200, 1], [4, 50 * 1024 * 1024]])('历史已有 %i 份、每份 %i 字节仍可上传、交付与分页', async (count, size) => {
    const { db, files, session, sessionId, other, context, text, upload, report, chat, inputs, now } = fixture('sandbox')
    // 仅构造历史元数据，不分配 200 MiB；新保存的文件走真实临时目录和完整性校验。
    const insert = db.prepare("INSERT INTO attachments (id, session_id, state, metadata, storage_key, created_at) VALUES (?, ?, 'ready', ?, ?, ?)")
    db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const id = 'fil_' + crypto.randomUUID()
        insert.run(id, sessionId, JSON.stringify({ id, kind: 'file', category: 'upload', source: { kind: 'upload' }, fileName: id,
          virtualPath: '/inputs/' + id, mimeType: 'text/plain', byteSize: size, sha256: 'a'.repeat(64) }), id, now)
      }
    })()
    const local = await text('chat')
    db.transaction(() => inputs.enqueue(sessionId, { input: '', attachmentIds: [local.id] }, 'queued'))()
    const a = await upload('first')
    const b = await upload('second')
    expect(a.virtualPath).not.toBe(b.virtualPath)
    expect((await upload('first')).id).toBe(a.id)
    // 用旧元数据建档，模拟升级前已交付的 MCP 文件，不向历史补写新标记或引用。
    const id = `fil_${crypto.randomUUID()}`
    const key = `${id}.json`
    const legacy = Buffer.from('[{"value":1}]')
    writeFileSync(path.join(files.ensureCommittedFilesDirectory(session), key), legacy)
    insert.run(id, sessionId, JSON.stringify({ id, kind: 'file', category: 'mcp_data', fileName: 'sales.json',
      source: { kind: 'mcp', runId: 'old', toolCallId: 'tc', serverId: 'sales', toolName: 'data' },
      virtualPath: `/inputs/${key}`, mimeType: 'application/json', byteSize: legacy.length, sha256: createHash('sha256').update(legacy).digest('hex') }), key, now)
    const output = await report('log.txt')
    db.transaction(() => files.commitStagedFilesInTransaction(session, [output.fileId]))()
    await expect(chat.resolve(sessionId, [id], true)).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    const listed: string[] = []
    let cursor: string | null = null
    do {
      const page = await files.listFilePage(sessionId, { limit: 7, cursor: cursor ?? undefined })
      listed.push(...page.items.map((item) => item.id))
      cursor = page.nextCursor
    } while (cursor && listed.length <= count + 4)
    expect(listed).toHaveLength(count + 4)
    expect(new Set(listed).size).toBe(listed.length)
    expect(listed).toEqual((await files.listFiles(sessionId)).map((item) => item.id).reverse())
    expect(listed).not.toContain(local.id)
    await expect(files.listFilePage(other.id, { cursor: a.id })).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    await files.reconcileOnStartup()
    expect((await files.readFileContent(sessionId, a.id)).bytes.toString()).toBe('first')
    expect((await files.readFileContent(sessionId, output.fileId)).bytes.toString()).toBe('log.txt')
    expect((await files.readFileContent(sessionId, id)).bytes).toEqual(legacy)
    db.prepare("INSERT INTO runs (id, session_id, status, created_at, updated_at) VALUES (?, ?, 'running', ?, ?)")
      .run(context.runId, sessionId, now, now)
    const projected = await files.prepareInputFilesDirectory({ ...context, executionMode: 'sandbox' }, false, new AbortController().signal)
    expect(readFileSync(path.join(projected.directory, key))).toEqual(legacy)
  })

  it('批次中途失败、外层事务失败和进程中断不发布半批文件，不覆盖同名文件', async () => {
    const { db, files, upload, session, sessionId, report, root, state } = fixture()
    const ready = await upload('original')
    const folder = files.ensureCommittedFilesDirectory(session)
    const staged = await report('log.txt')
    db.transaction(() => {
      expect(() => files.commitStagedFilesInTransaction(session, [staged.fileId, 'fil_' + crypto.randomUUID()])).toThrow()
    })()
    expect(state(staged.fileId)).toBe('staging')
    expect(readdirSync(folder)).toEqual(['log.txt'])
    expect(() => db.transaction(() => {
      files.commitStagedFilesInTransaction(session, [staged.fileId])
      throw new Error('rollback')
    })()).toThrow('rollback')
    await Promise.resolve()
    expect(readdirSync(folder)).toEqual(['log.txt'])
    linkSync(path.join(root, 'sandbox', '.staging', staged.fileId + '.bin'), path.join(folder, 'uncommitted'))
    await files.reconcileOnStartup()
    expect(readdirSync(folder)).toEqual(['log.txt'])
    expect((await files.readFileContent(sessionId, ready.id)).bytes.toString()).toBe('original')
  })

  it('并发写入期间空间耗尽保留历史，清理暂存并允许同键重试', async () => {
    const { upload, sessionId, files, text, db } = fixture()
    const saved = await upload('saved')
    for (const save of [upload, text]) {
      vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
      await expect(save('retry')).rejects.toMatchObject({ code: 'ATTACHMENT_STORAGE_FULL' })
      expect(db.prepare("SELECT COUNT(*) FROM attachments WHERE state <> 'ready'").pluck().get()).toBe(0)
      expect((await save('retry')).id).toBe((await save('retry')).id)
    }
    expect((await files.readFileContent(sessionId, saved.id)).bytes.toString()).toBe('saved')
  })
})
