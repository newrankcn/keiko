import { describe, expect, it, vi } from 'vitest'
import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  type SessionEntry,
  type SessionHeader,
} from '@earendil-works/pi-coding-agent'
import {
  CONVERSATION_CONTEXT_PREFIX_ID_PREFIX,
  type ConversationContextAnchor,
  type ConversationContextWatermark,
  type ConversationContextWindow,
  type ConversationEntry,
  type ConversationEntryRecord,
  type ConversationEntryStoragePort,
  type SessionAttachmentPort,
} from '@keiko/protocol'
import {
  PiConversationStore,
  WindowedSessionManager,
  foldSessionContextPrefixEntries,
} from '../src/index.js'
import { getCompactedCodemodeStoreKeys } from '../src/codemode.js'

const BASE_USAGE = {
  input: 1200,
  output: 300,
  cacheRead: 400,
  cacheWrite: 100,
  totalTokens: 2000,
  cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 },
}

const PRIVATE_SDK_METHODS = new Set([
  'constructor',
  '_setSessionFile',
  '_loadEntries',
  '_buildIndex',
  '_rewriteFile',
  '_hasConversation',
  '_appendEntry',
])

/** 冷读分支时仅检查匹配的自定义记录，不将普通模型消息误当作宿主数据。 */
function findCustomData(branch: readonly SessionEntry[], customType: string) {
  const entry = branch.findLast((item) => item.type === 'custom' && item.customType === customType)
  return entry?.type === 'custom' ? entry.data : undefined
}

function makeHeader(id = 'sess_window_1', cwd = '/workspace/demo'): SessionHeader {
  return {
    type: 'session',
    version: CURRENT_SESSION_VERSION,
    id,
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd,
  }
}

describe('WindowedSessionManager 契约与行为等价性', () => {
  it('完整覆盖 Pi SDK SessionManager.prototype 的全部公开方法，防止 SDK 升级静默遗漏', () => {
    const sdkPublicMethods = Object.getOwnPropertyNames(SessionManager.prototype)
      .filter((name) => !PRIVATE_SDK_METHODS.has(name))
      .filter((name) => typeof (SessionManager.prototype as unknown as Record<string, unknown>)[name] === 'function')
    const windowedMethods = new Set(
      Object.getOwnPropertyNames(WindowedSessionManager.prototype)
        .filter((name) => typeof (WindowedSessionManager.prototype as unknown as Record<string, unknown>)[name] === 'function'),
    )
    const missing = sdkPublicMethods.filter((name) => !windowedMethods.has(name))
    expect(missing).toEqual([])
  })

  it('在复杂多轮压缩历史下，折叠前缀 + 窗口与全历史 SessionManager.inMemory 投影完全等价', () => {
    const header = makeHeader()
    const fullHistory: SessionEntry[] = [
      {
        type: 'custom',
        id: 'e1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        customType: 'keiko.run',
        data: { runId: 'run_1' },
      },
      {
        type: 'model_change',
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-01-01T00:00:02.000Z',
        provider: 'router',
        modelId: 'virtual-auto',
      },
      {
        type: 'thinking_level_change',
        id: 'e3',
        parentId: 'e2',
        timestamp: '2026-01-01T00:00:03.000Z',
        thinkingLevel: 'high',
      },
      {
        type: 'session_info',
        id: 'e4',
        parentId: 'e3',
        timestamp: '2026-01-01T00:00:04.000Z',
        name: 'Long Session',
      },
      {
        type: 'custom',
        id: 'e5',
        parentId: 'e4',
        timestamp: '2026-01-01T00:00:05.000Z',
        customType: 'pi.virtual-model-state',
        data: { provider: 'router', modelId: 'virtual-auto', state: { bucket: 'fast' } },
      },
      {
        type: 'custom',
        id: 'e6',
        parentId: 'e5',
        timestamp: '2026-01-01T00:00:06.000Z',
        customType: 'codemode-store',
        data: { set: { cursor: 'v1', staleKey: 'old', droppedKey: 'bye' }, delete: [] },
      },
      {
        type: 'custom',
        id: 'e7',
        parentId: 'e6',
        timestamp: '2026-01-01T00:00:07.000Z',
        customType: 'codemode-store',
        data: { set: { cursor: 'v2' }, delete: ['droppedKey'] },
      },
      {
        type: 'message',
        id: 'e8',
        parentId: 'e7',
        timestamp: '2026-01-01T00:00:08.000Z',
        message: { role: 'user', content: 'old prompt with huge body', timestamp: 1000 },
      },
      {
        type: 'message',
        id: 'e9',
        parentId: 'e8',
        timestamp: '2026-01-01T00:00:09.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'old physical reply' }],
          api: 'openai-responses',
          provider: 'openai',
          model: 'gpt-5',
          usage: BASE_USAGE,
          stopReason: 'stop',
          timestamp: 1001,
        },
      },
      {
        type: 'message',
        id: 'e10',
        parentId: 'e9',
        timestamp: '2026-01-01T00:00:10.000Z',
        message: {
          role: 'assistant',
          content: [],
          api: 'pi-virtual',
          provider: 'router',
          model: 'virtual-auto',
          usage: { ...BASE_USAGE, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          stopReason: 'error',
          timestamp: 1002,
        },
      },
      // firstKeptEntryId 从 e11 开始
      {
        type: 'message',
        id: 'e11',
        parentId: 'e10',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: { role: 'user', content: 'kept user message', timestamp: 1003 },
      },
      {
        type: 'message',
        id: 'e12',
        parentId: 'e11',
        timestamp: '2026-01-01T00:00:12.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'kept assistant reply' }],
          api: 'openai-responses',
          provider: 'openai',
          model: 'gpt-5',
          usage: BASE_USAGE,
          stopReason: 'stop',
          timestamp: 1004,
        },
      },
      {
        type: 'compaction',
        id: 'e13',
        parentId: 'e12',
        timestamp: '2026-01-01T00:00:13.000Z',
        summary: 'Summary of earlier work',
        firstKeptEntryId: 'e11',
        tokensBefore: 18000,
        systemMessage: { role: 'system', content: 'You are Keiko.', timestamp: 1005 },
      },
      {
        type: 'custom',
        id: 'e14',
        parentId: 'e13',
        timestamp: '2026-01-01T00:00:14.000Z',
        customType: 'codemode-store',
        data: { set: { freshKey: 'new' }, delete: [] },
      },
      {
        type: 'message',
        id: 'e15',
        parentId: 'e14',
        timestamp: '2026-01-01T00:00:15.000Z',
        message: { role: 'user', content: 'follow-up after compaction', timestamp: 1006 },
      },
    ]

    const fullManager = SessionManager.inMemory(header.cwd, { id: header.id }, [header, ...fullHistory])
    const cutIndex = fullHistory.findIndex((entry) => entry.id === 'e11')
    const prefixEntries = foldSessionContextPrefixEntries(fullHistory.slice(0, cutIndex))
    const windowEntries = fullHistory.slice(cutIndex)

    const windowedManager = new WindowedSessionManager({
      header,
      prefixEntries,
      windowEntries,
      leafId: 'e15',
    })

    // 1. 投影消息、模型、思考等级、会话名完全一致
    expect(windowedManager.buildSessionProjection()).toEqual(fullManager.buildSessionProjection())
    expect(windowedManager.buildSessionContext()).toEqual(fullManager.buildSessionContext())
    expect(windowedManager.getSessionName()).toBe(fullManager.getSessionName())
    expect(windowedManager.getLeafId()).toBe('e15')
    expect(windowedManager.getEntryCount()).toBe(windowEntries.length)

    // 2. 真实窗口首条对象的 parentId 未被篡改
    expect(windowedManager.getEntry('e11')?.parentId).toBe('e10')
    expect(windowedManager.getEntries()[0]?.parentId).toBe('e10')

    // 3. Pi 预览管理器重建（模拟 AgentSession._createBoundaryPreviewManager）的上下文消息、模型与思考等级完全一致
    const previewFull = SessionManager.inMemory(header.cwd, undefined, [header, ...fullManager.getBranch()])
    const previewWindowed = SessionManager.inMemory(header.cwd, undefined, [header, ...windowedManager.getBranch()])
    const fullPreviewProjection = previewFull.buildSessionProjection()
    const windowedPreviewProjection = previewWindowed.buildSessionProjection()
    expect(windowedPreviewProjection.messages).toEqual(fullPreviewProjection.messages)
    expect(windowedPreviewProjection.model).toEqual(fullPreviewProjection.model)
    expect(windowedPreviewProjection.thinkingLevel).toEqual(fullPreviewProjection.thinkingLevel)
    expect(windowedPreviewProjection.entries.map((item) => ({ id: item.sourceEntry.id, messages: item.messages })))
      .toEqual(fullPreviewProjection.entries.map((item) => ({ id: item.sourceEntry.id, messages: item.messages })))

    // 4. 虚拟模型路由状态在折叠前后一致
    const findVirtualState = (branch: readonly SessionEntry[]) => findCustomData(branch, 'pi.virtual-model-state')
    expect(findVirtualState(windowedManager.getBranch())).toEqual(findVirtualState(fullManager.getBranch()))

    // 5. codemode-store 下次压缩待回收 key 集合完全一致
    expect(getCompactedCodemodeStoreKeys(windowedManager.getBranch(), 'e15'))
      .toEqual(getCompactedCodemodeStoreKeys(fullManager.getBranch(), 'e15'))
  })

  it('生成 uuidv7 Entry ID、拒绝合成前缀作为写入目标，并在安全压缩时产出准确锚点', () => {
    const header = makeHeader()
    const appended: Array<{ entry: SessionEntry; anchor?: ConversationContextAnchor }> = []
    const prefixEntries = foldSessionContextPrefixEntries([
      {
        type: 'thinking_level_change',
        id: 'old_think',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        thinkingLevel: 'medium',
      },
      {
        type: 'custom',
        id: 'old_store',
        parentId: 'old_think',
        timestamp: '2026-01-01T00:00:02.000Z',
        customType: 'codemode-store',
        data: { set: { keepMe: 42 }, delete: [] },
      },
    ])
    const keptCompaction: SessionEntry = {
      type: 'compaction',
      id: 'c1',
      parentId: 'old_store',
      timestamp: '2026-01-01T00:00:03.000Z',
      summary: 'prev summary',
      firstKeptEntryId: 'c1',
      tokensBefore: 1000,
      systemMessage: { role: 'system', content: 'Sys prompt', timestamp: 100 },
    }
    const manager = new WindowedSessionManager({
      header,
      prefixEntries,
      windowEntries: [keptCompaction],
      leafId: 'c1',
      onAppend: (entry, anchor) => appended.push({ entry, anchor }),
    })

    const syntheticId = `${CONVERSATION_CONTEXT_PREFIX_ID_PREFIX}0`
    expect(manager.getEntry(syntheticId)).toBeUndefined()
    expect(() => manager.appendContextEdit(syntheticId, null)).toThrow(/Synthetic prefix/)
    expect(() => manager.appendLabelChange(syntheticId, 'mark')).toThrow(/Synthetic prefix/)
    expect(() => manager.appendCompaction('bad', syntheticId, 100)).toThrow(/synthetic prefix/)

    const u1 = manager.appendMessage({ role: 'user', content: 'next turn', timestamp: 200 })
    expect(u1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(manager.getEntry(u1)?.parentId).toBe('c1')

    const c2 = manager.appendCompaction('new summary', u1, 5000)
    const last = appended.at(-1)!
    expect(last.entry.id).toBe(c2)
    expect(last.anchor).toBeDefined()
    expect(last.anchor?.compactionEntryId).toBe(c2)
    expect(last.anchor?.firstKeptEntryId).toBe(u1)
    expect(last.anchor?.prefixEntries).toEqual([
      expect.objectContaining({ kind: 'thinking_level_change', thinkingLevel: 'medium' }),
      expect.objectContaining({ kind: 'codemode_store', set: { keepMe: 42 } }),
    ])
  })
})

describe('PiConversationStore 热窗口缓存与增量追平', () => {
  function createMockStorage() {
    const records: ConversationEntryRecord[] = []
    const anchors = new Map<string, ConversationContextAnchor>()
    let nextRowId = 1

    const readContextWatermark = vi.fn((_session, leafEntryId?: string | null): ConversationContextWatermark => {
      const latest = records.at(-1)
      if (!latest) return { latestRowId: null, leafRowId: null, leafEntryId: null }
      if (leafEntryId === null) return { latestRowId: latest.sourceRef, leafRowId: null, leafEntryId: null }
      const leaf = leafEntryId ? records.findLast((item) => item.entry.id === leafEntryId) : latest
      return {
        latestRowId: latest.sourceRef,
        leafRowId: leaf?.sourceRef ?? null,
        leafEntryId: leaf?.entry.id ?? null,
      }
    })

    const readContextWindow = vi.fn((_session, _runId: string): ConversationContextWindow => {
      const latest = records.at(-1)
      return {
        latestRowId: latest?.sourceRef ?? null,
        leafRowId: latest?.sourceRef ?? null,
        leafEntryId: latest?.entry.id ?? null,
        boundaryRowId: records[0]?.sourceRef ?? null,
        truncated: false,
        prefixEntries: [],
        entries: [...records],
      }
    })

    const readEntriesAfter = vi.fn((_session, afterRowId: string): readonly ConversationEntryRecord[] => {
      const after = BigInt(afterRowId)
      return records.filter((item) => BigInt(item.sourceRef) > after)
    })

    const append = vi.fn((_session, runId: string | null, entries: readonly ConversationEntry[]): readonly ConversationEntryRecord[] => {
      return entries.map((entry) => {
        const existing = records.find((item) => item.entry.id === entry.id)
        if (existing) return existing
        const saved: ConversationEntryRecord = { sourceRef: String(nextRowId++), runId, entry: structuredClone(entry) }
        records.push(saved)
        return saved
      })
    })

    const saveContextAnchor = vi.fn((_session, _runId: string | null, anchor: ConversationContextAnchor) => {
      anchors.set(anchor.compactionEntryId, structuredClone(anchor))
    })

    const storage: ConversationEntryStoragePort = {
      transaction: (_agentId, mutation) => mutation(),
      session: (identity) => ({ id: identity.id, createdAt: '2026-01-01T00:00:00.000Z' }),
      readContextWindow,
      readContextWatermark,
      readEntriesAfter,
      saveContextAnchor,
      readBranchRange: () => [],
      read: (_session, query) => {
        if (query.latest) return records.length ? [records.at(-1)!] : []
        if (query.entryId) return records.filter((item) => item.entry.id === query.entryId)
        return [...records]
      },
      append,
      replaceInput: () => undefined,
    }

    return { storage, records, anchors, readContextWindow, readContextWatermark, readEntriesAfter, saveContextAnchor }
  }

  it('正式用户消息重新投影时保留正文、引用位置与同位置顺序，兼容旧记录且拒绝损坏坐标', async () => {
    const session = { id: 'sess_refs', agentId: 'main' }
    const { storage, records } = createMockStorage()
    const store = new PiConversationStore(storage)
    const content = '改成每天一次。再补一句。'
    const references = [{ id: 'first', content: '执行频率', offset: 0 }, { id: 'second', content: '失败重试', comment: '最多三次。', offset: 7 },
      { id: 'third', content: '同一位置', offset: 7 }]
    const message = { id: 'm1', recordId: '0', role: 'user' as const, runId: 'run_1', sessionId: session.id,
      content, references, createdAt: '2026-01-01T00:00:00.000Z' }
    const source = store.persist(session, message, [], false)
    const read = () => new PiConversationStore(storage).readReferences(session, [source])[0]
    expect(read()).toMatchObject({ sourceRef: source, role: 'user', content, references })
    const cold = new PiConversationStore(storage)
    const manager = await cold.open(session, '/work', 'run_2')
    expect(findCustomData(manager.getBranch(), 'keiko.host-message')).toMatchObject({ content, references })
    cold.detach(session.id)
    const data = records[0]!.entry.data as { references: unknown }
    data.references = [{ id: 'legacy', content: '旧引用' }]
    expect(read()?.references).toStrictEqual(data.references)
    data.references = [{ ...references[0], offset: content.length + 1 }]
    expect(read).toThrow(expect.objectContaining({ code: 'STORAGE_CONSISTENCY_ERROR' }))
  })

  it('支持完全命中、O(Δ) 增量追平、压缩后内存滑窗裁剪，以及同 Run 重开安全冷读', async () => {
    const mock = createMockStorage()
    const loadImage = vi.fn(async () => ({ data: 'ZmFrZS1pbWFnZQ==', mimeType: 'image/png' }))
    const files: SessionAttachmentPort = {
      archive: vi.fn(async () => ({
        id: 'img_00000000-0000-4000-8000-000000000001',
        kind: 'image' as const,
        fileName: 'pic.png',
        mimeType: 'image/png',
        byteSize: 10,
        sha256: 'a'.repeat(64),
      })),
      load: loadImage,
    }
    let clock = 1_000
    const store = new PiConversationStore(mock.storage, () => files, {
      maxSessions: 4,
      maxBytes: 1024 * 1024,
      idleTtlMs: 60_000,
      now: () => clock,
    })
    const session = { id: 'sess_cache', agentId: 'main' }

    // 初始写入一条带图片清单的记录，首次 open 走冷加载并水合图片一次
    mock.storage.append(session, 'run_1', [
      {
        id: 'e_img',
        parentId: null,
        type: 'message',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'user',
          content: [{ type: 'image', data: '', mimeType: 'image/png' }],
          timestamp: 1000,
        },
        keikoAttachments: {
          version: 1,
          bindings: [{
            path: ['message', 'content', 0, 'data'],
            attachment: {
              id: 'img_00000000-0000-4000-8000-000000000001',
              kind: 'image',
              fileName: 'pic.png',
              mimeType: 'image/png',
              byteSize: 10,
              sha256: 'a'.repeat(64),
            },
          }],
        },
      },
    ])

    const m1 = await store.open(session, '/work', 'run_1')
    expect(mock.readContextWindow).toHaveBeenCalledTimes(1)
    expect(loadImage).toHaveBeenCalledTimes(1)
    store.detach(session.id)

    // 1. 水位未变：再次 open 完全命中热缓存，零冷读、零图片重解码
    const m2 = await store.open(session, '/work', 'run_1')
    expect(mock.readContextWindow).toHaveBeenCalledTimes(1)
    expect(mock.readEntriesAfter).toHaveBeenCalledTimes(0)
    expect(loadImage).toHaveBeenCalledTimes(1)
    expect(m2.getLeafId()).toBe('e_img')
    store.detach(session.id)

    // 2. 外部追加一条新用户输入后开启 run_2：触发 O(Δ) 增量追平，仍不重读窗口或旧图片
    mock.storage.append(session, 'run_2', [
      {
        id: 'e_host_2',
        parentId: 'e_img',
        type: 'custom',
        customType: 'keiko.host-message',
        timestamp: '2026-01-01T00:00:02.000Z',
        data: { runId: 'run_2', role: 'user', content: 'turn 2' },
      },
    ])
    const m3 = await store.open(session, '/work', 'run_2')
    expect(mock.readContextWindow).toHaveBeenCalledTimes(1)
    expect(mock.readEntriesAfter).toHaveBeenCalledTimes(1)
    expect(loadImage).toHaveBeenCalledTimes(1)
    expect(m3.getLeafId()).toBe('e_host_2')

    // 3. 在 run_2 中写入 system + user + compaction，同事务落盘锚点并在 detach 时滑窗裁剪
    m3.appendMessage({ role: 'system', content: 'Sys prompt', timestamp: 2000 })
    const keptId = m3.appendMessage({ role: 'user', content: 'turn 2 body', timestamp: 2001 })
    const compId = m3.appendCompaction('summary 2', keptId, 4096)
    store.transaction('main', () => {
      store.flush(session, true)
    })
    expect(mock.saveContextAnchor).toHaveBeenCalledTimes(1)
    expect(mock.anchors.get(compId)?.firstKeptEntryId).toBe(keptId)
    store.detach(session.id)

    // 4. 开启新 run_3：直接命中内存滑窗后的精简缓存，不含已被裁掉的 e_img / e_host_2
    const m4 = await store.open(session, '/work', 'run_3')
    expect(mock.readContextWindow).toHaveBeenCalledTimes(1)
    expect(m4.getEntry('e_img')).toBeUndefined()
    expect(m4.getEntry(keptId)).toBeDefined()
    expect(m4.getEntry(compId)).toBeDefined()
    store.detach(session.id)

    // 5. 若以刚发生过内部滑窗的同一 run_2 重开：自动回退冷读确保包含 run_2 起始记录
    const m5 = await store.open(session, '/work', 'run_2')
    expect(mock.readContextWindow).toHaveBeenCalledTimes(2)
    expect(m5.getEntry('e_host_2')).toBeDefined()
    store.detach(session.id)

    // 6. 超过空闲 TTL 后缓存过期
    clock += 120_000
    await store.open(session, '/work', 'run_4')
    expect(mock.readContextWindow).toHaveBeenCalledTimes(3)
    store.detach(session.id)
    expect(m1.getSessionId()).toBe(session.id)
  })

  it('按 LRU 会话数上限驱逐旧会话，并支持按会话与按 Agent 显式失效', async () => {
    const mock = createMockStorage()
    const store = new PiConversationStore(mock.storage, undefined, { maxSessions: 2, maxBytes: 1024 * 1024 })
    const s1 = { id: 's1', agentId: 'a1' }
    const s2 = { id: 's2', agentId: 'a1' }
    const s3 = { id: 's3', agentId: 'a2' }

    await store.open(s1, '/w', 'r1'); store.detach('s1')
    await store.open(s2, '/w', 'r2'); store.detach('s2')
    expect(store.getCacheStats().sessions).toBe(2)

    // 触达上限后打开 s3，最久未访问的 s1 被驱逐
    await store.open(s3, '/w', 'r3'); store.detach('s3')
    expect(store.getCacheStats().sessions).toBe(2)
    await store.open(s1, '/w', 'r1b'); store.detach('s1')
    expect(mock.readContextWindow).toHaveBeenCalledTimes(4)

    store.invalidateAgent('a2')
    expect(store.getCacheStats().sessions).toBe(1)
    store.invalidateSession('s1')
    expect(store.getCacheStats().sessions).toBe(0)
  })
})
