import fs from 'node:fs'
import type {
  AgentCatalog, AgentContextSnapshot, AgentMemoryPort, MemoryMutationObserver, DeleteMemoryDocumentInput,
  GetMemoryInput, MemoryDocument, MemoryDocumentSummary, MemoryFragment, MemoryMutationResult,
  MemoryOperationGuard, MemorySearchResult, MemoryInfo, PrepareAgentContextInput,
  SearchMemoryInput, SystemTimeZone, WriteMemoryDocumentInput,
} from '@keiko/protocol'
import { MEMORY_LIMITS, normalizeAgentId, RESIDENT_MEMORY_PATHS } from '@keiko/protocol'
import { parseMemoryEvidence } from './memory-evidence.js'
import type { AgentProfileStore} from './agent-profile-store.js';
import { assertProfileBudget } from './agent-profile-store.js'
import {
  assertDocumentRevision, deleteDocumentFile, documentError, findDocumentChild, hashDocument,
  readDocumentFile, replaceDocumentFile, resolveAgentDocumentDirectory, resolveDocumentPath,
} from './agent-document-files.js'

const RESIDENT_KINDS = ['memory', 'people-index', 'groups-index'] as const
const REVISION_PATTERN = /^[a-f0-9]{64}$/

/** 始终装配 Agent 专属 Markdown 记忆，不提供设置开关或建立记忆数据库。 */
export class AgentMemoryStore implements AgentMemoryPort {
  private observer?: MemoryMutationObserver
  private readonly initializedMaintenance = new Set<string>()

  /** 显式装配维护观察者；回调在当前文件队列内执行，不能重入端口。 */
  observeMutations(observer: MemoryMutationObserver): void { this.observer = observer }

  private readonly queues = new Map<string, Promise<unknown>>()

  private admission: (agentId: string) => void = () => undefined
  /** 删除期间阻止新队列，已有队列通过占用检查保护；重建同 ID 清掉维护缓存。 */
  installAgentAdmission(assert: (agentId: string) => void): void { this.admission = assert }
  hasPendingOperations(agentId: string): boolean { return this.queues.has(normalizeAgentId(agentId)) }
  forgetAgent(agentId: string): void { this.initializedMaintenance.delete(normalizeAgentId(agentId)) }

  constructor(
    private readonly agentsPath: string,
    private readonly agents: AgentCatalog,
    private readonly profiles: AgentProfileStore,
    private readonly timeZone: () => SystemTimeZone,
  ) {}

  /** 新 Run 固化确定来源的档案与常驻记忆，详情和历史不参与预加载。 */
  prepare(input: PrepareAgentContextInput): Promise<AgentContextSnapshot> {
    return this.exclusive(input.agentId, async (root, agentId) => {
      const documents = this.profiles.ensureAndLoad(agentId)
      const diagnostics: string[] = []
      const workspace = this.profiles.loadWorkspace(agentId, input.workingDirectory, input.resourceAccess, input.accessMode)
      if (workspace.document) documents.push(workspace.document)
      if (workspace.diagnostic) diagnostics.push(workspace.diagnostic)
      assertProfileBudget(documents)
      try { await this.ensureMaintenance(root, agentId) } catch { diagnostics.push('memory-curation:initialization-failed') }
      let residentBytes = 0
      for (const [index, relative] of RESIDENT_MEMORY_PATHS.entries()) {
        const document = this.readOptional(root, agentId, relative)
        if (!document) continue
        residentBytes += document.bytes
        documents.push({
          kind: RESIDENT_KINDS[index], source: 'agent', path: relative,
          content: document.content, revision: document.revision,
        })
      }
      if (residentBytes > MEMORY_LIMITS.residentBytes) {
        throw documentError('CONTEXT_DOCUMENT_INVALID', '常驻记忆超过 16 KiB，请精简源文件')
      }
      // 外部编辑器不参与宿主队列，最终复核所有读到的文件，避免捕获混合写入。
      for (const document of documents) {
        const sourceRoot = document.source === 'workspace' ? input.workingDirectory! : root
        const target = resolveDocumentPath(sourceRoot, document.path)
        const limit = document.source === 'workspace' || !isResident(document.path)
          ? MEMORY_LIMITS.profileFileBytes : fileLimit(document.path)
        if (!target || readDocumentFile(target, limit, document.source === 'agent').revision !== document.revision) {
          throw documentError('CONTEXT_DOCUMENT_INVALID', '文档在上下文装配期间发生变化，请重试')
        }
      }
      const memoryTimeNotes = documents.filter((doc) => ['memory', 'people-index', 'groups-index'].includes(doc.kind)).flatMap((doc) =>
        parseMemoryEvidence(doc.content, doc.path).filter((entry) => entry.status === 'expired').map((entry) => `${doc.path}：${entry.title} 的明确期限 ${entry.validUntil} 已到；原文保留，不能当作当前有效约定。`))
      return { version: 1, memoryTimeNotes, memoryEnabled: true,
        tokenEstimate: Math.ceil((residentTextBytes(documents) + Buffer.byteLength(memoryTimeNotes.join('\n'), 'utf8') + 256) / 3), tokenMeasurement: 'estimate', documents, diagnostics }
    })
  }

  /** 只读信息由应用时区和固定容量派生，首次访问协调维护起点，不保存记忆设置。 */
  getInfo(agentId: string): Promise<MemoryInfo> {
    return this.exclusive(agentId, async (root, id) => {
      await this.ensureMaintenance(root, id)
      return { agentId: id, timeZone: this.timeZone() === 'UTC' ? 'UTC' : Intl.DateTimeFormat().resolvedOptions().timeZone,
        limits: MEMORY_LIMITS }
    })
  }

  /** 列出合法记忆文件的修订和容量，不向客户端预载详情正文。 */
  listDocuments(agentId: string): Promise<MemoryDocumentSummary[]> {
    return this.exclusive(agentId, (root, id) => this.documentSummaries(root, id))
  }

  /** 管理编辑读取完整源文件；不接受任意配置或跨 Agent 路径。 */
  getDocument(agentId: string, relativePath: string): Promise<MemoryDocument> {
    return this.exclusive(agentId, (root, id) => this.readRequired(root, id, canonicalMemoryPath(relativePath)))
  }

  /** 工具只返回有界片段；续读游标绑定文件和原始字节 revision。 */
  get(agentId: string, input: GetMemoryInput, guard: MemoryOperationGuard): Promise<MemoryFragment> {
    return this.exclusive(agentId, async (root, id) => {
      await this.validateGuard(guard)
      const relative = canonicalMemoryPath(input.path)
      const file = this.readRequired(root, id, relative)
      if (input.expectedRevision !== undefined) {
        requireRevision(input.expectedRevision, false)
        if (input.expectedRevision !== file.revision) throw conflict()
      }
      const bytes = Buffer.from(file.content, 'utf8')
      let offset = 0
      if (input.cursor !== undefined) {
        if (input.startLine !== undefined) throw invalid('游标与 startLine 不能同时使用')
        offset = parseCursor(input.cursor, relative, file.revision, bytes)
      } else {
        const startLine = requireInteger(input.startLine ?? 1, 1, 1_000_000, 'startLine')
        let line = 1
        while (line < startLine && offset < bytes.length) {
          const next = bytes.indexOf(10, offset)
          offset = next < 0 ? bytes.length : next + 1
          line++
        }
      }
      const lines = requireInteger(input.lines ?? MEMORY_LIMITS.getLines, 1, MEMORY_LIMITS.getLines, 'lines')
      let end = offset
      for (let line = 0; line < lines && end < bytes.length; line++) {
        const next = bytes.indexOf(10, end)
        end = next < 0 ? bytes.length : next + 1
      }
      end = utf8Boundary(bytes, Math.min(end, offset + MEMORY_LIMITS.getOutputBytes))
      const startLine = bytes.subarray(0, offset).reduce((line, byte) => line + (byte === 10 ? 1 : 0), 1)
      const makeFragment = (): MemoryFragment => ({
        path: relative, revision: file.revision,
        content: bytes.subarray(offset, end).toString('utf8'), startLine,
        complete: offset === 0 && end === bytes.length,
        nextCursor: end < bytes.length ? makeCursor(relative, file.revision, end) : null,
      })
      let fragment = makeFragment()
      const budget = Math.min(MEMORY_LIMITS.getOutputBytes, guard.maxOutputBytes)
      while (Buffer.byteLength(JSON.stringify(fragment), 'utf8') > budget && end > offset) {
        const excess = Buffer.byteLength(JSON.stringify(fragment), 'utf8') - budget
        end = utf8Boundary(bytes, Math.max(offset, end - excess - 8))
        fragment = makeFragment()
      }
      if (Buffer.byteLength(JSON.stringify(fragment), 'utf8') > budget || (end === offset && offset < bytes.length)) {
        throw invalid('工具输出预算不足以读取记忆片段')
      }
      return fragment
    })
  }

  /** 有界扫描内按字面相关性、明确当前性及内容时间排序；不用 mtime 推断事实。 */
  search(agentId: string, input: SearchMemoryInput, guard: MemoryOperationGuard): Promise<MemorySearchResult> {
    return this.exclusive(agentId, async (root, id) => {
      await this.validateGuard(guard)
      if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 512) throw invalid('query 必须是 1–512 字符')
      if (input.scope !== undefined && !['daily', 'people', 'groups', 'archive'].includes(input.scope)) throw invalid('检索范围非法')
      if (input.type !== undefined && !['fact', 'preference', 'decision', 'commitment'].includes(input.type)) throw invalid('结论类型非法')
      if (input.entity !== undefined && (typeof input.entity !== 'string' || !input.entity.trim() || input.entity.length > 512)) throw invalid('实体词非法')
      const from = searchDate(input.from), to = searchDate(input.to)
      if (from !== null && to !== null && from >= to) throw invalid('日期范围非法')
      const terms = input.query.trim().toLowerCase().split(/\s+/u)
      const output: MemorySearchResult = { matches: [], scanned: { files: 0, bytes: 0, scope: input.scope ?? 'all', lastPath: null }, incomplete: false, truncated: false }
      const hits: Array<{ match: MemorySearchResult['matches'][number]; score: number; current: number; time: number }> = []
      for (const relative of this.paths(root, true, input.scope)) {
        assertGuardActive(guard)
        const target = resolveDocumentPath(root, relative)
        if (!target) throw documentError('MEMORY_UNAVAILABLE', '检索文件在读取前被移除，请重试')
        const stat = fs.lstatSync(target)
        if (output.scanned.files >= MEMORY_LIMITS.searchFiles || output.scanned.bytes + stat.size > MEMORY_LIMITS.searchBytes) { output.incomplete = true; break }
        const file = this.readRequired(root, id, relative)
        output.scanned.files++; output.scanned.bytes += file.bytes; output.scanned.lastPath = relative
        const sections = parseMemoryEvidence(file.content, relative)
        for (const [index, line] of file.content.split('\n').entries()) {
          const lower = line.toLowerCase()
          if (!terms.every((term) => lower.includes(term))) continue
          const evidence = sections.findLast((section) => section.startLine <= index + 1)
          if (input.type && evidence?.type !== input.type || input.entity && !evidence?.content.toLowerCase().includes(input.entity.trim().toLowerCase())) continue
          const time = evidence?.eventTime ?? evidence?.confirmedAt
          if ((from !== null || to !== null) && (!time || from !== null && Date.parse(time) < from || to !== null && Date.parse(time) >= to)) continue
          const excerpt = Array.from(line.slice(Math.max(0, lower.indexOf(terms[0]) - 96))).slice(0, 512).join('')
          hits.push({ match: { path: relative, line: index + 1, excerpt, revision: file.revision, evidence: evidence?.status ?? 'uncertain', type: evidence?.type ?? null,
            eventTime: evidence?.eventTime ?? null, confirmedAt: evidence?.confirmedAt ?? null },
            score: terms.reduce((sum, term) => sum + Math.min(20, lower.split(term).length - 1), 0), current: evidence?.status === 'current' ? 1 : 0,
            time: time ? Date.parse(time) : 0 })
          hits.sort((a, b) => b.score - a.score || b.current - a.current || b.time - a.time)
          if (hits.length > MEMORY_LIMITS.searchHits) { hits.pop(); output.truncated = true }
        }
      }
      const budget = Math.min(MEMORY_LIMITS.searchOutputBytes, guard.maxOutputBytes)
      for (const { match } of hits) {
        if (this.readRequired(root, id, match.path).revision !== match.revision) throw documentError('MEMORY_VERSION_CONFLICT', '检索期间文件发生变化')
        output.matches.push(match)
        if (Buffer.byteLength(JSON.stringify(output), 'utf8') > budget) { output.matches.pop(); output.truncated = true; break }
      }
      await this.validateGuard(guard)
      if (Buffer.byteLength(JSON.stringify(output), 'utf8') > budget) throw invalid('工具输出预算不足以返回检索结果')
      return output
    })
  }

  /** 单文件完整替换；模型写入必须在临界区复核受信来源，管理调用不依赖 Run。 */
  write(agentId: string, input: WriteMemoryDocumentInput, guard?: MemoryOperationGuard): Promise<MemoryMutationResult> {
    return this.exclusive(agentId, async (root, id) => {
      if (guard) await this.validateGuard(guard)
      const relative = canonicalMemoryPath(input.path)
      requireRevision(input.expectedRevision, true)
      if (typeof input.content !== 'string' || Buffer.from(input.content, 'utf8').toString('utf8') !== input.content) {
        throw invalid('content 必须是有效 UTF-8 文本')
      }
      if (Buffer.byteLength(input.content, 'utf8') > fileLimit(relative)) {
        throw documentError('MEMORY_CAPACITY_EXCEEDED', `文件超过 ${fileLimit(relative)} 字节限制，请精简或拆分详情`)
      }
      assertDocumentRevision(root, relative, input.expectedRevision)
      const current = this.readOptional(root, id, relative)
      if (current?.content === input.content) return { agentId: id, path: relative, revision: current.revision, result: 'unchanged' }
      if (isResident(relative)) {
        const total = RESIDENT_MEMORY_PATHS.reduce((sum, entry) => sum + (entry === relative ? Buffer.byteLength(input.content, 'utf8') : this.readOptional(root, id, entry)?.bytes ?? 0), 0)
        if (total > MEMORY_LIMITS.residentBytes) throw documentError('MEMORY_CAPACITY_EXCEEDED', '常驻记忆合计超过 16 KiB')
      }
      await this.observer?.before(id, this.documentSummaries(root, id), guard)
      if (guard) { await this.validateGuard(guard); assertGuardActive(guard) }
      replaceDocumentFile(root, relative, input.content, input.expectedRevision)
      await this.observer?.after(id, this.documentSummaries(root, id), guard)
      return { agentId: id, path: relative, revision: hashDocument(input.content), result: current ? 'updated' : 'created' }
    })
  }

  /** 删除源文件不建立回收站；其他文件中的摘要和链接由调用方分别清理。 */
  delete(agentId: string, input: DeleteMemoryDocumentInput, guard?: MemoryOperationGuard): Promise<MemoryMutationResult> {
    return this.exclusive(agentId, async (root, id) => {
      if (guard) await this.validateGuard(guard)
      const relative = canonicalMemoryPath(input.path)
      requireRevision(input.expectedRevision, false)
      this.readRequired(root, id, relative)
      await this.observer?.before(id, this.documentSummaries(root, id), guard)
      if (guard) { await this.validateGuard(guard); assertGuardActive(guard) }
      deleteDocumentFile(root, relative, input.expectedRevision)
      await this.observer?.after(id, this.documentSummaries(root, id), guard)
      return { agentId: id, path: relative, revision: null, result: 'deleted' }
    })
  }

  /** 每个宿主生命周期首次访问协调现在的起点；回调不能重入当前文件队列，失败可重试。 */
  private async ensureMaintenance(root: string, agentId: string): Promise<void> {
    if (!this.observer || this.initializedMaintenance.has(agentId)) return
    await this.observer.initialize(agentId, this.documentSummaries(root, agentId))
    this.initializedMaintenance.add(agentId)
  }

  private documentSummaries(root: string, agentId: string): MemoryDocumentSummary[] {
    let count = 0, bytes = 0
    const summaries: MemoryDocumentSummary[] = []
    for (const relative of this.paths(root, true)) {
      if (++count > MEMORY_LIMITS.searchFiles) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '文件清单超过完整核对预算')
      const { content: _content, ...summary } = this.readRequired(root, agentId, relative)
      bytes += summary.bytes
      if (bytes > MEMORY_LIMITS.searchBytes) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '文件清单超过完整核对预算')
      summaries.push(summary)
    }
    return summaries
  }

  private readOptional(root: string, agentId: string, relative: string): MemoryDocument | undefined {
    const target = resolveDocumentPath(root, relative)
    if (!target) return undefined
    const file = readDocumentFile(target, fileLimit(relative))
    return { agentId, path: relative, resident: isResident(relative), ...file }
  }

  private readRequired(root: string, agentId: string, relative: string): MemoryDocument {
    const file = this.readOptional(root, agentId, relative)
    if (!file) throw documentError('MEMORY_NOT_FOUND', '当前 Agent 中没有该记忆文件')
    return file
  }

  /** 只枚举固定记忆目录的单层 Markdown 文件；临时文件与其他宿主数据不会进入候选。 */
  private *paths(root: string, includeResident: boolean, scope?: SearchMemoryInput['scope']): Generator<string> {
    if (includeResident && !scope) {
      for (const relative of RESIDENT_MEMORY_PATHS) if (resolveDocumentPath(root, relative)) yield relative
    }
    const memory = findDocumentChild(root, 'memory')
    if (!memory) return
    if (!fs.lstatSync(memory).isDirectory()) throw documentError('CONTEXT_DOCUMENT_INVALID', 'memory 必须是真实目录')
    if (!scope || scope === 'daily') {
      for (const name of fs.readdirSync(memory).sort().reverse()) {
        if (/^\d{4}-\d{2}-\d{2}\.md$/i.test(name)) yield canonicalMemoryPath(`memory/${name}`)
      }
    }
    for (const kind of ['people', 'groups', 'archive'] as const) {
      if (scope && scope !== kind) continue
      const directory = findDocumentChild(memory, kind)
      if (!directory) continue
      if (!fs.lstatSync(directory).isDirectory()) throw documentError('CONTEXT_DOCUMENT_INVALID', `${kind} 必须是真实目录`)
      for (const name of fs.readdirSync(directory).sort()) {
        if (!name.toLowerCase().endsWith('.md') || name.toLowerCase() === 'index.md' || name.startsWith('.')) continue
        yield canonicalMemoryPath(`memory/${kind}/${name}`)
      }
    }
  }

  private async validateGuard(guard: MemoryOperationGuard): Promise<void> {
    assertGuardActive(guard)
    await guard.validate()
    assertGuardActive(guard)
  }

  /** 同 Agent 的读写和快照互斥；失败不会阻塞后续操作，也不会抹掉队列中新请求。 */
  private async exclusive<T>(agentId: string, action: (root: string, id: string) => T | Promise<T>): Promise<T> {
    const id = normalizeAgentId(agentId)
    if (!this.agents.has(id)) throw documentError('AGENT_NOT_FOUND', 'Agent 不存在')
    this.admission(id)
    const previous = this.queues.get(id) ?? Promise.resolve()
    const pending = previous.catch(() => undefined).then(() => {
      this.admission(id)
      const root = resolveAgentDocumentDirectory(this.agentsPath, id)
      return action(root, id)
    })
    this.queues.set(id, pending)
    try {
      return await pending
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code && !/^E[A-Z]+$/.test(code)) throw error
      throw documentError('MEMORY_UNAVAILABLE', '无法读取或提交 Agent 记忆文件')
    } finally {
      if (this.queues.get(id) === pending) this.queues.delete(id)
    }
  }
}

/** 只接受明确的 Agent 相对记忆目标，拒绝别名、配置和内部维护路径。 */
export function canonicalMemoryPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200 || value.includes('\\') || value.includes('\0')) throw invalid('记忆路径非法')
  const resident = RESIDENT_MEMORY_PATHS.find((candidate) => candidate.toLowerCase() === value.toLowerCase())
  if (resident) return resident
  const daily = /^memory\/(\d{4}-\d{2}-\d{2})\.md$/i.exec(value)
  if (daily) {
    const date = new Date(`${daily[1]}T00:00:00Z`)
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== daily[1]) throw invalid('每日文件日期非法')
    return `memory/${daily[1]}.md`
  }
  const detail = /^memory\/(people|groups|archive)\/([\p{L}\p{N}][\p{L}\p{N} ._-]{0,100}\.md)$/iu.exec(value)
  if (!detail || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(detail[2])) throw invalid('路径不属于允许的记忆文件')
  return `memory/${detail[1].toLowerCase()}/${detail[2]}`
}

function isResident(relative: string): boolean {
  return RESIDENT_MEMORY_PATHS.some((candidate) => candidate === relative)
}

function fileLimit(relative: string): number {
  return relative === 'MEMORY.md' ? MEMORY_LIMITS.summaryBytes
    : isResident(relative) ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.detailBytes
}

function requireRevision(value: unknown, allowNull: boolean): void {
  if (allowNull && value === null) return
  if (typeof value !== 'string' || !REVISION_PATTERN.test(value)) throw invalid('expectedRevision 必须是读取到的 SHA-256；新建使用 null')
}

function assertGuardActive(guard: MemoryOperationGuard): void {
  if (guard.signal.aborted) throw documentError('TOOL_CANCELLED', '记忆操作已取消')
  if (Date.now() >= Date.parse(guard.deadline)) throw documentError('TOOL_TIMEOUT', '记忆操作已超时')
}

function requireInteger(value: unknown, minimum: number, maximum: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw invalid(`${name} 超出允许范围`)
  return value
}

function makeCursor(relative: string, revision: string, offset: number): string {
  return Buffer.from(JSON.stringify({ path: relative, revision, offset })).toString('base64url')
}

function parseCursor(value: string, relative: string, revision: string, bytes: Buffer): number {
  if (typeof value !== 'string' || value.length > 2048) throw invalid('续读游标非法')
  let cursor: { path?: unknown; revision?: unknown; offset?: unknown }
  try { cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) } catch { throw invalid('续读游标非法') }
  if (!cursor || typeof cursor !== 'object' || cursor.path !== relative) throw invalid('续读游标不属于目标文件')
  if (cursor.revision !== revision) throw conflict()
  const offset = requireInteger(cursor.offset, 0, bytes.length, 'cursor.offset')
  if (utf8Boundary(bytes, offset) !== offset) throw invalid('续读游标不是 UTF-8 字符边界')
  return offset
}

function utf8Boundary(bytes: Buffer, offset: number): number {
  while (offset > 0 && offset < bytes.length && (bytes[offset] & 0xc0) === 0x80) offset--
  return offset
}

function invalid(message: string): Error & { code: string } {
  return documentError('INVALID_ARGUMENTS', message)
}

function conflict(): Error & { code: string } {
  return documentError('MEMORY_VERSION_CONFLICT', '文件版本已变化，请重新读取')
}

function residentTextBytes(documents: readonly import('@keiko/protocol').ContextDocument[]): number {
  return documents.filter((doc) => ['memory', 'people-index', 'groups-index'].includes(doc.kind)).reduce((sum, doc) => sum + Buffer.byteLength(doc.content, 'utf8'), 0)
}

function searchDate(value?: string): number | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) || !Number.isFinite(Date.parse(value))) throw invalid('日期须为 ISO 日期或时间')
  return Date.parse(value)
}
