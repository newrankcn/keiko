import {
  conversationRecordId,
  parseChatAttachments, parseCommandSpans,
  parseContentReferences,
  type CommandSpan,
  type ContentReference,
  type ConversationContent,
  type ConversationContentPort,
  type ConversationContextAnchor,
  type ConversationContextPrefixEntry,
  type ConversationContextReadOptions,
  type ConversationEntry,
  type ConversationEntryRecord,
  type ConversationEntryStoragePort,
  type Message,
  type Session,
  type SessionAttachmentPort,
  type ToolCall,
  type ToolResult,
} from '@keiko/protocol'
import { uuidv7 } from '@earendil-works/pi-ai'
import { CURRENT_SESSION_VERSION, type SessionEntry, type SessionHeader, type SessionManager } from '@earendil-works/pi-coding-agent'
import {
  assertNoInlineConversationImages,
  conversationImageAttachments,
  externalizeConversationImages,
  hasConversationAttachmentManifest,
  hasConversationImages,
  hydrateConversationImages,
} from './conversation-attachments.js'
import { WindowedSessionManager } from './windowed-session-manager.js'

type Identity = Pick<Session, 'id' | 'agentId'>

const DEFAULT_MAX_CACHED_SESSIONS = 16
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024
const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000
const MAX_DELTA_CATCHUP_ENTRIES = 64

/** 活跃会话热上下文窗口缓存的可选内部预算配置。 */
export interface PiConversationCacheOptions {
  /** 最多缓存的活跃会话数；传 0 可禁用热缓存。 */
  maxSessions?: number
  /** 全部缓存窗口的估算总字节上限（含已还原的图片载荷）。 */
  maxBytes?: number
  /** 空闲过期时间（毫秒）。 */
  idleTtlMs?: number
  /** 时钟注入（供确定性单测控制过期判断）。 */
  now?: () => number
}

interface CachedWindowRecord {
  sourceRef: string
  runId: string | null
  entry: SessionEntry
}

interface WarmContextWindow {
  identity: Identity
  latestRowId: string | null
  leafRowId: string | null
  leafEntryId: string | null
  boundaryRowId: string | null
  truncated: boolean
  prefixEntries: readonly ConversationContextPrefixEntry[]
  entries: readonly CachedWindowRecord[]
  /** 若某 Run 结束时在内存中滑窗裁掉了自身前半段，同 Run 重开须冷读核对恢复边界。 */
  slidRunId: string | null
  estimatedBytes: number
  lastAccessedAt: number
}

interface CommittedAppend {
  sourceRef: string
  runId: string | null
  entry: SessionEntry
  anchor?: ConversationContextAnchor
}

interface OpenConversation {
  identity: Identity
  manager: WindowedSessionManager
  runId: string
  baseWindow: WarmContextWindow
  pending: Map<string, ConversationEntry>
  pendingAnchors: Map<string, ConversationContextAnchor>
  prepared: Map<string, ConversationEntry>
  preparing: Map<string, Promise<ConversationEntry>>
  committedAppends: CommittedAppend[]
  dirty: boolean
}

/** 使用 Pi 的公开生成器；身份在创建事务前分配，恢复时必须沿用数据库 ID。 */
export function createSessionId(): string { return uuidv7() }

/** Pi 持有有界执行快照及待提交变更；完整物理 Entry、上下文锚点与业务事实通过同一个宿主事务提交。 */
export class PiConversationStore implements ConversationContentPort {
  private readonly opened = new Map<string, OpenConversation>()
  private readonly opening = new Set<string>()
  private readonly transactions = new Map<string, Map<OpenConversation, Map<string, CommittedAppend>>>()
  private readonly warmCache = new Map<string, WarmContextWindow>()
  private warmCacheBytes = 0
  private readonly maxCachedSessions: number
  private readonly maxCacheBytes: number
  private readonly idleTtlMs: number
  private readonly now: () => number

  constructor(
    private readonly storage: ConversationEntryStoragePort,
    private readonly files?: () => SessionAttachmentPort,
    cacheOptions?: PiConversationCacheOptions,
  ) {
    this.maxCachedSessions = Math.max(0, cacheOptions?.maxSessions ?? DEFAULT_MAX_CACHED_SESSIONS)
    this.maxCacheBytes = Math.max(0, cacheOptions?.maxBytes ?? DEFAULT_MAX_CACHE_BYTES)
    this.idleTtlMs = Math.max(0, cacheOptions?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS)
    this.now = cacheOptions?.now ?? (() => Date.now())
  }

  /** 图片 I/O 在业务事务前完成；并发提交共享同一 Entry 的准备结果，失败不会退回内联存储。 */
  async prepare(agentId: string, sessionId: string): Promise<void> {
    for (const live of this.opened.values()) {
      if (live.identity.agentId !== agentId || live.identity.id !== sessionId) continue
      while (true) {
        const entry = [...live.pending.values()].find((candidate) => !live.prepared.has(candidate.id))
        if (!entry) break
        let preparing = live.preparing.get(entry.id)
        if (!preparing) {
          preparing = externalizeConversationImages(live.identity, entry, this.files?.(), live.runId)
          live.preparing.set(entry.id, preparing)
        }
        try {
          const prepared = await preparing
          if (live.pending.get(entry.id) === entry) live.prepared.set(entry.id, prepared)
          live.preparing.delete(entry.id)
        } catch (error) {
          // 尚未提交的执行快照不能阻止随后写入失败/取消事实；原生内存由执行器退出时丢弃。
          if (live.pending.get(entry.id) === entry) {
            live.dirty = true
            live.pending.clear()
            live.pendingAnchors.clear()
            live.prepared.clear()
            live.preparing.clear()
            this.invalidateSession(sessionId)
          }
          throw error
        }
      }
    }
  }

  /** 子工具图片也要先落盘再确认结果；只把文件描述交给业务结果，原始富内容不受改写。 */
  async archiveToolImages(session: Identity, result: { content: unknown; details?: unknown }): Promise<readonly import('@keiko/protocol').Attachment[]> {
    const entry = await externalizeConversationImages(session, {
      id: 'tool-result-capture', parentId: null, type: 'message', timestamp: new Date().toISOString(),
      message: { role: 'toolResult', content: result.content, details: result.details },
    }, this.files?.())
    return conversationImageAttachments(entry)
  }

  /** 已确认工具结果恢复图片时只读文件，不触发原工具或重新执行外部副作用。 */
  async restoreToolResult(session: Identity, result: ToolResult): Promise<import('@earendil-works/pi-coding-agent').AgentToolResult<ToolResult>> {
    const content: import('@keiko/protocol').ToolResultContent[] = [{ type: 'text', text: result.output }]
    for (const attachment of result.attachments ?? []) {
      if (attachment.kind !== 'image') continue
      const files = this.files?.()
      if (!files) throw consistencyError('Session attachment storage is unavailable')
      content.push({ type: 'image', ...await files.load(session, attachment) })
    }
    return { content, details: result }
  }

  /** 最外层事务成功后才确认捕获记录并推进已提交窗口；回滚时标记脏状态并驱逐热缓存。 */
  transaction<T>(agentId: string, mutation: () => T, notice?: import('@keiko/protocol').TransactionCommitNotice): T {
    if (this.transactions.has(agentId)) return this.storage.transaction(agentId, mutation, notice)
    const written = new Map<OpenConversation, Map<string, CommittedAppend>>()
    this.transactions.set(agentId, written)
    try {
      const result = this.storage.transaction(agentId, mutation, notice)
      for (const [live, committed] of written) {
        for (const [id, item] of committed) {
          if (live.pending.has(id)) {
            live.pending.delete(id)
            live.prepared.delete(id)
            live.pendingAnchors.delete(id)
          }
          live.committedAppends.push(item)
        }
      }
      return result
    } catch (error) {
      for (const live of written.keys()) {
        live.dirty = true
        this.invalidateSession(live.identity.id)
      }
      throw error
    } finally {
      this.transactions.delete(agentId)
    }
  }

  /**
   * 装载当前活跃分支的有界执行窗口（O(K)），并优先通过 O(1) 水位核对命中或增量追平热缓存。
   * 仅保留边界前折叠状态与窗口内真实 Entry，不再向内存加载旧历史占位。
   */
  async open(
    session: Identity,
    cwd: string,
    runId: string,
    options?: ConversationContextReadOptions,
  ): Promise<SessionManager> {
    if (this.opened.has(session.id) || this.opening.has(session.id)) {
      throw Object.assign(new Error('会话执行器尚未退出'), { code: 'WORKSPACE_BUSY' })
    }
    if (CURRENT_SESSION_VERSION !== 3) throw consistencyError('Unsupported Pi Entry format')
    this.opening.add(session.id)
    try {
      const persisted = this.storage.session(session)
      const windowSnapshot = await this.loadContextWindow(session, runId, options)
      const header: SessionHeader = {
        type: 'session',
        version: CURRENT_SESSION_VERSION,
        id: session.id,
        timestamp: persisted.createdAt,
        cwd,
      }
      const liveRef: { current?: OpenConversation } = {}
      const manager = new WindowedSessionManager({
        header,
        prefixEntries: windowSnapshot.prefixEntries,
        windowEntries: windowSnapshot.entries.map((item) => item.entry),
        leafId: windowSnapshot.leafEntryId,
        anchorBoundaryEntryId: windowSnapshot.entries[0]?.entry.id ?? null,
        assertWritable: () => {
          if (!liveRef.current || this.opened.get(session.id) !== liveRef.current) throw consistencyError('Stale Pi execution')
        },
        onAppend: (entry, anchor) => {
          const current = liveRef.current
          if (!current) throw consistencyError('Stale Pi execution')
          if (!current.pending.has(entry.id)) {
            current.pending.set(entry.id, structuredClone(entry) as unknown as ConversationEntry)
          }
          if (anchor) {
            current.pendingAnchors.set(entry.id, structuredClone(anchor))
          }
        },
      })
      const live: OpenConversation = {
        identity: session,
        manager,
        runId,
        baseWindow: windowSnapshot,
        pending: new Map(),
        pendingAnchors: new Map(),
        prepared: new Map(),
        preparing: new Map(),
        committedAppends: [],
        dirty: false,
      }
      liveRef.current = live
      this.opened.set(session.id, live)
      return manager.asSessionManager()
    } finally {
      this.opening.delete(session.id)
    }
  }

  /**
   * 等待执行器及已受理写入退出后释放；
   * 干净退出时将已提交变更同步进热缓存（有新压缩时直接在内存滑窗裁剪），异常退出则丢弃缓存。
   */
  detach(sessionId: string): void {
    const live = this.opened.get(sessionId)
    this.opened.delete(sessionId)
    if (!live) return
    if (live.dirty || live.pending.size > 0 || live.preparing.size > 0) {
      this.invalidateSession(sessionId)
      return
    }
    const updated = this.finalizeWarmWindow(live)
    if (updated) this.putWarmWindow(updated)
    else this.invalidateSession(sessionId)
  }

  /** 失效单个会话的热上下文缓存。 */
  invalidateSession(sessionId: string): void {
    const existing = this.warmCache.get(sessionId)
    if (!existing) return
    this.warmCache.delete(sessionId)
    this.warmCacheBytes = Math.max(0, this.warmCacheBytes - existing.estimatedBytes)
  }

  /** 失效指定 Agent 下全部会话的热上下文缓存。 */
  invalidateAgent(agentId: string): void {
    for (const [sessionId, cached] of [...this.warmCache.entries()]) {
      if (cached.identity.agentId === agentId) {
        this.invalidateSession(sessionId)
      }
    }
  }

  /** 暴露当前热缓存中的会话数与估算字节数（供诊断与确定性测试核验）。 */
  getCacheStats(): { sessions: number; estimatedBytes: number } {
    return { sessions: this.warmCache.size, estimatedBytes: this.warmCacheBytes }
  }

  flush(session: Identity, includeModelResponse = false, inputRef?: string): void {
    const live = this.opened.get(session.id)
    if (!live?.pending.size) return
    const transaction = this.transactions.get(session.agentId)
    if (!transaction) throw consistencyError('Pi Entry flush requires a host transaction')
    const written = transaction.get(live) ?? new Map<string, CommittedAppend>()
    const nativeEntries: ConversationEntry[] = []
    for (const entry of live.pending.values()) {
      if (written.has(entry.id)) continue
      // 观察/计量事件不能抢先提交尚无正式提交或丢弃决策的助手响应及其后继。
      if (!includeModelResponse && entry.type === 'message' && (entry.message as { role?: string })?.role === 'assistant') break
      // 引导的上下文 Entry 必须和自己的正式提交同事务，不能被计量或前一条助手消息抢先刷入。
      if (entry.type === 'custom_message' && entry.customType === 'keiko.user-input' &&
          (!inputRef || (entry.details as { inputRef?: string } | undefined)?.inputRef !== inputRef)) break
      nativeEntries.push(entry)
    }
    if (!nativeEntries.length) return
    const persistedRecords = this.storage.append(session, live.runId, nativeEntries.map((entry) => {
      const prepared = live.prepared.get(entry.id)
      if (prepared) return prepared
      // 宿主事务中新建的纯文本记录可同步追加；图片一律要求先经过 prepare。
      if (hasConversationImages(entry)) throw consistencyError('Image Entry was not prepared before its transaction')
      return entry
    }))
    for (let index = 0; index < nativeEntries.length; index += 1) {
      const nativeEntry = nativeEntries[index]!
      const saved = persistedRecords[index]!
      const anchor = live.pendingAnchors.get(nativeEntry.id)
      if (anchor) {
        this.storage.saveContextAnchor(session, live.runId, anchor)
      }
      written.set(nativeEntry.id, {
        sourceRef: saved.sourceRef,
        runId: saved.runId,
        entry: nativeEntry as unknown as SessionEntry,
        ...(anchor ? { anchor } : {}),
      })
    }
    transaction.set(live, written)
  }

  read(session: Identity): readonly ConversationContent[] {
    return this.project(session, this.storage.read(session, { contentOnly: true }))
  }

  readReferences(session: Identity, sourceRefs: readonly string[]): readonly ConversationContent[] {
    return sourceRefs.length ? this.project(session, this.storage.read(session, { sourceRefs })) : []
  }

  replaceInput(
    session: Identity,
    runId: string,
    sourceRef: string,
    input: string,
    references?: readonly ContentReference[],
    attachments?: readonly import('@keiko/protocol').ChatAttachment[],
    commandSpans?: readonly CommandSpan[],
  ): void {
    if (this.opened.has(session.id) || this.opening.has(session.id)) {
      throw Object.assign(new Error('会话执行器尚未退出'), { code: 'WORKSPACE_BUSY' })
    }
    this.invalidateSession(session.id)
    this.storage.replaceInput(session, runId, sourceRef, input, references, attachments, commandSpans)
  }

  persistToolCall(session: Identity, runId: string, call: ToolCall): string {
    this.flush(session)
    const candidates = this.project(session, this.storage.read(session, { runId, committedToolCallId: call.toolCallId }))
    const match = candidates.find((entry) => entry.toolCalls?.some((item) =>
      item.toolCallId === call.toolCallId && item.arguments === call.arguments))
    return match?.sourceRef ?? this.appendHost(session, runId, 'keiko.tool-call.v1', {
      runId, call: { toolCallId: call.toolCallId, name: call.name, arguments: call.arguments },
    })
  }

  persistToolResult(session: Identity, runId: string, result: ToolResult): string {
    this.flush(session)
    // 宿主已在同事务核对关联的 tool.finished；重试复用已提交结果，不扫描历史寻找跨文件补交窗口。
    return this.appendHost(session, runId, 'keiko.tool-result.v1', { runId, result })
  }

  persist(session: Identity, message: Message, usedRefs: readonly string[], requireNative: boolean, inputRef?: string): string {
    const nativeIds = [...this.opened.get(session.id)?.pending.values() ?? []]
      .filter((entry) => entry.type === 'message' && (entry.message as { role?: string })?.role === message.role).map((entry) => entry.id)
    this.flush(session, true, inputRef)
    const used = new Set(usedRefs)
    const calls = message.toolCalls?.map((call) => call.toolCallId) ?? []
    const candidates = inputRef ? [] : nativeIds.length ? this.project(session, nativeIds.flatMap((entryId) => this.storage.read(session, { entryId })))
      : this.runContents(session, message.runId)
    const match = message.commandSpans?.length ? undefined : candidates.find((entry) => !entry.toolCallOnly && !used.has(entry.sourceRef) &&
      entry.role === message.role && entry.toolCallId === message.toolCallId && entry.content === message.content &&
      JSON.stringify(entry.references ?? []) === JSON.stringify(message.references ?? []) &&
      JSON.stringify(entry.attachments ?? []) === JSON.stringify(message.attachments ?? []) &&
      !entry.commandSpans?.length &&
      JSON.stringify(entry.toolCalls?.map((call) => call.toolCallId) ?? []) === JSON.stringify(calls))
    if (match) return match.sourceRef
    if (requireNative) throw consistencyError('Committed model message has no complete Pi Entry')
    return this.appendHost(session, message.runId, 'keiko.host-message', {
      messageId: message.id, runId: message.runId, role: message.role, content: message.content,
      toolCalls: message.toolCalls, toolCallId: message.toolCallId,
      ...(message.references?.length ? { references: message.references } : {}),
      ...(message.commandSpans?.length ? { commandSpans: message.commandSpans } : {}),
      ...(message.role === 'user' ? { attachments: message.attachments ?? [] } : {}),
    }, inputRef)
  }

  private async loadContextWindow(
    session: Identity,
    runId: string,
    options?: ConversationContextReadOptions,
  ): Promise<WarmContextWindow> {
    const cached = this.getValidWarmWindow(session, runId)
    if (cached) {
      const watermark = this.storage.readContextWatermark(session, options?.leafEntryId)
      if (
        cached.latestRowId === watermark.latestRowId &&
        cached.leafRowId === watermark.leafRowId &&
        cached.leafEntryId === watermark.leafEntryId
      ) {
        return cached
      }
      const caughtUp = await this.tryDeltaCatchup(session, cached, watermark, options)
      if (caughtUp) {
        this.putWarmWindow(caughtUp)
        return caughtUp
      }
      this.invalidateSession(session.id)
    }

    const loaded = this.storage.readContextWindow(session, runId, options)
    const hydrated = await this.hydrateRecords(session, loaded.entries)
    const snapshot: WarmContextWindow = {
      identity: session,
      latestRowId: loaded.latestRowId,
      leafRowId: loaded.leafRowId,
      leafEntryId: loaded.leafEntryId,
      boundaryRowId: loaded.boundaryRowId,
      truncated: loaded.truncated,
      prefixEntries: loaded.prefixEntries,
      entries: hydrated,
      slidRunId: null,
      estimatedBytes: estimateWindowBytes(loaded.prefixEntries, hydrated),
      lastAccessedAt: this.now(),
    }
    this.putWarmWindow(snapshot)
    return snapshot
  }

  private async tryDeltaCatchup(
    session: Identity,
    cached: WarmContextWindow,
    watermark: import('@keiko/protocol').ConversationContextWatermark,
    options?: ConversationContextReadOptions,
  ): Promise<WarmContextWindow | null> {
    if (options?.leafEntryId === null) return null
    if (watermark.latestRowId === null || watermark.leafRowId === null || watermark.leafEntryId === null) return null
    if (cached.latestRowId !== null && conversationRecordId(watermark.latestRowId) <= conversationRecordId(cached.latestRowId)) {
      return null
    }
    const delta = this.storage.readEntriesAfter(session, cached.latestRowId ?? '0', MAX_DELTA_CATCHUP_ENTRIES + 1)
    if (delta.length === 0 || delta.length > MAX_DELTA_CATCHUP_ENTRIES) return null
    let expectedParent = cached.leafEntryId
    for (const row of delta) {
      // 外部写入新的压缩检查点或非连续分支时直接退回冷加载，确保边界与锚点精确。
      if (row.entry.type === 'compaction' || row.entry.type === 'branch_summary') return null
      if (row.entry.parentId !== expectedParent) return null
      expectedParent = row.entry.id
    }
    if (expectedParent !== watermark.leafEntryId) return null
    const hydratedDelta = await this.hydrateRecords(session, delta)
    const entries = [...cached.entries, ...hydratedDelta]
    return {
      ...cached,
      latestRowId: watermark.latestRowId,
      leafRowId: watermark.leafRowId,
      leafEntryId: watermark.leafEntryId,
      boundaryRowId: cached.boundaryRowId ?? hydratedDelta[0]?.sourceRef ?? null,
      entries,
      estimatedBytes: cached.estimatedBytes + estimateRecordsBytes(hydratedDelta),
      lastAccessedAt: this.now(),
    }
  }

  private finalizeWarmWindow(live: OpenConversation): WarmContextWindow | null {
    if (live.committedAppends.length === 0) {
      return { ...live.baseWindow, lastAccessedAt: this.now() }
    }
    // 发生分支跳转/摘要时放弃增量拼接，留待下次按目标叶子冷装载对应分支的干净线性窗口。
    let expectedParent = live.baseWindow.leafEntryId
    for (const item of live.committedAppends) {
      if (item.entry.type === 'branch_summary' || item.entry.parentId !== expectedParent) return null
      expectedParent = item.entry.id
    }
    const merged: CachedWindowRecord[] = [
      ...live.baseWindow.entries,
      ...live.committedAppends.map(({ sourceRef, runId, entry }) => ({ sourceRef, runId, entry })),
    ]
    const lastCommitted = live.committedAppends.at(-1)!
    let latestRowId = live.baseWindow.latestRowId
    for (const item of live.committedAppends) {
      if (latestRowId === null || conversationRecordId(item.sourceRef) > conversationRecordId(latestRowId)) {
        latestRowId = item.sourceRef
      }
    }
    const leafId = live.manager.getLeafId()
    const leafRecord = leafId ? merged.findLast((item) => item.entry.id === leafId) : undefined

    // 本轮若提交了新的安全压缩锚点，直接在内存中滑窗裁剪掉已摘要旧条目，保持常驻 O(K)。
    let latestAnchor: ConversationContextAnchor | undefined
    for (let index = live.committedAppends.length - 1; index >= 0; index -= 1) {
      const candidate = live.committedAppends[index]!.anchor
      if (candidate) {
        latestAnchor = candidate
        break
      }
    }
    if (latestAnchor) {
      const cutIndex = merged.findIndex((item) => item.entry.id === latestAnchor!.firstKeptEntryId)
      if (cutIndex >= 0) {
        const trimmed = merged.slice(0, cutIndex)
        const kept = merged.slice(cutIndex)
        const slidCurrentRun = trimmed.some((item) => item.runId === live.runId)
        return {
          identity: live.identity,
          latestRowId,
          leafRowId: leafRecord?.sourceRef ?? lastCommitted.sourceRef,
          leafEntryId: leafRecord?.entry.id ?? lastCommitted.entry.id,
          boundaryRowId: kept[0]?.sourceRef ?? null,
          truncated: true,
          prefixEntries: latestAnchor.prefixEntries,
          entries: kept,
          slidRunId: slidCurrentRun ? live.runId : null,
          estimatedBytes: estimateWindowBytes(latestAnchor.prefixEntries, kept),
          lastAccessedAt: this.now(),
        }
      }
    }

    return {
      identity: live.identity,
      latestRowId,
      leafRowId: leafRecord?.sourceRef ?? lastCommitted.sourceRef,
      leafEntryId: leafRecord?.entry.id ?? lastCommitted.entry.id,
      boundaryRowId: live.baseWindow.boundaryRowId ?? merged[0]?.sourceRef ?? null,
      truncated: live.baseWindow.truncated,
      prefixEntries: live.baseWindow.prefixEntries,
      entries: merged,
      slidRunId: live.baseWindow.slidRunId,
      estimatedBytes: live.baseWindow.estimatedBytes + estimateRecordsBytes(
        live.committedAppends.map(({ sourceRef, runId, entry }) => ({ sourceRef, runId, entry })),
      ),
      lastAccessedAt: this.now(),
    }
  }

  private getValidWarmWindow(session: Identity, runId: string): WarmContextWindow | null {
    if (this.maxCachedSessions === 0 || this.maxCacheBytes === 0) return null
    const cached = this.warmCache.get(session.id)
    if (!cached) return null
    const currentTime = this.now()
    if (
      cached.identity.agentId !== session.agentId ||
      (this.idleTtlMs > 0 && currentTime - cached.lastAccessedAt > this.idleTtlMs)
    ) {
      this.invalidateSession(session.id)
      return null
    }
    // 同一 Run 刚在内存中滑窗裁掉自身前半段后又立即被重开恢复时，强制冷读以确保包含当前 Run 起始边界。
    if (cached.slidRunId === runId) {
      return null
    }
    // 刷新 LRU 位置。
    cached.lastAccessedAt = currentTime
    this.warmCache.delete(session.id)
    this.warmCache.set(session.id, cached)
    return cached
  }

  private putWarmWindow(snapshot: WarmContextWindow): void {
    if (this.maxCachedSessions === 0 || this.maxCacheBytes === 0) return
    this.invalidateSession(snapshot.identity.id)
    if (snapshot.estimatedBytes > this.maxCacheBytes) return
    this.evictExpired()
    while (
      this.warmCache.size >= this.maxCachedSessions ||
      (this.warmCache.size > 0 && this.warmCacheBytes + snapshot.estimatedBytes > this.maxCacheBytes)
    ) {
      const oldestKey = this.warmCache.keys().next().value
      if (oldestKey === undefined) break
      this.invalidateSession(oldestKey)
    }
    this.warmCache.set(snapshot.identity.id, snapshot)
    this.warmCacheBytes += snapshot.estimatedBytes
  }

  private evictExpired(): void {
    if (this.idleTtlMs <= 0) return
    const currentTime = this.now()
    for (const [sessionId, cached] of [...this.warmCache.entries()]) {
      if (currentTime - cached.lastAccessedAt > this.idleTtlMs) {
        this.invalidateSession(sessionId)
      }
    }
  }

  private async hydrateRecords(
    session: Identity,
    rows: readonly ConversationEntryRecord[],
  ): Promise<CachedWindowRecord[]> {
    const images = new Map<string, Promise<{ data: string; mimeType: string }>>()
    const records: CachedWindowRecord[] = new Array(rows.length)
    const pendingHydrations: Array<{ index: number; promise: Promise<ConversationEntry> }> = []
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!
      if (hasConversationAttachmentManifest(row.entry)) {
        records[index] = { sourceRef: row.sourceRef, runId: row.runId, entry: row.entry as unknown as SessionEntry }
        pendingHydrations.push({
          index,
          promise: hydrateConversationImages(session, row.entry, this.files?.(), images),
        })
      } else {
        assertNoInlineConversationImages(row.entry)
        records[index] = { sourceRef: row.sourceRef, runId: row.runId, entry: row.entry as unknown as SessionEntry }
      }
    }
    if (pendingHydrations.length > 0) {
      const hydrated = await Promise.all(pendingHydrations.map(({ promise }) => promise))
      for (let offset = 0; offset < pendingHydrations.length; offset += 1) {
        const target = pendingHydrations[offset]!
        records[target.index] = {
          ...records[target.index]!,
          entry: hydrated[offset] as unknown as SessionEntry,
        }
      }
    }
    return records
  }

  private runContents(session: Identity, runId: string): readonly ConversationContent[] {
    return this.project(session, this.storage.read(session, { runId, contentOnly: true }))
  }

  private appendHost(session: Identity, runId: string, customType: string, data: unknown, inputRef?: string): string {
    const live = this.opened.get(session.id)
    let id: string
    if (live) {
      id = live.manager.appendCustomEntry(customType, data)
      this.flush(session, false, inputRef)
    } else {
      id = uuidv7()
      const last = this.storage.read(session, { latest: true })[0]
      this.storage.append(session, runId, [{
        id,
        parentId: last?.entry.id ?? null,
        type: 'custom',
        timestamp: new Date().toISOString(),
        customType,
        data,
      }])
    }
    const record = this.storage.read(session, { entryId: id })[0]
    if (!record) throw consistencyError('Host Entry was not persisted')
    return record.sourceRef
  }

  private project(session: Identity, rows: readonly ConversationEntryRecord[]): ConversationContent[] {
    const contents: ConversationContent[] = []
    for (const row of rows) {
      const entry = row.entry as unknown as SessionEntry
      const base = { sourceRef: row.sourceRef, runId: row.runId }
      if (entry.type === 'message') {
        const message = entry.message
        if (message.role === 'assistant') {
          if (message.stopReason === 'error' || message.stopReason === 'aborted') continue
          contents.push({
            ...base,
            role: 'assistant',
            content: message.content.filter((part) => part.type === 'text').map((part) => part.text).join(''),
            toolCalls: message.content.filter((part) => part.type === 'toolCall').map((part) => ({
              toolCallId: part.id,
              name: part.name,
              arguments: JSON.stringify(part.arguments),
            })),
          })
        } else if (message.role === 'user' || message.role === 'toolResult') {
          contents.push({
            ...base,
            role: message.role === 'user' ? 'user' : 'tool',
            content: typeof message.content === 'string'
              ? message.content
              : message.content.filter((part) => part.type === 'text')
                .map((part) => part.text).join(message.role === 'toolResult' ? '\n' : ''),
            ...(message.role === 'toolResult' ? { toolCallId: message.toolCallId } : {}),
          })
        }
        continue
      }
      if (entry.type !== 'custom') continue
      if (!['keiko.tool-call.v1', 'keiko.tool-result.v1', 'keiko.host-message'].includes(entry.customType)) continue
      const data = entry.data as Record<string, unknown> | null
      if (!data || typeof data.runId !== 'string' || data.runId !== row.runId) throw consistencyError('Host Entry owner is invalid')
      if (entry.customType === 'keiko.tool-call.v1') {
        contents.push({
          ...base,
          role: 'assistant',
          content: '',
          toolCalls: [data.call as ToolCall],
          toolCallOnly: true,
        })
      } else if (entry.customType === 'keiko.tool-result.v1') {
        const result = data.result as ToolResult
        contents.push({ ...base, role: 'tool', content: result.output, toolCallId: result.toolCallId, toolResult: result })
      } else if (typeof data.reference === 'string') {
        const target = this.readReferences(session, [data.reference])[0]
        if (!target || target.runId !== row.runId) throw consistencyError('Host message reference is invalid')
        contents.push({ ...target, ...base })
      } else {
        if (typeof data.content !== 'string') throw consistencyError('Host message content is missing')
        let references: readonly ContentReference[]
        let commandSpans: readonly CommandSpan[]
        try {
          commandSpans = parseCommandSpans(data.content, data.commandSpans)
          references = parseContentReferences(data.references, data.content, commandSpans)
        } catch {
          throw consistencyError('Invalid stored command spans or content references')
        }
        if ((commandSpans.length || references.length) && data.role !== 'user') throw consistencyError('Non-user inline content')
        contents.push({
          ...base,
          role: data.role as Message['role'],
          content: data.content,
          ...(data.attachments !== undefined ? { attachments: parseChatAttachments(data.attachments, 'sandbox') } : {}),
          ...(references.length ? { references } : {}),
          ...(commandSpans.length ? { commandSpans } : {}),
          ...(data.toolCalls ? { toolCalls: data.toolCalls as readonly ToolCall[] } : {}),
          ...(typeof data.toolCallId === 'string' ? { toolCallId: data.toolCallId } : {}),
        })
      }
    }
    return contents
  }
}

function estimateWindowBytes(
  prefixEntries: readonly ConversationContextPrefixEntry[],
  records: readonly CachedWindowRecord[],
): number {
  let bytes = 256
  if (prefixEntries.length > 0) {
    bytes += Buffer.byteLength(JSON.stringify(prefixEntries), 'utf8')
  }
  return bytes + estimateRecordsBytes(records)
}

function estimateRecordsBytes(records: readonly CachedWindowRecord[]): number {
  let bytes = 0
  for (const record of records) {
    bytes += 128 + Buffer.byteLength(JSON.stringify(record.entry), 'utf8')
  }
  return bytes
}

function consistencyError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
