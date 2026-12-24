import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  buildChannelRuntimeKey, buildChannelSessionKey, CHAT_IMAGE_LIMITS, type AcceptChannelInboundInput,
  type AcceptChannelInboundResult, type ChannelInboundImageReader, type ChannelInboundMessage, type ImageInputModelError,
  type RunExecutionSnapshot, type Session, type StartRunInput,
} from '@keiko/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentChannelStore } from '../src/channels/agent-channel-store.js'
import { ChannelAccessPolicy } from '../src/channels/channel-access-policy.js'
import { ChannelIngressCoordinator } from '../src/channels/channel-ingress-coordinator.js'
import { noRunMessage } from '../src/channels/channel-message-text.js'
import { ChannelOrchestrator } from '../src/channels/channel-orchestrator.js'
import { ChannelStorageFacade } from '../src/channels/channel-storage-facade.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { ImageAttachmentService } from '../src/infrastructure/image-attachment-service.js'
import { SessionInputService } from '../src/infrastructure/session-input-service.js'
import { resolveStoragePaths } from '../src/infrastructure/storage-path.js'

// 此处验证收件、文件发布和队列事务；图片解码由独立边界处理，不依赖 WASM。
vi.mock('@keiko/pi-runtime', () => ({
  createSessionId: () => 'unused-session',
  inspectChatImage: async () => ({ mimeType: 'image/png', width: 1, height: 1 }),
}))

const now = '2026-12-24T00:00:00.000Z'
const afterQuietWindow = '2026-12-24T00:00:03.000Z'
const peer = { kind: 'direct', id: 'sender' } as const
const base = { channelType: 'wecom', accountId: 'bot', peer, senderId: peer.id } as const
const routeParts = { agentId: 'main', channel: 'wecom', accountId: 'bot', peer, dmScope: 'main' } as const
const route = { ...base, agentId: routeParts.agentId, dmScope: routeParts.dmScope,
  baseSessionKey: buildChannelSessionKey(routeParts), runtimeKey: buildChannelRuntimeKey(routeParts) }
const cleanup: (() => void)[] = []

function fixture() {
  const dataRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'keiko-channel-images-')))
  const db = new Database(':memory:')
  cleanup.push(() => { db.close(); rmSync(dataRoot, { recursive: true, force: true }) })
  migrateStorage(db, 'agent')
  const admission = new StorageCoordinator()
  const manager = { getDatabase: () => db, listDatabases: () => [{ agentId: 'main' }],
    isOpen: () => true, isBlocked: () => false, assertAvailable: () => undefined }
  const getSession = async (id: string): Promise<Session | null> => db.prepare(`SELECT id, agent_id AS agentId, session_key AS sessionKey,
    model_id AS modelId, status, created_at AS createdAt, project_id AS projectId, mode FROM sessions WHERE id = ?`).get(id) as Session | undefined ?? null
  const assertSessionUsable = async (id: string) => {
    const session = await getSession(id)
    if (!session) throw Object.assign(new Error('会话不存在'), { code: 'SESSION_NOT_FOUND' })
    return session
  }
  const storage = { getSession, assertSessionUsable, assertSessionUsableWithinAdmission: assertSessionUsable,
    getSessionDeletion: () => null, assertAgentAvailable: vi.fn(), assertSessionIdUnusedWithinAdmission: vi.fn(),
    installChannelRunAdmission: vi.fn(), notifyEventsCommitted: vi.fn() }
  const modelError = vi.fn<(_agentId: string, _modelId?: string | null) => ImageInputModelError | undefined>()
  const paths = resolveStoragePaths({ dataRoot, dbPath: path.join(dataRoot, 'keiko.sqlite'), env: 'production' })
  const attachments = new ImageAttachmentService(paths, manager as never, storage as never, admission, modelError)
  const ingress = new ChannelIngressCoordinator(manager as never, storage as never, admission, { attachments, modelError })
  const messages = new ChannelStorageFacade(manager as never, storage as never, admission, ingress, {} as never)
  const webInputs = new SessionInputService(manager as never, storage as never, admission, {} as never,
    () => ({} as never), () => false, vi.fn(), messages)
  return { db, ingress, modelError, getSession, attachments, messages, webInputs,
    agent: new AgentChannelStore(manager as never, 'main'), inputs: new SqliteSessionInputs(db) }
}

function message(id: string, input: string, imageCount?: number): ChannelInboundMessage {
  return { ...base, externalMessageId: id, kind: 'input', input, ...(imageCount === undefined ? {} : { imageCount }) }
}

function acceptInput(value: ChannelInboundMessage, readImage?: ChannelInboundImageReader): AcceptChannelInboundInput {
  return { message: value, readImage, resolveRoute: () => route, recordId: `in-${value.externalMessageId}`,
    newSessionId: `sess-${value.externalMessageId}`, receivedAt: now,
    limits: { maxQueuedGlobal: 100, maxQueuedPerSession: 20, maxNoRunTerminalPerAccount: 100, maxNoRunTerminalGlobal: 100 } }
}

function accepted(result: AcceptChannelInboundResult) {
  if (result.kind !== 'persisted') throw new Error('预期已有正式收件')
  return result.record
}

afterEach(() => { for (const dispose of cleanup.splice(0)) dispose() })

describe('企微图片与统一输入队列', () => {
  it('先占位再读图，跨路由重投不下载，整批按原顺序就绪且文字不能越过', async () => {
    const { db, ingress, getSession, attachments, agent, inputs } = fixture()
    const first = Promise.withResolvers<Buffer>()
    const second = Promise.withResolvers<Buffer>()
    const bytes = [Buffer.from('first image fixture'), Buffer.from('second image fixture')] as const
    const read = vi.fn<ChannelInboundImageReader>().mockImplementation((index) => index === 0 ? first.promise : second.promise)
    const image = message('pictures', '', 2)
    const claim = () => agent.claimNextQueued({ sessionId: 'sess-pictures', channelType: 'wecom', accountId: 'bot', updatedAt: afterQuietWindow })
    const task = ingress.accept(acceptInput(image, read))
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      const pending = await agent.peekNextQueued('sess-pictures')
      expect(pending).toMatchObject({ id: 'in-pictures', input: '', status: 'queued', channelImagesPending: true })
      expect(await ingress.accept({ ...acceptInput(image, read), resolveRoute: () => { throw new Error('重复回调不能重新选路') } }))
        .toMatchObject({ created: false, record: { id: 'in-pictures' } })
      expect(accepted(await ingress.accept(acceptInput(message('after', '后续文字')))).sessionId).toBe('sess-pictures')
      expect(await claim()).toBeNull()
      expect(inputs.get(pending!.eventId!).record.channelImagesPending).toBe(true)
      expect(db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(0)

      first.resolve(bytes[0])
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
      expect(db.prepare('SELECT state FROM attachments').pluck().all()).toEqual(['staging'])
      await expect(attachments.content('sess-pictures', pending!.attachmentIds![0]!)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
      expect(await claim()).toBeNull()
      second.resolve(bytes[1])
      const ready = accepted(await task)
      const ids = ready.attachmentIds!
      expect(ready.channelImagesPending).toBeUndefined()
      expect(ids).toHaveLength(2)
      expect(read.mock.calls.map(([index, maxBytes]) => [index, maxBytes])).toEqual([[0, CHAT_IMAGE_LIMITS.maxFileBytes], [1, CHAT_IMAGE_LIMITS.maxFileBytes]])
      const resolved = await Promise.all(ids.map((id) => attachments.content('sess-pictures', id)))
      expect(resolved.map((item) => item.bytes)).toEqual(bytes)
      expect(resolved.map((item) => item.attachment.fileName)).toEqual(['图片-1.png', '图片-2.png'])
      expect(resolved.every((item) => !Object.hasOwn(item.attachment, 'channelStaging'))).toBe(true)

      const claimed = await claim()
      expect(claimed).toMatchObject({ id: 'in-pictures', input: '', status: 'starting', attachmentIds: ids })
      const session = (await getSession('sess-pictures'))!
      const execution: RunExecutionSnapshot = { version: 1, runtimeKey: route.runtimeKey, baseSessionKey: route.baseSessionKey,
        dmScope: 'main', origin: { ...base, kind: 'channel', inboundMessageId: 'in-pictures' } }
      const request = { session, runInput: '', execution, inputRef: claimed!.eventId!, inputRevision: claimed!.inputRevision!, attachmentIds: ids }
      await expect(agent.validateRunStartSource({ ...request, attachmentIds: [...ids].reverse() })).rejects.toMatchObject({ code: 'CHANNEL_ROUTE_INVALID' })
      await expect(agent.validateRunStartSource(request)).resolves.toBeNull()
      expect(inputs.get(accepted(await ingress.accept(acceptInput(message('after', '后续文字')))).eventId!).record.input).toBe('后续文字')
    } finally {
      first.resolve(bytes[0])
      second.resolve(bytes[1])
      await task.catch(() => undefined)
    }
  })

  it('模型不支持时不读媒体、不等活动 Run，重复回调只保留一条原会话回复', async () => {
    const { ingress, modelError, messages, agent, getSession } = fixture()
    await ingress.accept(acceptInput(message('text', '先前文字')))
    const lookup = vi.fn(async () => ({ id: 'run-active' }))
    const start = vi.fn()
    const orchestrator = new ChannelOrchestrator({ getActiveRunBySession: lookup, getSession } as never, messages,
      { start } as never, { resolve: () => route }, new Map([['wecom\u0000bot', {
        identity: { channelType: 'wecom', accountId: 'bot', providerAccountId: 'robot' },
        ingressAllowed: true, accessPolicy: new ChannelAccessPolicy({ dmPolicy: 'allowlist', allowFrom: ['sender'] }),
      }]]), { now: () => now, createId: (prefix) => `${prefix}-unsupported` })
    const wake = vi.fn(async () => undefined)
    const wakeDelivery = vi.fn()
    orchestrator.attachScheduler({ wake, available: vi.fn() })
    messages.installDeliveryWake(wakeDelivery)
    modelError.mockReturnValue('MODEL_IMAGE_UNSUPPORTED')
    const read = vi.fn<ChannelInboundImageReader>()
    const image = message('no-vision', '这句话和图片不能拆开', 1)
    await expect(orchestrator.acceptInbound({ ...image, peer: { kind: 'direct', id: 'other' }, senderId: 'other' }, () => true, read))
      .resolves.toEqual({ retainReplyContext: false })
    expect(modelError).not.toHaveBeenCalled()
    await expect(orchestrator.acceptInbound(image, () => true, read)).resolves.toEqual({ retainReplyContext: true })
    await expect(orchestrator.acceptInbound(image, () => true, read)).resolves.toEqual({ retainReplyContext: false })
    expect(read).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(wake).not.toHaveBeenCalled()
    expect(wakeDelivery).toHaveBeenCalledTimes(1)
    const outputs = await agent.listPendingOutputs('channel_message-unsupported')
    expect(outputs).toHaveLength(1)
    expect(outputs[0]).toMatchObject({ source: { sessionId: 'sess-text', eventId: null, peer, status: 'rejected' },
      message: { contentKind: 'input_failure', contentCode: 'MODEL_IMAGE_UNSUPPORTED' } })
    expect(noRunMessage(outputs[0]!.source)).toBe('当前模型不支持图片，请发送纯文字，或切换到支持视觉的模型后重试。')
  })

  it('群内图文就绪后按原群、原正文和附件顺序提交；启动能力失败不重试', async () => {
    const { ingress, agent, messages, getSession } = fixture()
    const group = { kind: 'group', id: 'group-a' } as const
    const groupParts = { ...routeParts, peer: group }
    const groupRoute = { ...base, peer: group, agentId: route.agentId,
      baseSessionKey: buildChannelSessionKey(groupParts), runtimeKey: buildChannelRuntimeKey(groupParts) }
    const received = accepted(await ingress.accept({ ...acceptInput({ ...message('group', '查看这两张图', 2), peer: group },
      async (index) => Buffer.from(`group image ${index}`)), resolveRoute: () => groupRoute }))
    await ingress.recoverImagePreparations(afterQuietWindow)
    const start = vi.fn(async (_input: StartRunInput) => {
      throw Object.assign(new Error('队列中的模型已变更'), { code: 'MODEL_IMAGE_UNSUPPORTED' })
    })
    const orchestrator = new ChannelOrchestrator({ getActiveRunBySession: async () => null, assertSessionUsable: vi.fn() } as never,
      messages, { start } as never, { resolve: () => groupRoute }, new Map([['wecom\u0000bot', {
        identity: { channelType: 'wecom', accountId: 'bot', providerAccountId: 'robot' }, ingressAllowed: true,
        accessPolicy: new ChannelAccessPolicy({ groupPolicy: 'allowlist', groupAllowFrom: [group.id] }),
      }]]), { now: () => afterQuietWindow })
    const session = (await getSession(received.sessionId!))!
    await orchestrator.driveSession(session)
    await orchestrator.driveSession(session)
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: session.id, input: '查看这两张图',
      attachmentIds: received.attachmentIds, inputRef: received.eventId,
      execution: expect.objectContaining({ origin: { ...base, peer: group, kind: 'channel', inboundMessageId: received.id } }),
    }))
    expect(await agent.listPendingOutputs(received.id)).toMatchObject([{ source: { peer: group, status: 'failed' },
      message: { contentKind: 'input_failure', contentCode: 'MODEL_IMAGE_UNSUPPORTED' } }])
  })

  it('任一图片失效整批关闭，清理 staging 并允许下一条文字认领', async () => {
    const { db, ingress, agent } = fixture()
    const read = vi.fn<ChannelInboundImageReader>().mockResolvedValueOnce(Buffer.from('one image fixture'))
      .mockRejectedValueOnce(Object.assign(new Error('供应商异常详情'), { code: 'CHANNEL_IMAGE_DOWNLOAD_FAILED' }))
    const failed = accepted(await ingress.accept(acceptInput(message('failed', '不允许降级为文字', 2), read)))
    expect(failed).toMatchObject({ id: 'in-failed', input: null, status: 'failed' })
    expect(failed.channelImagesPending).toBeUndefined()
    expect(db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(0)
    expect(await agent.listPendingOutputs(failed.id)).toMatchObject([{ message: { contentCode: 'CHANNEL_IMAGE_DOWNLOAD_FAILED' } }])
    await ingress.accept(acceptInput(message('text', '下一条文字')))
    expect(await agent.claimNextQueued({ sessionId: failed.sessionId!, channelType: 'wecom', accountId: 'bot', updatedAt: afterQuietWindow }))
      .toMatchObject({ id: 'in-text', input: '下一条文字' })
  })

  it('准备期间模型变更时整条失败，不发布已经读到的图片', async () => {
    const { db, ingress, agent, modelError } = fixture()
    modelError.mockImplementation((_agentId, modelId) => modelId === 'provider/text' ? 'MODEL_IMAGE_UNSUPPORTED' : undefined)
    const read = vi.fn<ChannelInboundImageReader>().mockImplementation(async () => {
      db.prepare('UPDATE sessions SET model_id = ? WHERE id = ?').run('provider/text', 'sess-switched')
      return Buffer.from('image fixture')
    })
    const result = accepted(await ingress.accept(acceptInput(message('switched', '说明截图', 1), read)))
    expect(result).toMatchObject({ status: 'failed', input: null })
    expect(db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(0)
    expect(await agent.listPendingOutputs(result.id)).toMatchObject([{ message: { contentCode: 'MODEL_IMAGE_UNSUPPORTED' } }])
    expect(modelError.mock.calls).toEqual([['main', undefined], ['main', 'provider/text']])
  })

  it('下载期间失效的回调不能继续取图或把半成品发布到原会话', async () => {
    const { db, ingress, agent } = fixture()
    let current = true
    const read = vi.fn<ChannelInboundImageReader>().mockImplementation(async () => {
      current = false
      return Buffer.from('image fixture')
    })
    const result = accepted(await ingress.accept({ ...acceptInput(message('revoked', '', 2), read), isCurrent: () => current }))
    expect(read).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ status: 'failed', input: null })
    expect(await agent.peekNextQueued('sess-revoked')).toBeNull()
    expect(db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(0)
  })

  it('启动收口未完成准备；迟到发布不能重开收件或生成第二条提示', async () => {
    const { ingress, agent, inputs } = fixture()
    const read = Promise.withResolvers<Buffer>()
    const task = ingress.accept(acceptInput(message('interrupted', '', 1), () => read.promise))
    try {
      await vi.waitFor(async () => expect(await agent.peekNextQueued('sess-interrupted')).toMatchObject({ channelImagesPending: true }))
      const ref = (await agent.peekNextQueued('sess-interrupted'))!.eventId!
      await ingress.recoverImagePreparations(afterQuietWindow)
      expect(inputs.get(ref).record).toMatchObject({ state: 'cancelled', errorCode: 'CHANNEL_IMAGE_PREPARATION_INTERRUPTED' })
      read.resolve(Buffer.from('late fixture'))
      expect(accepted(await task)).toMatchObject({ status: 'failed', input: null })
      expect(await agent.listPendingOutputs('in-interrupted')).toMatchObject([{ message: { contentCode: 'CHANNEL_IMAGE_PREPARATION_INTERRUPTED' } }])
    } finally {
      read.resolve(Buffer.from('late fixture'))
      await task.catch(() => undefined)
    }
  })

  it('Web 可以向渠道会话提交纯图并编辑本人待发送项；扩展入口仍限本地', async () => {
    const { db, ingress, attachments, modelError, webInputs, inputs } = fixture()
    const record = accepted(await ingress.accept(acceptInput(message('web', '原企微文字'))))
    const sessionId = record.sessionId!
    const bytes = Buffer.from('image fixture')
    db.prepare('UPDATE sessions SET model_id = ? WHERE id = ?').run('provider/text', sessionId)
    modelError.mockReturnValueOnce('MODEL_IMAGE_UNSUPPORTED')
    await expect(attachments.uploadFromWeb(sessionId, bytes, 'image/png', '截图.png')).rejects.toMatchObject({ code: 'MODEL_IMAGE_UNSUPPORTED' })
    expect(modelError).toHaveBeenLastCalledWith('main', 'provider/text')
    expect(db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(0)
    await expect(attachments.upload(sessionId, bytes, 'image/png', '截图.png')).rejects.toMatchObject({ code: 'SESSION_CHANNEL_MISMATCH' })
    const uploaded = await attachments.uploadFromWeb(sessionId, bytes, 'image/png', '截图.png')
    expect(await attachments.content(sessionId, uploaded.id)).toEqual({ attachment: uploaded, bytes })
    const payload = { input: '', attachmentIds: [uploaded.id] }
    const origin = { kind: 'web', operatorId: 'web-user' } as const
    await expect(webInputs.submit(sessionId, payload, 'extension')).rejects.toMatchObject({ code: 'SESSION_CHANNEL_MISMATCH' })
    const ref = await webInputs.submit(sessionId, payload, 'web-pure-image', origin)
    expect(await webInputs.submit(sessionId, payload, 'web-pure-image', origin)).toBe(ref)
    expect((await webInputs.snapshot(sessionId, true)).inputs).toMatchObject([{ id: ref, input: '', attachments: [uploaded], webOrigin: origin }])
    const revision = inputs.get(ref).record.revision
    await expect(webInputs.edit(sessionId, ref, revision, payload, 'other-user')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(webInputs.edit(sessionId, ref, revision, { ...payload, input: '/stop' }, origin.operatorId))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    await webInputs.edit(sessionId, ref, revision, { ...payload, input: '查看截图' }, origin.operatorId)
    expect((await webInputs.snapshot(sessionId, true)).inputs).toMatchObject([{ id: ref, input: '查看截图', attachments: [uploaded], webOrigin: origin }])
  })
})
