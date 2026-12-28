import path from 'node:path'
import { getCurrentSystemMessage, uuidv7, type Usage } from '@earendil-works/pi-ai'
import {
  buildContextEntries,
  buildSessionProjection,
  type ContextEditEntry,
  type NewSessionOptions,
  type SessionContext,
  type SessionEntry,
  type SessionHeader,
  type SessionManager,
  type SessionProjection,
  type SessionTreeNode,
} from '@earendil-works/pi-coding-agent'
import {
  isSyntheticContextPrefixEntryId,
  type ConversationContextAnchor,
  type ConversationContextPrefixEntry,
} from '@keiko/protocol'
import { foldSessionContextPrefixEntries, materializeContextPrefixEntries } from './context-prefix.js'

/** 窗口化 SessionManager 初始化参数；仅驻留当前活跃分支的有界窗口与折叠前置状态。 */
export interface WindowedSessionManagerOptions {
  header: SessionHeader
  /** 截断边界之前按原始拓扑序折叠的最小前置状态；未截断时传空数组。 */
  prefixEntries: readonly ConversationContextPrefixEntry[]
  /** 当前活跃分支从窗口边界到叶子的有序真实 Entry，保留原 id 与 parentId。 */
  windowEntries: readonly SessionEntry[]
  /** 当前活跃分支的叶子 Entry ID；空会话或根节点为 null。 */
  leafId: string | null
  /** 窗口起点真实 Entry ID（用于仅在路径触及锚点起点时拼接前缀）。 */
  anchorBoundaryEntryId?: string | null
  /** 是否允许独立调用 branch()/resetLeaf()；未开放分支切换前默认禁止。 */
  allowBranchNavigation?: boolean
  /** 写入前执行期有效性校验（例如阻止已退出的旧执行器继续写入）。 */
  assertWritable?: () => void
  /** 每次新增真实 Entry 后的同步捕获回调；若是安全压缩点则同时附带对应上下文锚点。 */
  onAppend?: (entry: SessionEntry, anchor?: ConversationContextAnchor) => void
}

/**
 * 面向 SQLite 有界窗口装载的 Pi SessionManager 适配器。
 * - 内存仅维护 O(K) 当前活跃分支窗口与常数级只读折叠前缀，不再加载全历史占位；
 * - 新追加 Entry 使用 uuidv7()，从根本上消除 8 位短 ID 与未加载历史的碰撞风险；
 * - 合成前缀不进入真实 byId、禁止被 context_edit/label/branch 引用，且真实窗口首条 parentId 零篡改。
 */
export class WindowedSessionManager {
  readonly sessionId: string
  private readonly cwd: string
  private readonly header: SessionHeader
  private readonly prefixEntries: readonly SessionEntry[]
  private readonly anchorBoundaryEntryId: string | null
  private readonly windowEntries: SessionEntry[]
  private readonly byId = new Map<string, SessionEntry>()
  private readonly labelsById = new Map<string, string>()
  private readonly labelTimestampsById = new Map<string, string>()
  private readonly allowBranchNavigation: boolean
  private readonly assertWritable?: () => void
  private readonly onAppend?: (entry: SessionEntry, anchor?: ConversationContextAnchor) => void
  private leafId: string | null
  private revision = 0
  private cachedBranch?: { revision: number; leafId: string | null; entries: readonly SessionEntry[] }
  private cachedProjection?: { revision: number; leafId: string | null; projection: SessionProjection }

  constructor(options: WindowedSessionManagerOptions) {
    this.sessionId = options.header.id
    this.cwd = path.resolve(options.header.cwd)
    this.header = { ...options.header, cwd: this.cwd }
    this.prefixEntries = materializeContextPrefixEntries(options.prefixEntries)
    this.windowEntries = [...options.windowEntries]
    this.anchorBoundaryEntryId = options.anchorBoundaryEntryId ?? this.windowEntries[0]?.id ?? null
    this.allowBranchNavigation = options.allowBranchNavigation === true
    this.assertWritable = options.assertWritable
    this.onAppend = options.onAppend
    this.leafId = null

    for (const entry of this.windowEntries) {
      this.byId.set(entry.id, entry)
      this.leafId = entry.id
      if (entry.type === 'label') {
        if (entry.label) {
          this.labelsById.set(entry.targetId, entry.label)
          this.labelTimestampsById.set(entry.targetId, entry.timestamp)
        } else {
          this.labelsById.delete(entry.targetId)
          this.labelTimestampsById.delete(entry.targetId)
        }
      }
    }
    if (options.leafId === null) {
      this.leafId = null
    } else if (options.leafId && this.byId.has(options.leafId)) {
      this.leafId = options.leafId
    }
  }

  /** 将当前适配器按窄边界暴露给 Pi SDK 的 createAgentSession。 */
  asSessionManager(): SessionManager {
    return this as unknown as SessionManager
  }

  /** 无文件持久化；与 SessionManager.inMemory() 语义一致。 */
  _persist(_entry: SessionEntry): void {}

  isPersisted(): boolean { return false }
  getCwd(): string { return this.cwd }
  getSessionDir(): string { return '' }
  getCustomSessionDir(): string | undefined { return undefined }
  usesDefaultSessionDir(): boolean { return true }
  getSessionId(): string { return this.header.id }
  getSessionFile(): string | undefined { return undefined }
  getHeader(): SessionHeader | null { return this.header }
  getLeafId(): string | null { return this.leafId }
  getLeafEntry(): SessionEntry | undefined { return this.leafId ? this.byId.get(this.leafId) : undefined }
  getEntry(id: string): SessionEntry | undefined { return this.byId.get(id) }
  getEntryCount(): number { return this.byId.size }
  getEntries(): SessionEntry[] { return this.windowEntries.slice() }
  getLabel(id: string): string | undefined { return this.labelsById.get(id) }

  getChildren(parentId: string): SessionEntry[] {
    const children: SessionEntry[] = []
    for (const entry of this.byId.values()) {
      if (entry.parentId === parentId) children.push(entry)
    }
    return children
  }

  getSessionName(): string | undefined {
    for (let index = this.windowEntries.length - 1; index >= 0; index -= 1) {
      const entry = this.windowEntries[index]!
      if (entry.type === 'session_info') return entry.name?.trim() || undefined
    }
    for (let index = this.prefixEntries.length - 1; index >= 0; index -= 1) {
      const entry = this.prefixEntries[index]!
      if (entry.type === 'session_info') return entry.name?.trim() || undefined
    }
    return undefined
  }

  getBranch(fromId?: string): SessionEntry[] {
    if (fromId === undefined && this.cachedBranch &&
        this.cachedBranch.revision === this.revision && this.cachedBranch.leafId === this.leafId) {
      return this.cachedBranch.entries.slice()
    }
    const windowPath = this.collectWindowPath(fromId)
    let branch: SessionEntry[]
    if (
      this.prefixEntries.length > 0 &&
      windowPath.length > 0 &&
      windowPath[0]!.id === this.anchorBoundaryEntryId
    ) {
      // 仅在返回给调用方的路径视图中把窗口首条逻辑连接到前缀链尾，绝不改写窗口内原始对象。
      const linkedHead: SessionEntry = {
        ...windowPath[0]!,
        parentId: this.prefixEntries.at(-1)!.id,
      }
      branch = [...this.prefixEntries, linkedHead, ...windowPath.slice(1)]
    } else {
      branch = windowPath
    }
    if (fromId === undefined) {
      this.cachedBranch = { revision: this.revision, leafId: this.leafId, entries: branch }
    }
    return branch.slice()
  }

  buildContextEntries(): SessionEntry[] {
    const branch = this.getBranch()
    if (branch.length === 0) return []
    const byId = buildLookupMap(branch)
    return buildContextEntries(branch, this.leafId, byId)
      .map((entry) => this.byId.get(entry.id) ?? entry)
  }

  buildSessionProjection(): SessionProjection {
    if (this.cachedProjection &&
        this.cachedProjection.revision === this.revision && this.cachedProjection.leafId === this.leafId) {
      return cloneProjectionShell(this.cachedProjection.projection)
    }
    const branch = this.getBranch()
    const byId = buildLookupMap(branch)
    const raw = buildSessionProjection(branch, this.leafId, byId)
    const projection: SessionProjection = {
      entries: raw.entries.map((item) => ({
        sourceEntry: this.byId.get(item.sourceEntry.id) ?? item.sourceEntry,
        messages: item.messages,
      })),
      messages: raw.messages,
      thinkingLevel: raw.thinkingLevel,
      model: raw.model,
    }
    this.cachedProjection = { revision: this.revision, leafId: this.leafId, projection }
    return cloneProjectionShell(projection)
  }

  buildSessionContext(): SessionContext {
    const { messages, thinkingLevel, model } = this.buildSessionProjection()
    return { messages, thinkingLevel, model }
  }

  getTree(): SessionTreeNode[] {
    const nodeMap = new Map<string, SessionTreeNode>()
    const roots: SessionTreeNode[] = []
    for (const entry of this.windowEntries) {
      const label = this.labelsById.get(entry.id)
      const labelTimestamp = this.labelTimestampsById.get(entry.id)
      nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp })
    }
    for (const entry of this.windowEntries) {
      const node = nodeMap.get(entry.id)!
      if (entry.parentId === null || entry.parentId === entry.id) {
        roots.push(node)
      } else {
        const parent = nodeMap.get(entry.parentId)
        if (parent) parent.children.push(node)
        else roots.push(node)
      }
    }
    const stack = [...roots]
    while (stack.length > 0) {
      const node = stack.pop()!
      node.children.sort((left, right) =>
        new Date(left.entry.timestamp).getTime() - new Date(right.entry.timestamp).getTime())
      stack.push(...node.children)
    }
    return roots
  }

  appendMessage(message: Parameters<SessionManager['appendMessage']>[0]): string {
    const entry: SessionEntry = {
      type: 'message',
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      message,
    }
    this.appendInternal(entry)
    return entry.id
  }

  appendThinkingLevelChange(thinkingLevel: string): string {
    const entry: SessionEntry = {
      type: 'thinking_level_change',
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      thinkingLevel,
    }
    this.appendInternal(entry)
    return entry.id
  }

  appendModelChange(provider: string, modelId: string): string {
    const entry: SessionEntry = {
      type: 'model_change',
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      provider,
      modelId,
    }
    this.appendInternal(entry)
    return entry.id
  }

  appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string): ReturnType<SessionManager['appendUsage']> {
    const entry: ReturnType<SessionManager['appendUsage']> = {
      type: 'usage',
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      kind,
      provider,
      model,
      usage,
      ...(note ? { note } : {}),
    }
    this.appendInternal(entry)
    return entry
  }

  appendCompaction<T = unknown>(
    summary: string,
    firstKeptEntryId: string | null,
    tokensBefore: number,
    details?: T,
    fromHook?: boolean,
    usage?: Usage,
  ): string {
    if (firstKeptEntryId !== null && isSyntheticContextPrefixEntryId(firstKeptEntryId)) {
      throw consistencyError('Compaction firstKeptEntryId cannot reference a synthetic prefix entry')
    }
    const timestamp = new Date().toISOString()
    const preCompactionBranch = this.getBranch()
    const systemMessage = getCurrentSystemMessage(this.buildSessionProjection().messages)
    const id = this.nextId()
    const resolvedFirstKeptId = firstKeptEntryId ?? id
    const entry: SessionEntry = {
      type: 'compaction',
      id,
      parentId: this.leafId,
      timestamp,
      summary,
      firstKeptEntryId: resolvedFirstKeptId,
      tokensBefore,
      details,
      usage,
      fromHook,
      ...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
    }
    const anchor = this.buildAnchorForCompaction(entry, preCompactionBranch)
    this.appendInternal(entry, anchor)
    return entry.id
  }

  appendCustomEntry(customType: string, data?: unknown): string {
    const entry: SessionEntry = {
      type: 'custom',
      customType,
      data,
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
    }
    this.appendInternal(entry)
    return entry.id
  }

  appendSessionInfo(name: string): string {
    const sanitizedName = name.replace(/[\r\n]+/g, ' ').trim()
    const entry: SessionEntry = {
      type: 'session_info',
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      name: sanitizedName,
    }
    this.appendInternal(entry)
    return entry.id
  }

  appendCustomMessageEntry<T = unknown>(
    customType: string,
    content: Parameters<SessionManager['appendCustomMessageEntry']>[1],
    display: boolean,
    details?: T,
  ): string {
    const entry: SessionEntry = {
      type: 'custom_message',
      customType,
      content,
      display,
      details,
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
    }
    this.appendInternal(entry)
    return entry.id
  }

  appendContextEdit(targetId: string, replacement: ContextEditEntry['replacement']): string {
    if (isSyntheticContextPrefixEntryId(targetId)) {
      throw consistencyError(`Synthetic prefix entry cannot be edited: ${targetId}`)
    }
    if (
      replacement !== null &&
      (typeof replacement !== 'object' ||
        !('content' in replacement) ||
        (typeof replacement.content !== 'string' && !Array.isArray(replacement.content)))
    ) {
      throw new Error('Context edit replacement must be null or contain string/array content')
    }
    const target = this.byId.get(targetId)
    if (!target) throw new Error(`Entry ${targetId} not found`)
    if (!this.collectWindowPath().some((entry) => entry.id === targetId)) {
      throw new Error(`Entry ${targetId} is not on the active branch`)
    }
    const editable = target.type === 'custom_message' ||
      (target.type === 'message' &&
        (target.message.role === 'user' ||
          target.message.role === 'assistant' ||
          target.message.role === 'toolResult'))
    if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`)
    const targetRole = target.type === 'message' ? target.message.role : 'custom'
    const normalizedReplacement = replacement !== null &&
      (targetRole === 'assistant' || targetRole === 'toolResult') &&
      typeof replacement.content === 'string'
      ? { content: [{ type: 'text' as const, text: replacement.content }] }
      : replacement
    const entry: SessionEntry = {
      type: 'context_edit',
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      targetId,
      replacement: normalizedReplacement,
    }
    this.appendInternal(entry)
    return entry.id
  }

  appendLabelChange(targetId: string, label: string | undefined): string {
    if (isSyntheticContextPrefixEntryId(targetId)) {
      throw consistencyError(`Synthetic prefix entry cannot be labeled: ${targetId}`)
    }
    if (!this.byId.has(targetId)) {
      throw new Error(`Entry ${targetId} not found`)
    }
    const entry: SessionEntry = {
      type: 'label',
      id: this.nextId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      targetId,
      label,
    }
    this.appendInternal(entry)
    if (label) {
      this.labelsById.set(targetId, label)
      this.labelTimestampsById.set(targetId, entry.timestamp)
    } else {
      this.labelsById.delete(targetId)
      this.labelTimestampsById.delete(targetId)
    }
    return entry.id
  }

  branch(branchFromId: string): void {
    if (!this.allowBranchNavigation) {
      throw consistencyError('Pi lifecycle operation is not supported: branch')
    }
    if (isSyntheticContextPrefixEntryId(branchFromId) || !this.byId.has(branchFromId)) {
      throw new Error(`Entry ${branchFromId} not found`)
    }
    this.leafId = branchFromId
    this.revision += 1
  }

  resetLeaf(): void {
    if (!this.allowBranchNavigation) {
      throw consistencyError('Pi lifecycle operation is not supported: resetLeaf')
    }
    this.leafId = null
    this.revision += 1
  }

  branchWithSummary(
    branchFromId: string | null,
    summary: string,
    details?: unknown,
    fromHook?: boolean,
    usage?: Usage,
  ): string {
    if (branchFromId !== null && (isSyntheticContextPrefixEntryId(branchFromId) || !this.byId.has(branchFromId))) {
      throw new Error(`Entry ${branchFromId} not found`)
    }
    const fromId = this.leafId ?? 'root'
    const entry: SessionEntry = {
      type: 'branch_summary',
      id: this.nextId(),
      parentId: branchFromId,
      timestamp: new Date().toISOString(),
      fromId,
      summary,
      details,
      usage,
      fromHook,
    }
    const previousLeafId = this.leafId
    this.leafId = branchFromId
    try {
      this.appendInternal(entry)
    } catch (error) {
      this.leafId = previousLeafId
      this.revision += 1
      throw error
    }
    return entry.id
  }

  newSession(_options?: NewSessionOptions): string | undefined {
    throw consistencyError('Pi lifecycle operation is not supported: newSession')
  }

  setSessionFile(_sessionFile: string): void {
    throw consistencyError('Pi lifecycle operation is not supported: setSessionFile')
  }

  createBranchedSession(_leafId: string): string | undefined {
    throw consistencyError('Pi lifecycle operation is not supported: createBranchedSession')
  }

  private collectWindowPath(fromId?: string): SessionEntry[] {
    const startId = fromId === undefined ? this.leafId : fromId
    if (!startId) return []
    const pathEntries: SessionEntry[] = []
    let current = this.byId.get(startId)
    while (current) {
      pathEntries.push(current)
      current = current.parentId ? this.byId.get(current.parentId) : undefined
    }
    pathEntries.reverse()
    return pathEntries
  }

  private appendInternal(entry: SessionEntry, anchor?: ConversationContextAnchor): void {
    this.assertWritable?.()
    const previousLeafId = this.leafId
    this.windowEntries.push(entry)
    this.byId.set(entry.id, entry)
    this.leafId = entry.id
    this.revision += 1
    try {
      this.onAppend?.(entry, anchor)
    } catch (error) {
      this.windowEntries.pop()
      this.byId.delete(entry.id)
      this.leafId = previousLeafId
      this.revision += 1
      throw error
    }
  }

  /** 为带有完整 systemMessage 的压缩检查点构造绑定到 firstKeptEntryId 的折叠前置锚点。 */
  private buildAnchorForCompaction(
    entry: Extract<SessionEntry, { type: 'compaction' }>,
    preCompactionBranch: readonly SessionEntry[],
  ): ConversationContextAnchor | undefined {
    if (!entry.systemMessage || entry.systemMessage.role !== 'system') return undefined
    let entriesBeforeFirstKept: readonly SessionEntry[]
    if (entry.firstKeptEntryId === entry.id) {
      entriesBeforeFirstKept = preCompactionBranch
    } else {
      const cutIndex = preCompactionBranch.findIndex((candidate) => candidate.id === entry.firstKeptEntryId)
      if (cutIndex < 0) return undefined
      entriesBeforeFirstKept = preCompactionBranch.slice(0, cutIndex)
    }
    return {
      version: 1,
      compactionEntryId: entry.id,
      firstKeptEntryId: entry.firstKeptEntryId,
      prefixEntries: foldSessionContextPrefixEntries(entriesBeforeFirstKept),
    }
  }

  private nextId(): string {
    let candidate = uuidv7()
    while (this.byId.has(candidate) || isSyntheticContextPrefixEntryId(candidate)) {
      candidate = uuidv7()
    }
    return candidate
  }
}

function buildLookupMap(entries: readonly SessionEntry[]): Map<string, SessionEntry> {
  const byId = new Map<string, SessionEntry>()
  for (const entry of entries) byId.set(entry.id, entry)
  return byId
}

function cloneProjectionShell(projection: SessionProjection): SessionProjection {
  return {
    entries: projection.entries.slice(),
    messages: projection.messages.slice(),
    thinkingLevel: projection.thinkingLevel,
    model: projection.model ? { ...projection.model } : null,
  }
}

function consistencyError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
