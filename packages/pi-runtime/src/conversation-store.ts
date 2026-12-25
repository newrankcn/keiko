import { parseContentReferences, parseCommandSpans, type CommandSpan, type ContentReference } from '@keiko/protocol'
import { uuidv7 } from '@earendil-works/pi-ai'
import { CURRENT_SESSION_VERSION, SessionManager, type FileEntry, type SessionEntry } from '@earendil-works/pi-coding-agent'
import { assertNoInlineConversationImages, conversationImageAttachments, externalizeConversationImages, hasConversationAttachmentManifest, hasConversationImages, hydrateConversationImages } from './conversation-attachments.js'
import type { ConversationContent, ConversationContentPort, ConversationEntry, ConversationEntryRecord,
  ConversationEntryStoragePort, Message, Session, SessionAttachmentPort, ToolCall, ToolResult } from '@keiko/protocol'

type Identity = Pick<Session, 'id' | 'agentId'>
interface OpenConversation {
  identity: Identity
  manager: SessionManager
  runId: string
  pending: Map<string, ConversationEntry>
  prepared: Map<string, ConversationEntry>
  preparing: Map<string, Promise<ConversationEntry>>
}

/** 使用 Pi 的公开生成器；身份在创建事务前分配，恢复时必须沿用数据库 ID。 */
export function createSessionId(): string { return uuidv7() }

/** Pi 持有执行快照及待提交变更；完整物理 Entry 与业务事实通过同一个宿主事务提交。 */
export class PiConversationStore implements ConversationContentPort {
  private readonly opened = new Map<string, OpenConversation>()
  private readonly opening = new Set<string>()
  private readonly transactions = new Map<string, Map<OpenConversation, Map<string, ConversationEntry>>>()

  constructor(private readonly storage: ConversationEntryStoragePort, private readonly files?: () => SessionAttachmentPort) {}

  /** 图片 I/O 在业务事务前完成；并发提交共享同一 Entry 的准备结果，失败不会退回内联存储。 */
  async prepare(agentId: string, sessionId: string): Promise<void> {
    for (const live of this.opened.values()) {
      if (live.identity.agentId !== agentId || live.identity.id !== sessionId) continue
      while (true) {
        const entry = [...live.pending.values()].find((candidate) => !live.prepared.has(candidate.id))
        if (!entry) break
        let preparing = live.preparing.get(entry.id)
        if (!preparing) {
          preparing = externalizeConversationImages(live.identity, entry, this.files?.())
          live.preparing.set(entry.id, preparing)
        }
        try {
          const prepared = await preparing
          if (live.pending.get(entry.id) === entry) live.prepared.set(entry.id, prepared)
          live.preparing.delete(entry.id)
        } catch (error) {
          // 尚未提交的执行快照不能阻止随后写入失败/取消事实；原生内存由执行器退出时丢弃。
          if (live.pending.get(entry.id) === entry) {
            live.pending.clear()
            live.prepared.clear()
            live.preparing.clear()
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
      const files = this.files?.()
      if (!files) throw consistencyError('Session attachment storage is unavailable')
      content.push({ type: 'image', ...await files.load(session, attachment) })
    }
    return { content, details: result }
  }

  /** 最外层事务成功后才确认捕获记录；回滚时待提交记录仍保留，交由执行器故障收口。 */
  transaction<T>(agentId: string, mutation: () => T, notice?: import('@keiko/protocol').TransactionCommitNotice): T {
    if (this.transactions.has(agentId)) return this.storage.transaction(agentId, mutation, notice)
    const written = new Map<OpenConversation, Map<string, ConversationEntry>>()
    this.transactions.set(agentId, written)
    try {
      const result = this.storage.transaction(agentId, mutation, notice)
      for (const [live, entries] of written) for (const [id, entry] of entries) {
        if (live.pending.get(id) === entry) {
          live.pending.delete(id)
          live.prepared.delete(id)
        }
      }
      return result
    } finally { this.transactions.delete(agentId) }
  }

  /** 由安全压缩检查点装配执行快照；旧正文留库，身份占位保留父链与原生 ID 去重。 */
  async open(session: Identity, cwd: string, runId: string): Promise<SessionManager> {
    if (this.opened.has(session.id) || this.opening.has(session.id)) throw Object.assign(new Error('会话执行器尚未退出'), { code: 'WORKSPACE_BUSY' })
    if (CURRENT_SESSION_VERSION !== 3) throw consistencyError('Unsupported Pi Entry format')
    this.opening.add(session.id)
    try {
      const persisted = this.storage.session(session)
      const entries: FileEntry[] = [{ type: 'session', version: CURRENT_SESSION_VERSION,
        id: session.id, timestamp: persisted.createdAt, cwd }]
      const images = new Map<string, Promise<{ data: string; mimeType: string }>>()
      const pendingHydrations: Array<{ index: number; promise: Promise<ConversationEntry> }> = []
      for (const row of this.storage.readContext(session, runId)) {
        if (hasConversationAttachmentManifest(row.entry)) {
          const index = entries.length
          entries.push(row.entry as unknown as SessionEntry)
          pendingHydrations.push({
            index,
            promise: hydrateConversationImages(session, row.entry, this.files?.(), images),
          })
        } else {
          assertNoInlineConversationImages(row.entry)
          entries.push(row.entry as unknown as SessionEntry)
        }
      }
      if (pendingHydrations.length > 0) {
        const hydrated = await Promise.all(pendingHydrations.map(({ promise }) => promise))
        for (let offset = 0; offset < pendingHydrations.length; offset += 1) {
          entries[pendingHydrations[offset]!.index] = hydrated[offset] as unknown as SessionEntry
        }
      }
      const manager = SessionManager.inMemory(cwd, { id: session.id }, entries)
      const live: OpenConversation = { identity: session, manager, runId, pending: new Map(), prepared: new Map(), preparing: new Map() }
      this.opened.set(session.id, live)
      const methods = manager as unknown as Record<string, (...args: unknown[]) => unknown>
      let capturedCount = manager.getEntryCount()
      let summaryDepth = 0
      for (const name of ['appendMessage', 'appendThinkingLevelChange', 'appendModelChange', 'appendUsage',
        'appendCompaction', 'appendCustomEntry', 'appendSessionInfo', 'appendCustomMessageEntry',
        'appendContextEdit', 'appendLabelChange', 'branchWithSummary']) {
        const original = methods[name]
        if (!original) throw consistencyError(`Pi append API is missing: ${name}`)
        methods[name] = (...args) => {
          if (this.opened.get(session.id) !== live) throw consistencyError('Stale Pi execution')
          if (name === 'branchWithSummary') summaryDepth++
          let result: unknown
          try { result = original.apply(manager, args) } finally { if (name === 'branchWithSummary') summaryDepth-- }
          const id = typeof result === 'string' ? result : (result as { id?: string } | null)?.id
          const entry = id ? manager.getEntry(id) : undefined
          if (!entry) throw consistencyError(`Pi append returned no Entry: ${name}`)
          if (!live.pending.has(entry.id)) {
            live.pending.set(entry.id, structuredClone(entry) as unknown as ConversationEntry)
            capturedCount++
          }
          if (manager.getEntryCount() !== capturedCount) throw consistencyError('Pi appended an uncaptured Entry')
          return result
        }
      }
      for (const name of ['branch', 'resetLeaf', 'newSession', 'setSessionFile', 'createBranchedSession']) {
        const original = methods[name]
        methods[name] = (...args) => {
          if (summaryDepth && (name === 'branch' || name === 'resetLeaf') && original) return original.apply(manager, args)
          throw consistencyError(`Pi lifecycle operation is not supported: ${name}`)
        }
      }
      return manager
    } finally { this.opening.delete(session.id) }
  }

  /** 等待执行器及已受理写入退出后释放；存储失败时仅丢弃未确认内存变更。 */
  detach(sessionId: string): void { this.opened.delete(sessionId) }

  flush(session: Identity, includeModelResponse = false, inputRef?: string): void {
    const live = this.opened.get(session.id)
    if (!live?.pending.size) return
    const transaction = this.transactions.get(session.agentId)
    if (!transaction) throw consistencyError('Pi Entry flush requires a host transaction')
    const entries: ConversationEntry[] = []
    for (const entry of live.pending.values()) {
      // 观察/计量事件不能抢先提交尚无正式提交或丢弃决策的助手响应及其后继。
      if (!includeModelResponse && entry.type === 'message' && (entry.message as { role?: string })?.role === 'assistant') break
      // 引导的上下文 Entry 必须和自己的正式提交同事务，不能被计量或前一条助手消息抢先刷入。
      if (entry.type === 'custom_message' && entry.customType === 'keiko.user-input' &&
          (!inputRef || (entry.details as { inputRef?: string } | undefined)?.inputRef !== inputRef)) break
      entries.push(entry)
    }
    this.storage.append(session, live.runId, entries.map((entry) => {
      const prepared = live.prepared.get(entry.id)
      if (prepared) return prepared
      // 宿主事务中新建的纯文本记录可同步追加；图片一律要求先经过 prepare。
      if (hasConversationImages(entry)) throw consistencyError('Image Entry was not prepared before its transaction')
      return entry
    }))
    const written = transaction.get(live) ?? new Map<string, ConversationEntry>()
    for (const entry of entries) written.set(entry.id, entry)
    transaction.set(live, written)
  }

  read(session: Identity): readonly ConversationContent[] {
    return this.project(session, this.storage.read(session, { contentOnly: true }))
  }

  readReferences(session: Identity, sourceRefs: readonly string[]): readonly ConversationContent[] {
    return sourceRefs.length ? this.project(session, this.storage.read(session, { sourceRefs })) : []
  }

  replaceInput(session: Identity, runId: string, sourceRef: string, input: string, references?: readonly ContentReference[], attachments?: readonly import('@keiko/protocol').ImageAttachment[], commandSpans?: readonly CommandSpan[]): void {
    if (this.opened.has(session.id) || this.opening.has(session.id)) throw Object.assign(new Error('会话执行器尚未退出'), { code: 'WORKSPACE_BUSY' })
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

  private runContents(session: Identity, runId: string): readonly ConversationContent[] {
    return this.project(session, this.storage.read(session, { runId, contentOnly: true }))
  }

  private appendHost(session: Identity, runId: string, customType: string, data: unknown, inputRef?: string): string {
    const live = this.opened.get(session.id)
    let id: string
    if (live) { id = live.manager.appendCustomEntry(customType, data); this.flush(session, false, inputRef) }
    else {
      id = uuidv7()
      const last = this.storage.read(session, { latest: true })[0]
      this.storage.append(session, runId, [{ id, parentId: last?.entry.id ?? null,
        type: 'custom', timestamp: new Date().toISOString(), customType, data }])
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
          contents.push({ ...base, role: 'assistant',
            content: message.content.filter((part) => part.type === 'text').map((part) => part.text).join(''),
            toolCalls: message.content.filter((part) => part.type === 'toolCall').map((part) => ({
              toolCallId: part.id, name: part.name, arguments: JSON.stringify(part.arguments),
            })) })
        } else if (message.role === 'user' || message.role === 'toolResult') contents.push({ ...base,
          role: message.role === 'user' ? 'user' : 'tool',
          content: typeof message.content === 'string' ? message.content : message.content.filter((part) => part.type === 'text')
            .map((part) => part.text).join(message.role === 'toolResult' ? '\n' : ''),
          ...(message.role === 'toolResult' ? { toolCallId: message.toolCallId } : {}),
        })
        continue
      }
      if (entry.type !== 'custom') continue
      if (!['keiko.tool-call.v1', 'keiko.tool-result.v1', 'keiko.host-message'].includes(entry.customType)) continue
      const data = entry.data as Record<string, unknown> | null
      if (!data || typeof data.runId !== 'string' || data.runId !== row.runId) throw consistencyError('Host Entry owner is invalid')
      if (entry.customType === 'keiko.tool-call.v1') contents.push({ ...base, role: 'assistant',
        content: '', toolCalls: [data.call as ToolCall], toolCallOnly: true })
      else if (entry.customType === 'keiko.tool-result.v1') {
        const result = data.result as ToolResult
        contents.push({ ...base, role: 'tool', content: result.output, toolCallId: result.toolCallId, toolResult: result })
      } else if (typeof data.reference === 'string') {
        const target = this.readReferences(session, [data.reference])[0]
        if (!target || target.runId !== row.runId) throw consistencyError('Host message reference is invalid')
        contents.push({ ...target, ...base })
      } else {
        if (typeof data.content !== 'string') throw consistencyError('Host message content is missing')
        const references = parseContentReferences(data.references)
        let commandSpans: readonly CommandSpan[]
        try {
          commandSpans = parseCommandSpans(data.content, data.commandSpans)
          if (commandSpans.length && data.role !== 'user') throw consistencyError('Non-user command spans')
        } catch { throw consistencyError('Invalid stored command spans') }
        contents.push({ ...base, role: data.role as Message['role'], content: data.content,
          ...(Array.isArray(data.attachments) ? { attachments: data.attachments as import('@keiko/protocol').ImageAttachment[] } : {}),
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

function consistencyError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
