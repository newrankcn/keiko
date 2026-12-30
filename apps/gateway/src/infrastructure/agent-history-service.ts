import crypto from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { assertRunExecutionSnapshot, getSessionWorkingDirectory, HISTORY_LIMITS, MEMORY_LIMITS, normalizeAgentId } from '@keiko/protocol'
import type {
  AgentCatalog, AgentMemoryPort, HistoryAccess, HistoryFragment, HistoryGetInput, HistoryMatch, HistoryMessage,
  HistoryPosition, HistorySearchInput, HistorySearchResult, HistoryStoragePort,
  MemoryExplainInput, MemoryExplanation, MemoryOperationGuard, MemoryRecallPort,
  RecallGetInput, RecallSearchInput, RecallSearchResult, Session,
} from '@keiko/protocol'
import { documentError, hashDocument } from './agent-document-files.js'
import { parseMemoryEvidence } from './memory-evidence.js'

interface SourceReference { version: 1; agentId: string; sessionId: string; runId: string; messageId: string; recordId: string; revision: string }

/** 有权历史的关键词召回；每次读取重新查原记录，引用/游标不授予访问权。 */
export class AgentHistoryService implements MemoryRecallPort {
  private readonly cursorKey = crypto.randomBytes(32)
  constructor(private readonly memory: AgentMemoryPort, private readonly storage: HistoryStoragePort, private readonly agents: AgentCatalog) {}

  async search(access: HistoryAccess, input: RecallSearchInput, guard: MemoryOperationGuard): Promise<RecallSearchResult> {
    const sources = input.sources ?? (input.scope || access.historyAllowed === false ? ['files'] : ['files', 'history'])
    if (!Array.isArray(sources) || !sources.length || sources.length > 2 || new Set(sources).size !== sources.length || sources.some((source) => !['files', 'history'].includes(source)) ||
      (input.scope && sources.includes('history'))) throw invalid('sources 与 scope 参数冲突')
    const files = sources.includes('files') ? await this.memory.search(access.agentId, input, guard) :
      { matches: [], scanned: { files: 0, bytes: 0, scope: '', lastPath: null }, incomplete: false, truncated: false }
    const history = sources.includes('history') ? await this.searchHistory(access, input, guard) : undefined
    const left = files.matches.map((match) => ({ ...match, source: 'file' as const }))
    const right = history?.matches ?? []
    const combined = history && sources.includes('files') ? [...left.slice(0, 5), ...right.slice(0, 5), ...left.slice(5), ...right.slice(5)] : [...left, ...right]
    const result: RecallSearchResult = { matches: [], scanned: files.scanned, history: history?.scanned,
      incomplete: files.incomplete || Boolean(history?.incomplete), truncated: files.truncated || Boolean(history?.truncated), nextCursor: history?.nextCursor ?? null }
    for (const match of combined) {
      result.matches.push(match)
      if (result.matches.length > 10 || Buffer.byteLength(JSON.stringify(result), 'utf8') > Math.min(8192, guard.maxOutputBytes)) {
        result.matches.pop(); result.truncated = true; break
      }
    }
    for (let index = result.matches.length - 1; index >= 0; index--) {
      const match = result.matches[index]
      if (match.source !== 'file') continue
      try { await this.memory.get(access.agentId, { path: match.path, expectedRevision: match.revision, startLine: match.line, lines: 1 }, guard) } catch (error) {
        if (!['MEMORY_VERSION_CONFLICT', 'MEMORY_NOT_FOUND'].includes((error as { code?: string }).code ?? '')) throw error
        result.matches.splice(index, 1); result.incomplete = true
      }
    }
    await guard.validate()
    return result
  }

  async get(access: HistoryAccess, input: RecallGetInput, guard: MemoryOperationGuard) {
    if ('sourceRef' in input) {
      if ('path' in input) throw invalid('path 与 sourceRef 互斥')
      return this.getHistory(access, input, guard)
    }
    return this.memory.get(access.agentId, input, guard)
  }

  async searchHistory(access: HistoryAccess, input: HistorySearchInput, guard: MemoryOperationGuard): Promise<HistorySearchResult> {
    await this.validate(access, guard)
    if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 512) throw invalid('query 必须是 1–512 字符')
    if (input.sessionId !== undefined && (typeof input.sessionId !== 'string' || !input.sessionId)) throw invalid('sessionId 非法')
    if (input.currentWorkspaceOnly !== undefined && typeof input.currentWorkspaceOnly !== 'boolean') throw invalid('项目筛选须为布尔值')
    const from = dateFilter(input.from), to = dateFilter(input.to)
    if (from !== null && to !== null && from >= to) throw invalid('时间范围非法')
    const binding = hashDocument(JSON.stringify({ access, query: input.query, sessionId: input.sessionId, from, to, currentWorkspaceOnly: input.currentWorkspaceOnly, type: input.type, entity: input.entity }))
    let position = input.cursor ? this.parseCursor<{ position: HistoryPosition; binding: string }>(input.cursor, binding).position : undefined
    const result: HistorySearchResult = { matches: [], scanned: { sessions: 0, messages: 0, bytes: 0, excluded: 0, oversized: 0 }, incomplete: false, truncated: false, nextCursor: null }
    if (input.type && !['fact', 'preference', 'decision', 'commitment'].includes(input.type)) throw invalid('结论类型非法')
    if (input.entity !== undefined && (typeof input.entity !== 'string' || !input.entity.trim() || input.entity.length > 512)) throw invalid('实体词非法')
    const terms = input.query.trim().toLowerCase().split(/\s+/u)
    const hits: Array<HistoryMatch & { score: number }> = []
    let resumable = false
    scan: while (result.scanned.sessions < HISTORY_LIMITS.sessions && result.scanned.messages < HISTORY_LIMITS.messages) {
      checkActive(guard)
      const sessions = await this.storage.historySessions({ agentId: access.agentId, after: position, sessionId: input.sessionId, limit: 1 })
      const session = sessions[0]
      if (!session) break
      if (session.executionMode === 'sandbox' && access.runtimeKey !== session.sessionKey) {
        result.scanned.excluded++
        if (input.sessionId) break
        position = { createdAt: session.createdAt, sessionId: session.id }
        continue
      }
      result.scanned.sessions++
      const inCurrentDirectory = !input.currentWorkspaceOnly || await this.matchesCurrentDirectory(session, access)
      let beforeId = position?.sessionId === session.id ? position.beforeId : undefined
      while (result.scanned.messages < HISTORY_LIMITS.messages) {
        const rows = await this.storage.historyMessages({ sessionId: session.id, beforeId, limit: Math.min(200, HISTORY_LIMITS.messages - result.scanned.messages), maxBytes: HISTORY_LIMITS.bytes - result.scanned.bytes })
        if (!rows.length) break
        for (const row of rows) {
          checkActive(guard)
          if (row.deferred || row.content !== null && result.scanned.bytes + row.bytes > HISTORY_LIMITS.bytes) {
            result.incomplete = true; resumable = true
            position = { createdAt: session.createdAt, sessionId: session.id, beforeId: (BigInt(row.recordId) + 1n).toString() }
            break scan
          }
          result.scanned.messages++
          beforeId = row.recordId
          position = { createdAt: session.createdAt, sessionId: session.id, beforeId }
          if (row.content !== null) result.scanned.bytes += row.bytes
          if (!permitted(row, access) || !inCurrentDirectory) { result.scanned.excluded++; continue }
          if (row.content === null) { result.scanned.oversized++; result.incomplete = true; continue }
          const timestamp = Date.parse(row.createdAt)
          if ((from !== null && timestamp < from) || (to !== null && timestamp >= to)) continue
          const lower = row.content.toLowerCase()
          if (!terms.every((term) => lower.includes(term)) || input.entity && !lower.includes(input.entity.trim().toLowerCase()) || input.type && !parseMemoryEvidence(row.content, '').some((entry) => entry.type === input.type)) continue
          const revision = hashDocument(row.content)
          const sourceRef = encodeReference({ version: 1, agentId: access.agentId, sessionId: row.sessionId, runId: row.runId, messageId: row.id, recordId: row.recordId, revision })
          const score = terms.reduce((sum, term) => sum + Math.min(20, lower.split(term).length - 1), 0)
          hits.push({ source: 'history', sourceRef, sessionId: row.sessionId, runId: row.runId, messageId: row.id, recordId: row.recordId,
            role: row.role, createdAt: row.createdAt, runStatus: row.runStatus, revision, evidence: 'historical',
            excerpt: Array.from(row.content.slice(Math.max(0, lower.indexOf(terms[0]) - 96))).slice(0, 512).join(''), score })
          hits.sort((a, b) => b.score - a.score || b.createdAt.localeCompare(a.createdAt))
          if (hits.length > 10) { hits.pop(); result.truncated = true }
        }
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      if (result.scanned.messages >= HISTORY_LIMITS.messages) { resumable = true; break }
      position = { createdAt: session.createdAt, sessionId: session.id }
      if (input.sessionId) break
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    if (result.scanned.sessions >= HISTORY_LIMITS.sessions || result.scanned.messages >= HISTORY_LIMITS.messages) result.incomplete = true
    if (result.scanned.sessions >= HISTORY_LIMITS.sessions) resumable = true
    if (resumable && position) result.nextCursor = this.cursor({ position, binding })
    for (const { score: _score, ...hit } of hits) {
      const current = await this.storage.historyMessage(access.agentId, hit.sessionId, hit.messageId)
      if (!current?.content || !permitted(current, access) || hashDocument(current.content) !== hit.revision || current.runId !== hit.runId || current.recordId !== hit.recordId) { result.incomplete = true; continue }
      result.matches.push(hit)
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > Math.min(8192, guard.maxOutputBytes)) { result.matches.pop(); result.truncated = true; break }
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > Math.min(8192, guard.maxOutputBytes)) throw invalid('搜索响应超出预算')
    await this.validate(access, guard)
    return result
  }

  async getHistory(access: HistoryAccess, input: HistoryGetInput, guard: MemoryOperationGuard): Promise<HistoryFragment> {
    await this.validate(access, guard)
    const ref = decodeReference(input.sourceRef)
    if (ref.agentId !== access.agentId) throw unavailable()
    const targetSessions = await this.storage.historySessions({ agentId: access.agentId, sessionId: ref.sessionId, limit: 1 })
    const targetSession = targetSessions[0]
    if (!targetSession || (targetSession.executionMode === 'sandbox' && access.runtimeKey !== targetSession.sessionKey)) {
      throw unavailable()
    }
    const row = await this.storage.historyMessage(access.agentId, ref.sessionId, ref.messageId)
    if (!row || !permitted(row, access) || row.runId !== ref.runId || row.recordId !== ref.recordId) throw unavailable()
    if (row.content === null) throw documentError('MEMORY_CAPACITY_EXCEEDED', '原消息超过 64 KiB 读取上限')
    const revision = hashDocument(row.content)
    if (ref.revision !== revision || (input.expectedRevision !== undefined && input.expectedRevision !== revision)) throw documentError('HISTORY_VERSION_CONFLICT', '历史原文版本已变化')
    if (input.cursor && input.startLine !== undefined) throw invalid('游标与 startLine 互斥')
    const binding = hashDocument(input.sourceRef)
    const bytes = Buffer.from(row.content, 'utf8')
    let offset = input.cursor ? this.parseCursor<{ binding: string; offset: number }>(input.cursor, binding).offset : 0
    const lines = integer(input.lines ?? 200, 1, 200)
    if (input.startLine !== undefined) {
      let line = 1
      const target = integer(input.startLine, 1, 1_000_000)
      while (line < target && offset < bytes.length) { const next = bytes.indexOf(10, offset); offset = next < 0 ? bytes.length : next + 1; line++ }
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) throw invalid('历史游标偏移非法')
    let end = offset
    for (let i = 0; i < lines && end < bytes.length; i++) { const next = bytes.indexOf(10, end); end = next < 0 ? bytes.length : next + 1 }
    end = boundary(bytes, Math.min(end, offset + 16 * 1024))
    const fragment = (): HistoryFragment => ({ source: 'history', sourceRef: input.sourceRef, revision,
      sessionId: row.sessionId, runId: row.runId, messageId: row.id, role: row.role, createdAt: row.createdAt, runStatus: row.runStatus,
      content: bytes.subarray(offset, end).toString('utf8'), startLine: 1 + bytes.subarray(0, offset).filter((byte) => byte === 10).length,
      complete: offset === 0 && end === bytes.length, nextCursor: end < bytes.length ? this.cursor({ offset: end, binding }) : null })
    let output = fragment()
    const budget = Math.min(16 * 1024, guard.maxOutputBytes)
    while (Buffer.byteLength(JSON.stringify(output), 'utf8') > budget && end > offset) { end = boundary(bytes, Math.max(offset, end - 512)); output = fragment() }
    if (end === offset && offset < bytes.length) throw invalid('工具响应预算不足')
    const current = await this.storage.historyMessage(access.agentId, ref.sessionId, ref.messageId)
    if (!current || !permitted(current, access) || current.content === null) throw unavailable()
    if (hashDocument(current.content) !== revision) throw documentError('HISTORY_VERSION_CONFLICT', '原文读取期间发生变化')
    await this.validate(access, guard)
    return output
  }

  async explain(access: HistoryAccess, input: MemoryExplainInput, guard: MemoryOperationGuard): Promise<MemoryExplanation> {
    if (Boolean(input.path) === Boolean(input.sourceRef)) throw invalid('必须提供 path 或 sourceRef 其中之一')
    const retrievedAt = new Date().toISOString()
    if (input.sourceRef) {
      const fragment = await this.getHistory(access, { ...input, sourceRef: input.sourceRef }, { ...guard,
        maxOutputBytes: Math.max(1, Math.min(16 * 1024, guard.maxOutputBytes) - Buffer.byteLength(input.sourceRef, 'utf8') * 2 - 256) })
      return { sourceRef: input.sourceRef, revision: fragment.revision, retrievedAt, evidence: [], sources: [{ reference: input.sourceRef, available: true, fragment }], incomplete: Boolean(fragment.nextCursor) }
    }
    const fragment = await this.memory.get(access.agentId, { path: input.path!, startLine: input.startLine, lines: input.lines, expectedRevision: input.expectedRevision }, guard)
    const evidence = parseMemoryEvidence(fragment.content, input.path!)
    const output: MemoryExplanation = { path: input.path, revision: fragment.revision, retrievedAt, evidence, sources: [], incomplete: Boolean(fragment.nextCursor) }
    const refs = [...new Set(evidence.flatMap((entry) => entry.references))]
    for (const reference of refs.slice(0, 10)) {
      try {
        await this.getHistory(access, { sourceRef: reference, lines: 1 }, guard)
        output.sources.push({ reference, available: true })
      } catch (error) {
        const code = (error as { code?: string }).code
        if (!['HISTORY_SOURCE_UNAVAILABLE', 'HISTORY_VERSION_CONFLICT', 'HISTORY_RECALL_DISABLED', 'INVALID_ARGUMENTS'].includes(code ?? '')) throw error
        output.sources.push({ reference, available: false, reason: code })
      }
    }
    await this.memory.get(access.agentId, { path: input.path!, expectedRevision: fragment.revision, startLine: input.startLine, lines: 1 }, guard)
    if (refs.length > 10) output.incomplete = true
    while (Buffer.byteLength(JSON.stringify(output), 'utf8') > Math.min(16 * 1024, guard.maxOutputBytes) && output.evidence.length) { output.evidence.pop(); output.incomplete = true }
    if (Buffer.byteLength(JSON.stringify(output), 'utf8') > Math.min(16 * 1024, guard.maxOutputBytes)) throw invalid('解释结果超出响应预算')
    await guard.validate()
    return output
  }

  /** 按会话当前配置筛选目录；旧 Run 不保存执行路径，不把当前值当作历史事实。 */
  private async matchesCurrentDirectory(session: Session, access: HistoryAccess): Promise<boolean> {
    if (!access.workingDirectory) return false
    const project = session.projectId ? await this.storage.getProject(session.projectId) : null
    const directory = getSessionWorkingDirectory(session, this.agents.get(session.agentId), project ? [project] : [])
    if (!directory) return false
    try { return await realpath(directory) === access.workingDirectory } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
      throw error
    }
  }

  private async validate(access: HistoryAccess, guard: MemoryOperationGuard): Promise<void> {
    checkActive(guard); await guard.validate()
    // 记忆常开仍限当前装配的 Agent，不能因移除设置读取而开放旧 Agent 库。
    if (!this.agents.has(normalizeAgentId(access.agentId))) throw documentError('AGENT_NOT_FOUND', 'Agent 不存在')
    if (access.historyAllowed === false) throw documentError('HISTORY_RECALL_DISABLED', '本次 Run 的原快照未装配历史召回')
    checkActive(guard)
  }
  private cursor(value: object): string {
    const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', this.cursorKey, nonce)
    const content = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
    // 游标也隐藏扫描位置，渠道不能从 base64 反解其他 Session 的 ID。
    return Buffer.concat([nonce, cipher.getAuthTag(), content]).toString('base64url')
  }
  private parseCursor<T extends { binding: string }>(value: string, binding: string): T {
    if (typeof value !== 'string' || value.length > 2048) throw documentError('HISTORY_CURSOR_INVALID', '游标非法')
    let parsed: T
    try {
      const bytes = Buffer.from(value, 'base64url')
      if (bytes.length < 29) throw new Error('invalid')
      const cipher = crypto.createDecipheriv('aes-256-gcm', this.cursorKey, bytes.subarray(0, 12))
      cipher.setAuthTag(bytes.subarray(12, 28))
      parsed = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')) as T
    } catch { throw documentError('HISTORY_CURSOR_INVALID', '游标已失效，请重新搜索') }
    if (parsed.binding !== binding) throw documentError('HISTORY_CURSOR_INVALID', '游标与来源或查询不匹配')
    return parsed
  }
}

/** 管理路由已通过 Gateway 鉴权；这里只提供有限读取生命周期，不赋予其他身份。 */
export function managementMemoryGuard(): MemoryOperationGuard {
  return { signal: new AbortController().signal, deadline: new Date(Date.now() + 60_000).toISOString(), maxOutputBytes: MEMORY_LIMITS.getOutputBytes, async validate() {} }
}
/** 引用只绑定原始事实和版本，不包含访问权或可替代原文的正文。 */
export function encodeReference(value: SourceReference): string { return `keiko-history:v1:${Buffer.from(JSON.stringify(value)).toString('base64url')}` }
/** 严格解码来源结构；实际归属、生命周期和权限仍须另行重新核对。 */
export function decodeReference(value: string): SourceReference {
  if (typeof value !== 'string' || !/^keiko-history:v1:[\w-]+$/.test(value) || value.length > 2048) throw invalid('历史引用非法')
  let ref: SourceReference
  try { ref = JSON.parse(Buffer.from(value.slice('keiko-history:v1:'.length), 'base64url').toString('utf8')) as SourceReference } catch { throw invalid('历史引用非法') }
  if (ref.version !== 1 || ![ref.agentId, ref.sessionId, ref.runId, ref.messageId].every((id) => typeof id === 'string' && id.length > 0) || !(typeof ref.recordId === 'string' && /^[1-9][0-9]*$/.test(ref.recordId) && BigInt(ref.recordId) <= 9223372036854775807n) || !/^[a-f0-9]{64}$/.test(ref.revision)) throw invalid('历史引用字段非法')
  return ref
}
function permitted(row: HistoryMessage, access: HistoryAccess): boolean {
  try { assertRunExecutionSnapshot(row.execution!); return access.runtimeKey === null || row.execution!.runtimeKey === access.runtimeKey } catch { return false }
}
function dateFilter(value?: string): number | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) || !Number.isFinite(Date.parse(value))) throw invalid('日期须为 ISO 日期或时间；to 是排除上界')
  return Date.parse(value)
}
function integer(value: number, min: number, max: number): number { if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid('行范围非法'); return value }
function boundary(bytes: Buffer, end: number): number { while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--; return end }
function checkActive(guard: MemoryOperationGuard): void { if (guard.signal.aborted) throw documentError('TOOL_CANCELLED', '读取已取消'); if (Date.now() >= Date.parse(guard.deadline)) throw documentError('TOOL_TIMEOUT', '读取超时') }
function invalid(message: string): Error { return documentError('INVALID_ARGUMENTS', message) }
function unavailable(): Error { return documentError('HISTORY_SOURCE_UNAVAILABLE', '原始历史不可读取') }
