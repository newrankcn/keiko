import type { AgentCatalog, AgentMemoryPort, ApplyCurationInput, CreateCurationInput, CurationGenerationInput, CurationJob, CurationJobSummary, CurationPreview, HistoryMessage, HistoryStoragePort, MemoryCurationGenerator, MemoryCurationPort, MemoryDocument, SessionStore } from '@keiko/protocol'
import { assertRunExecutionSnapshot, CURATION_LIMITS, HISTORY_LIMITS, MEMORY_LIMITS, RESIDENT_MEMORY_PATHS } from '@keiko/protocol'
import type { PiModelResolver } from '@keiko/pi-runtime'
import { canonicalMemoryPath } from './agent-memory-store.js'
import { documentError, hashDocument, readDocumentFile, resolveDocumentPath } from './agent-document-files.js'
import { decodeReference, encodeReference } from './agent-history-service.js'
import { MemoryCurationControl } from './memory-curation-control.js'
import type { MemoryCurationStore } from './memory-curation-store.js';
import { curationSummary } from './memory-curation-store.js'

/** 独立维护闭环：来源不持久化为正文，推导先审核，逐文件应用不承诺事务。 */
export class MemoryCurationService implements MemoryCurationPort {
  readonly control: MemoryCurationControl
  private readonly queues = new Map<string, Promise<unknown>>()
  private active: { agentId: string; jobId: string; abort: AbortController; promise: Promise<void> } | null = null
  private draining = false
  private updateAdmission: () => void = () => undefined

  private agentAdmission: (agentId: string) => void = () => undefined
  /** Agent 删除门禁同时覆盖已排队的管理回调，避免恢复时重建旧目录。 */
  installAgentAdmission(assert: (agentId: string) => void): void { this.agentAdmission = assert }

  /** 更新期间阻止新的模型与文件管理操作，已有队列仍计入占用。 */
  installUpdateAdmission(assert: () => void): void { this.updateAdmission = assert }
  /** 模型及文件队列全部退出后才可切换程序；移除 Agent 时可只核对该 Agent。 */
  hasPendingOperations(agentId?: string): boolean {
    return agentId === undefined ? this.active !== null || this.queues.size > 0
      : this.active?.agentId === agentId || this.queues.has(agentId)
  }

  constructor(private readonly memory: AgentMemoryPort, private readonly history: HistoryStoragePort,
    private readonly sessions: SessionStore, private readonly agents: AgentCatalog, private readonly models: PiModelResolver,
    private readonly store: MemoryCurationStore, private readonly generator: MemoryCurationGenerator) {
    this.control = new MemoryCurationControl(memory, history, store, (agentId, except) => this.invalidate(agentId, except))
  }

  /** 创建意图与 requestId 一起持久化；这里只采集来源，模型调用由 Worker 认领。 */
  create(agentId: string, input: CreateCurationInput): Promise<CurationJobSummary> {
    return this.exclusive(agentId, async () => {
      const job = await this.createJob(agentId, validateInput(input), false)
      if (!job) throw documentError('MEMORY_CURATION_UNAVAILABLE', '未创建整理任务')
      return job
    })
  }

  /** 只列任务与控制摘要；候选正文须走来源重验后的预览。 */
  async list(agentId: string, before?: string, limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw documentError('INVALID_ARGUMENTS', '分页数量必须为 1～100')
    const jobs = this.store.list(agentId)
    if (before && !jobs.some((job) => job.id === before)) throw documentError('INVALID_ARGUMENTS', '任务游标失效')
    const offset = before ? jobs.findIndex((job) => job.id === before) + 1 : 0
    const page = jobs.slice(offset, offset + limit)
    return { jobs: page.map(curationSummary), nextCursor: offset + page.length < jobs.length ? page.at(-1)!.id : null, control: this.control.summary(agentId) }
  }

  /** 预览与审核操作串行；来源、起点或完整输入变化时拒绝返回正文。 */
  preview(agentId: string, jobId: string): Promise<CurationPreview> { return this.exclusive(agentId, () => this.previewJob(agentId, jobId)) }

  private async previewJob(agentId: string, jobId: string): Promise<CurationPreview> {
    const job = this.store.read(agentId, jobId)
    try { await this.validateJob(job) } catch (error) { this.markStale(job, codeOf(error)); throw error }
    const candidates: CurationPreview['candidates'] = []
    for (const candidate of job.candidates) {
      if (candidate.status === 'discarded') continue
      const current = this.readDocument(agentId, candidate.path)
      const after = candidate.action === 'delete' ? '' : this.store.proposal(agentId, job.id, candidate.index)
      if (candidate.action === 'write' && hashDocument(after) !== candidate.revision) throw stale('候选正文版本已变化')
      candidates.push({ candidate, before: current?.content ?? '', after })
    }
    await this.validateJob(job)
    if (this.store.read(agentId, jobId).revision !== job.revision) throw stale('任务在预览期间发生变化')
    return { job, candidates }
  }

  /** 已鉴权管理接受；每个目标先写 applying，再复用原 Agent 文件队列和版本检查。 */
  apply(agentId: string, jobId: string, input: ApplyCurationInput): Promise<CurationPreview> {
    return this.exclusive(agentId, async () => {
      let job = this.expectedJob(agentId, jobId, input.expectedRevision)
      if (!Array.isArray(input.indices) || !input.indices.length || input.indices.length > 5 || new Set(input.indices).size !== input.indices.length ||
        input.indices.some((index) => !Number.isInteger(index) || !job.candidates.some((candidate) => candidate.index === index))) throw documentError('INVALID_ARGUMENTS', '候选选择非法')
      await this.validateJob(job)
      const selected = job.candidates.filter((candidate) => input.indices.includes(candidate.index))
      // 归档须先保存；仅接受原文件时拒绝跳过其待保存的归档候选。
      const archives = job.candidates.filter((candidate) => candidate.path.startsWith('memory/archive/') && candidate.status === 'pending')
      if (selected.some((candidate) => !candidate.path.startsWith('memory/archive/')) && archives.some((candidate) => !input.indices.includes(candidate.index))) throw documentError('INVALID_ARGUMENTS', '请先接受归档候选，再修改原文件')
      selected.sort((a, b) => Number(b.path.startsWith('memory/archive/')) - Number(a.path.startsWith('memory/archive/')) || a.index - b.index)
      for (const entry of selected) {
        if (['applied', 'satisfied'].includes(entry.status)) continue
        if (entry.status !== 'pending') throw stale('候选当前不可接受')
        await this.validateJob(job)
        const candidate = job.candidates.find((item) => item.index === entry.index)!
        const content = candidate.action === 'delete' ? '' : this.store.proposal(agentId, jobId, candidate.index)
        const actual = this.readDocument(agentId, candidate.path)?.revision ?? null
        if (actual === candidate.revision) { candidate.status = 'satisfied'; job = this.store.save(job); continue }
        if (actual !== candidate.expectedRevision) { candidate.status = 'conflict'; candidate.errorCode = 'MEMORY_VERSION_CONFLICT'; job = this.store.save(job); break }
        candidate.status = 'applying'; job = this.store.save(job)
        const intentRevision = job.revision
        const guard = { signal: new AbortController().signal, deadline: new Date(Date.now() + 60_000).toISOString(), maxOutputBytes: 16 * 1024,
          maintenanceJobId: jobId, validate: async () => {
            if (this.draining) throw documentError('TOOL_CANCELLED', '服务正在退出')
            const current = this.expectedJob(agentId, jobId, intentRevision)
            // 文件队列内只读同步文件及历史端口，不重入 memory，以免死锁。
            await this.validateJob(current, true)
            if (candidate.action === 'write' && hashDocument(this.store.proposal(agentId, jobId, candidate.index)) !== candidate.revision) throw stale('候选正文版本已变化')
          } }
        try {
          if (candidate.action === 'delete') {
            if (!candidate.expectedRevision) throw stale('待删除文件不存在')
            await this.memory.delete(agentId, { path: candidate.path, expectedRevision: candidate.expectedRevision }, guard)
          } else await this.memory.write(agentId, { path: candidate.path, content, expectedRevision: candidate.expectedRevision }, guard)
          job = this.store.read(agentId, jobId)
          if (job.status !== 'ready') break
          job.candidates.find((item) => item.index === candidate.index)!.status = 'applied'
          job = this.store.save(job)
        } catch (error) {
          job = this.store.read(agentId, jobId)
          if (job.status !== 'ready') break
          const result = job.candidates.find((item) => item.index === candidate.index)!
          try { result.status = (this.readDocument(agentId, result.path)?.revision ?? null) === result.revision ? 'satisfied' : 'conflict' } catch { result.status = 'unknown' }
          result.errorCode = codeOf(error); job = this.store.save(job); break
        }
      }
      // 已完成范围仍返回；冲突行展示当前正文，不把部分提交伪装为整笔成功。
      if (job.status !== 'ready') throw stale('任务已失效，已保存文件请在记忆页核对')
      await this.validateJob(job)
      return { job, candidates: job.candidates.filter((candidate) => candidate.status !== 'discarded').map((candidate) => ({ candidate,
        before: this.readDocument(agentId, candidate.path)?.content ?? '', after: candidate.action === 'delete' ? '' : this.store.proposal(agentId, jobId, candidate.index) })) }
    })
  }

  /** 按任务版本取消；迟到模型结果不能重新发布，已保存文件独立保留。 */
  cancel(agentId: string, jobId: string, expectedRevision: string): Promise<CurationJobSummary> {
    return this.exclusive(agentId, async () => {
      const job = this.expectedJob(agentId, jobId, expectedRevision)
      if (!['queued', 'generating', 'ready'].includes(job.status)) return curationSummary(job)
      if (this.active?.jobId === jobId) this.active.abort.abort()
      job.status = 'cancelled'; const saved = this.store.save(job); this.store.clearProposals(saved)
      return curationSummary(saved)
    })
  }

  /** 丢弃未接受内容和内部候选，不删除已审核的正式 Markdown。 */
  discard(agentId: string, jobId: string, expectedRevision: string): Promise<CurationJobSummary> {
    return this.exclusive(agentId, async () => {
      const job = this.expectedJob(agentId, jobId, expectedRevision)
      if (['queued', 'generating'].includes(job.status)) throw documentError('MEMORY_CURATION_BUSY', '请先取消生成')
      for (const candidate of job.candidates) if (!['applied', 'satisfied'].includes(candidate.status)) candidate.status = 'discarded'
      job.status = 'cancelled'
      const saved = this.store.save(job); this.store.clearProposals(saved)
      return curationSummary(saved)
    })
  }

  /** 显式放弃旧输入边界，从现在建立起点；不会从损坏状态回扫旧资料。 */
  rebaseline(agentId: string) {
    return this.exclusive(agentId, async () => { await this.control.rebaseline(agentId); return this.control.summary(agentId) })
  }

  /** 停机先停止认领和取消模型，最终等待物理调用与所有管理文件操作退出。 */
  beginDrain(): void { this.draining = true; this.active?.abort.abort() }
  async stop(): Promise<void> { this.beginDrain(); await this.active?.promise; await Promise.all([...this.queues.values()].map((task) => task.catch(() => {}))) }

  /** 分钟维护：有限回收、重启恢复与来源失效检查，不删除正式记忆文件。 */
  async maintain(agentId: string, recover = false): Promise<number> {
    return this.exclusive(agentId, async () => {
      let count = 0
      for (let job of this.store.list(agentId)) {
        if (count++ >= 20 || this.draining) break
        if (Date.parse(job.expiresAt) <= Date.now()) { if (this.active?.jobId === job.id) this.active.abort.abort(); this.store.remove(job); continue }
        if (recover && job.status === 'generating') { job.status = 'interrupted'; job.errorCode = 'GATEWAY_RESTARTED'; job = this.store.save(job) }
        if (recover && job.candidates.some((candidate) => candidate.status === 'applying')) {
          for (const candidate of job.candidates) if (candidate.status === 'applying') {
            const actual = this.readDocument(agentId, candidate.path)?.revision ?? null
            candidate.status = actual === candidate.revision ? 'satisfied' : actual === candidate.expectedRevision ? 'pending' : 'conflict'
          }
          job = this.store.save(job)
          // 恢复自身审核造成的指纹变化；只允许已知意图对应目标变化。
          const control = this.store.readControl(agentId)
          if (control && job.candidates.every((candidate) => candidate.status !== 'conflict')) {
            for (const candidate of job.candidates) if (candidate.status === 'satisfied') {
              if (candidate.revision) control.files[candidate.path] = candidate.revision; else delete control.files[candidate.path]
            }
            control.files = sorted(control.files); this.store.saveControl(control)
          }
        }
        if (job.automatic && ['ready', 'no_changes'].includes(job.status)) this.consume(job)
        if (['queued', 'ready'].includes(job.status)) {
          try { await this.validateJob(job) } catch (error) { this.markStale(job, codeOf(error)) }
        }
      }
      return count
    })
  }

  /** 全局仅认领一个生成任务；不在模型等待期间持有文件临界区。 */
  async generateNext(agentId: string): Promise<void> {
    if (this.draining || this.active) return
    this.updateAdmission()
    const job = this.store.list(agentId).find((item) => item.status === 'queued')
    if (!job) return
    const abort = new AbortController()
    const active = { agentId, jobId: job.id, abort, promise: Promise.resolve() }
    this.active = active
    active.promise = this.generate(job, abort.signal).finally(() => { if (this.active === active) this.active = null })
    await active.promise
  }

  /** hourly 只采集起点后的本地新增 user；失败/中断不自动重试。 */
  async automatic(agentId: string): Promise<void> {
    if (this.draining || this.active) return
    if (this.agents.get(agentId)?.executionMode === 'sandbox') return
    await this.exclusive(agentId, async () => {
      const info = await this.memory.getInfo(agentId)
      const control = await this.control.verify(agentId)
      if (control.lastAutomaticAt && Date.now() - Date.parse(control.lastAutomaticAt) < 3_600_000) return
      if ((await this.sessions.listActiveRuns()).some((run) => run.agentId === agentId)) return
      if (this.store.list(agentId).some((job) => job.automatic && job.baselineFingerprint === control.baselineFingerprint && (
        ['queued', 'generating', 'failed', 'interrupted', 'cancelled'].includes(job.status) && Object.entries(job.automaticThrough ?? {}).some(([id, recordId]) => BigInt(recordId) > BigInt(control.consumed[id] ?? '0')) ||
        job.candidates.some((candidate) => ['pending', 'applying', 'unknown', 'conflict'].includes(candidate.status))))) return
      const date = localDate(new Date().toISOString(), info.timeZone)
      if (control.callsDate !== date) { control.callsDate = date; control.dailyCalls = 0 }
      if (control.dailyCalls >= CURATION_LIMITS.automaticDailyCalls) return
      await this.createJob(agentId, { requestId: `auto-${Date.now()}`, mode: 'record' }, true)
    })
  }

  private async createJob(agentId: string, input: CreateCurationInput, automatic: boolean): Promise<CurationJobSummary | null> {
    if (this.draining) throw documentError('MEMORY_CURATION_UNAVAILABLE', '服务正在退出')
    const digest = hashDocument(JSON.stringify(input))
    const jobs = this.store.list(agentId), duplicate = jobs.find((job) => job.requestId === input.requestId)
    if (duplicate) { if (duplicate.requestDigest !== digest) throw documentError('MEMORY_VERSION_CONFLICT', 'requestId 已用于其他输入'); return curationSummary(duplicate) }
    if (input.mode !== 'forget' && jobs.some((job) => ['queued', 'generating'].includes(job.status))) throw documentError('MEMORY_CURATION_BUSY', '这个 Agent 已有生成任务')
    const info = await this.memory.getInfo(agentId)
    // 遗忘先阻断此前的生产输入和所有旧候选，审核自身保存仍只更新文件哈希。
    if (input.mode === 'forget') await this.control.rebaseline(agentId)
    if (!this.store.readControl(agentId)) {
      if (resolveDocumentPath(this.store.root(agentId), '.memory-maintenance')) throw documentError('MEMORY_CURATION_PAUSED', '控制文件缺失，请显式从现在继续')
      await this.control.rebaseline(agentId)
    }
    const control = await this.control.verify(agentId)
    const agent = this.agents.get(agentId)
    const fingerprint = agent && this.models.getModelConfigFingerprint(agent.modelId)
    if (!agent || !fingerprint) throw documentError('MODEL_NOT_FOUND', 'Agent 模型未配置')
    const collection = input.mode === 'record' ? await this.collect(agentId, input, automatic, info.timeZone) : { rows: [], through: {}, incomplete: false, excluded: 0 }
    if (automatic) { control.lastSkippedMessages = collection.excluded; this.store.saveControl(control) }
    if (automatic && !collection.rows.length) {
      for (const [sessionId, recordId] of Object.entries(collection.through)) control.consumed[sessionId] = (BigInt(control.consumed[sessionId] ?? '0') > BigInt(recordId) ? control.consumed[sessionId]! : recordId)
      control.lastAutomaticAt = new Date().toISOString(); this.store.saveControl(control); return null
    }
    let paths = input.paths ?? (input.mode === 'forget' ? (await this.memory.listDocuments(agentId)).map((document) => document.path) : ['MEMORY.md'])
    if (input.mode === 'forget' && input.query) paths = paths.filter((path) => this.readDocument(agentId, path)?.content.toLowerCase().includes(input.query!.toLowerCase()))
    if (input.mode === 'record') paths = [...new Set([...paths, ...collection.rows.map((row) => `memory/${localDate(row.createdAt, info.timeZone)}.md`)])]
    if (paths.length > 5) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', `发现 ${paths.length} 个目标，请选择最多 5 个文件分批处理`)
    if (input.mode === 'refine') paths = [...new Set([...paths, `memory/archive/${localDate(new Date().toISOString(), info.timeZone)}-${input.requestId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)}.md`])]
    if (paths.length > 5) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '归档和原文件合计最多 5 个')
    paths = paths.map(canonicalMemoryPath)
    const sources = collection.rows.map((row) => ({ sourceRef: reference(agentId, row), createdAt: row.createdAt, role: row.role }))
    const now = new Date().toISOString()
    const job = this.store.create({ version: 1, agentId, requestId: input.requestId, requestDigest: digest, input, automatic,
      createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + CURATION_LIMITS.retentionDays * 86_400_000).toISOString(), timeZone: info.timeZone,
      status: sources.length || input.mode !== 'record' ? 'queued' : 'no_changes', baselineFingerprint: control.baselineFingerprint,
      modelId: agent.modelId, modelConfigFingerprint: fingerprint, inputDocuments: paths.map((path) => ({ path, revision: this.readDocument(agentId, path)?.revision ?? null })),
      sources, coverage: { messages: collection.rows.length, bytes: collection.rows.reduce((sum, row) => sum + row.bytes, 0), incomplete: collection.incomplete, excluded: collection.excluded },
      candidates: [], usage: null, ...(automatic ? { automaticThrough: collection.through } : {}) })
    if (job.status === 'no_changes' && automatic) this.consume(job)
    return curationSummary(job)
  }

  /** 手工召回保留覆盖不足；后台按每 Session recordId 前缀消费，绝不跳过尚未选入的输入。 */
  private async collect(agentId: string, input: CreateCurationInput, automatic: boolean, timeZone: string) {
    const control = this.store.readControl(agentId)!
    const rows: HistoryMessage[] = [], through: Record<string, string> = {}
    let excluded = 0, incomplete = false
    if (automatic) {
      const batch = await this.history.historyNewUsers({ agentId, after: { ...control.baseline.sessions, ...control.consumed },
        excludedRunIds: control.baseline.excludedRunIds, limit: 500, maxBytes: HISTORY_LIMITS.bytes })
      const dates = new Set<string>(); let bytes = 0
      incomplete = batch.length === 500
      for (const row of batch) {
        if (row.deferred) { incomplete = true; break }
        if (row.content === null || !validExecution(row) || Date.parse(row.createdAt) < Date.now() - 7 * 86_400_000) {
          excluded++; through[row.sessionId] = row.recordId; continue
        }
        const date = localDate(row.createdAt, timeZone)
        const size = Buffer.byteLength(JSON.stringify({ sourceRef: reference(agentId, row), content: row.content, createdAt: row.createdAt, role: row.role }), 'utf8')
        if (bytes + size > 24 * 1024 || !dates.has(date) && dates.size >= 4) {
          if (!rows.length) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '单条新增输入超过整理预算，请显式选择来源')
          incomplete = true; break
        }
        rows.push(row); bytes += size; dates.add(date); through[row.sessionId] = row.recordId
      }
      return { rows, through, incomplete, excluded }
    }
    let position: { createdAt: string; sessionId: string } | undefined
    let scanned = 0, bytes = 0
    scan: for (let sessions = 0; sessions < 100; sessions++) {
      const [session] = await this.history.historySessions({ agentId, sessionId: input.sessionId, after: position, limit: 1 })
      if (!session) break
      let beforeId: string | undefined
      while (scanned < 500) {
        const batch = await this.history.historyMessages({ sessionId: session.id, beforeId, limit: Math.min(200, 500 - scanned), maxBytes: HISTORY_LIMITS.bytes - bytes })
        if (!batch.length) break
        for (const row of batch) {
          if (row.deferred) { incomplete = true; break scan }
          if (row.content !== null) bytes += row.bytes
          scanned++; beforeId = row.recordId
          if (row.content === null || !validExecution(row)) { excluded++; continue }
          if (input.from && row.createdAt < input.from || input.to && row.createdAt >= input.to || input.query && !row.content.toLowerCase().includes(input.query.toLowerCase())) continue
          rows.push(row)
        }
      }
      if (scanned >= 500) { incomplete = true; break }
      position = { createdAt: session.createdAt, sessionId: session.id }
      if (input.sessionId) break
      if (sessions === 99) incomplete = true
    }
    return { rows: rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (BigInt(a.recordId) < BigInt(b.recordId) ? -1 : BigInt(a.recordId) > BigInt(b.recordId) ? 1 : 0)), through, incomplete, excluded }
  }

  private async generate(initial: CurationJob, signal: AbortSignal): Promise<void> {
    let job = initial
    try {
      await this.validateJob(job)
      const documents = job.inputDocuments.flatMap((document) => { const actual = this.readDocument(job.agentId, document.path); return actual ? [actual] : [] })
      const sources: CurationGenerationInput['sources'] = []
      for (const source of job.sources) { const row = await this.source(job.agentId, source.sourceRef); sources.push({ ...source, content: row.content! }) }
      const input: CurationGenerationInput = { mode: job.input.mode, query: job.input.query, modelId: job.modelId, modelConfigFingerprint: job.modelConfigFingerprint,
        timeZone: job.timeZone, documents, targets: job.inputDocuments.map((document) => document.path), sources, incomplete: job.coverage.incomplete }
      if (Buffer.byteLength(JSON.stringify(input), 'utf8') > CURATION_LIMITS.inputBytes) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '完整输入超出 64 KiB，请缩小整理范围')
      if (job.automatic) {
        const control = this.store.readControl(job.agentId)!
        const date = localDate(new Date().toISOString(), job.timeZone)
        if (control.callsDate !== date) { control.callsDate = date; control.dailyCalls = 0 }
        if (control.dailyCalls >= CURATION_LIMITS.automaticDailyCalls) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '今日自动调用额度已用完')
        control.dailyCalls++; control.lastAutomaticAt = new Date().toISOString(); this.store.saveControl(control)
      }
      job.status = 'generating'; job = this.store.save(job)
      const result = await this.generator.generate(input, signal)
      const current = this.store.read(job.agentId, job.id)
      if (signal.aborted || current.status !== 'generating' || current.revision !== job.revision) return
      await this.validateJob(job)
      if (!Array.isArray(result.changes) || result.changes.length > CURATION_LIMITS.candidates) throw documentError('MODEL_INVALID_RESPONSE', '候选数量非法')
      const allowedRefs = new Set([...job.sources.map((source) => source.sourceRef), ...documents.flatMap((doc) => doc.content.match(/keiko-history:v1:[\w-]+/g) ?? [])])
      const seen = new Set<string>(); let outputBytes = 0
      for (const [index, change] of result.changes.entries()) {
        if (!change || !['write', 'delete'].includes(change.action) || typeof change.content !== 'string' || typeof change.reason !== 'string' || !Array.isArray(change.references) || change.references.some((ref) => typeof ref !== 'string') || change.action === 'delete' && job.input.mode !== 'forget') throw documentError('MODEL_INVALID_RESPONSE', '候选结构非法')
        const path = canonicalMemoryPath(change.path)
        if (seen.has(path) || !input.targets.includes(path)) throw documentError('MODEL_INVALID_RESPONSE', '候选目标重复或越界')
        seen.add(path)
        if (change.action === 'write') {
          const missing = change.references.filter((ref) => !change.content.includes(ref))
          if (missing.length) change.content += `\n\n依据：${missing.join('\n')}\n`
          if (path.startsWith('memory/archive/') && !/^状态[：:]\s*(已取代|已失效|historical)/mu.test(change.content)) change.content = `状态：historical\n\n${change.content}`
        }
        outputBytes += Buffer.byteLength(change.content, 'utf8')
        if (outputBytes > CURATION_LIMITS.outputBytes || change.references.some((ref) => !allowedRefs.has(ref)) ||
          (change.content.match(/keiko-history:v1:[\w-]+/g) ?? []).some((ref) => !allowedRefs.has(ref))) throw documentError('MODEL_INVALID_RESPONSE', '候选正文超限或包含未知来源')
        if (job.input.mode === 'record' && !change.references.length) throw documentError('MODEL_INVALID_RESPONSE', '历史整理候选必须带可核对来源')
        if (job.input.mode === 'forget' && path.startsWith('memory/archive/') && !documents.some((doc) => doc.path === path)) throw documentError('MODEL_INVALID_RESPONSE', '遗忘不能生成归档备份')
        checkFileBudget(path, change.content)
        if (change.action === 'write') this.store.saveProposal(job.agentId, job.id, index, change.content)
        job.candidates.push({ index, path, action: change.action, expectedRevision: job.inputDocuments.find((doc) => doc.path === path)!.revision,
          revision: change.action === 'delete' ? null : hashDocument(change.content), reason: change.reason, references: change.references, status: 'pending' })
      }
      await this.validateJob(job)
      if (this.store.read(job.agentId, job.id).revision !== job.revision || signal.aborted) return
      job.status = job.candidates.length ? 'ready' : 'no_changes'; job.usage = result.usage; job = this.store.save(job)
      if (job.automatic) this.consume(job)
    } catch (error) {
      let current: CurationJob
      try { current = this.store.read(job.agentId, job.id) } catch { return }
      if (!['queued', 'generating'].includes(current.status)) return
      current.status = signal.aborted ? 'cancelled' : 'failed'; current.errorCode = codeOf(error)
      const saved = this.store.save(current); this.store.clearProposals(saved)
    }
  }

  /** 文件队列内由 guard 指明边界，仅校验同步文件和历史，避免通过 memory 端口重入同一队列。 */
  private async validateJob(job: CurationJob, insideFileQueue = false): Promise<void> {
    if (Date.parse(job.expiresAt) <= Date.now() || ['stale', 'cancelled'].includes(job.status)) throw stale('任务过期或已失效')
    if (!insideFileQueue) await this.control.verify(job.agentId)
    const control = this.store.readControl(job.agentId)
    if (!control || control.state !== 'ready' || control.baselineFingerprint !== job.baselineFingerprint) throw stale('来源起点已变化')
    const agent = this.agents.get(job.agentId)
    if (!agent || agent.modelId !== job.modelId || this.models.getModelConfigFingerprint(job.modelId) !== job.modelConfigFingerprint) throw documentError('RUN_DEPENDENCY_CHANGED', '模型配置已变化')
    for (const input of job.inputDocuments) {
      const saved = job.candidates.find((candidate) => candidate.path === input.path && ['applied', 'satisfied'].includes(candidate.status))
      if ((this.readDocument(job.agentId, input.path)?.revision ?? null) !== (saved ? saved.revision : input.revision)) throw stale('整理输入文件已变化')
    }
    for (const source of job.sources) await this.source(job.agentId, source.sourceRef)
    if (!insideFileQueue) await this.control.verify(job.agentId)
  }

  private async source(agentId: string, sourceRef: string): Promise<HistoryMessage> {
    const ref = decodeReference(sourceRef)
    if (ref.agentId !== agentId) throw stale('历史来源不可用')
    const row = await this.history.historyMessage(agentId, ref.sessionId, ref.messageId)
    if (!row || row.content === null || !validExecution(row) || row.runId !== ref.runId || row.recordId !== ref.recordId || hashDocument(row.content) !== ref.revision) throw stale('历史来源失效或发生变化')
    return row
  }
  private readDocument(agentId: string, path: string): MemoryDocument | undefined {
    const relative = canonicalMemoryPath(path), target = resolveDocumentPath(this.store.root(agentId), relative)
    if (!target) return undefined
    const file = readDocumentFile(target, relative === 'MEMORY.md' ? MEMORY_LIMITS.summaryBytes : RESIDENT_MEMORY_PATHS.includes(relative as typeof RESIDENT_MEMORY_PATHS[number]) ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.detailBytes)
    return { agentId, path: relative, resident: RESIDENT_MEMORY_PATHS.includes(relative as typeof RESIDENT_MEMORY_PATHS[number]), ...file }
  }
  private consume(job: CurationJob): void {
    const control = this.store.readControl(job.agentId)
    if (!control || control.state !== 'ready' || control.baselineFingerprint !== job.baselineFingerprint) return
    for (const [sessionId, recordId] of Object.entries(job.automaticThrough ?? {})) control.consumed[sessionId] = (BigInt(control.consumed[sessionId] ?? '0') > BigInt(recordId) ? control.consumed[sessionId]! : recordId)
    // 空批次也记录检查时间，避免每分钟反复扫描。
    if (!control.lastAutomaticAt || job.updatedAt > control.lastAutomaticAt) control.lastAutomaticAt = job.updatedAt
    if (Object.keys(control.consumed).length > 10000) {
      control.state = 'paused'; control.reason = 'MEMORY_CURATION_CAPACITY_EXCEEDED'
      control.consumed = { ...this.store.readControl(job.agentId)!.consumed }; this.store.saveControl(control)
      throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '消费进度超过 10000 个会话，请从现在重新建立起点')
    }
    this.store.saveControl(control)
  }
  private expectedJob(agentId: string, jobId: string, revision: string): CurationJob {
    const job = this.store.read(agentId, jobId)
    if (typeof revision !== 'string' || job.revision !== revision) throw documentError('MEMORY_VERSION_CONFLICT', '任务版本已变化，请刷新')
    return job
  }
  private invalidate(agentId: string, except?: string): void {
    const jobs = this.store.list(agentId)
    if (this.active?.agentId === agentId && this.active.jobId !== except) this.active.abort.abort()
    for (const job of jobs) if (job.id !== except && ['queued', 'generating', 'ready'].includes(job.status)) this.markStale(job, 'MEMORY_SOURCE_CHANGED')
  }
  private markStale(job: CurationJob, reason: string): void {
    const current = this.store.read(job.agentId, job.id)
    if (!['queued', 'generating', 'ready'].includes(current.status)) return
    current.status = 'stale'; current.errorCode = reason; const saved = this.store.save(current); this.store.clearProposals(saved)
    if (this.active?.jobId === job.id) this.active.abort.abort()
  }
  private exclusive<T>(agentId: string, action: () => Promise<T>): Promise<T> {
    try { this.updateAdmission(); this.agentAdmission(agentId) } catch (error) { return Promise.reject(error) }
    const previous = this.queues.get(agentId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(() => { this.agentAdmission(agentId); return action() }); this.queues.set(agentId, next)
    void next.finally(() => { if (this.queues.get(agentId) === next) this.queues.delete(agentId) }).catch(() => {})
    return next
  }
}
function reference(agentId: string, row: HistoryMessage): string { return encodeReference({ version: 1, agentId, sessionId: row.sessionId, runId: row.runId, messageId: row.id, recordId: row.recordId, revision: hashDocument(row.content!) }) }
function validExecution(row: HistoryMessage): boolean { try { assertRunExecutionSnapshot(row.execution!); return true } catch { return false } }
function sorted(value: Record<string, string>): Record<string, string> { return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) }
/** 固化日期由宿主 IANA 时区计算，不依赖模型猜测。 */
export function localDate(timestamp: string, timeZone: string): string { return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp)) }
function checkFileBudget(path: string, content: string): void {
  const limit = path === 'MEMORY.md' ? MEMORY_LIMITS.summaryBytes : RESIDENT_MEMORY_PATHS.includes(path as typeof RESIDENT_MEMORY_PATHS[number]) ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.detailBytes
  if (Buffer.byteLength(content, 'utf8') > limit) throw documentError('MEMORY_CAPACITY_EXCEEDED', '候选超过目标文件容量')
}
function validateInput(input: CreateCurationInput): CreateCurationInput {
  if (!input || typeof input.requestId !== 'string' || !/^[\w-]{1,80}$/.test(input.requestId) || !['record', 'refine', 'forget'].includes(input.mode)) throw documentError('INVALID_ARGUMENTS', '整理请求 ID 或类型非法')
  for (const key of ['sessionId', 'from', 'to', 'query'] as const) if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key]!.trim() || input[key]!.length > 512)) throw documentError('INVALID_ARGUMENTS', '整理筛选非法')
  for (const key of ['from', 'to'] as const) if (input[key] && !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(input[key]!) || input[key] && !Number.isFinite(Date.parse(input[key]!))) throw documentError('INVALID_ARGUMENTS', '整理日期须为 ISO 日期或时间')
  if (input.from && input.to && Date.parse(input.from) >= Date.parse(input.to)) throw documentError('INVALID_ARGUMENTS', '日期范围非法')
  if (input.mode === 'forget' && !input.query?.trim()) throw documentError('INVALID_ARGUMENTS', '遗忘须明确要移除的内容')
  if (input.paths !== undefined && (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > 5)) throw documentError('INVALID_ARGUMENTS', '请选择 1–5 个文件')
  return { requestId: input.requestId, mode: input.mode, ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.from ? { from: new Date(input.from).toISOString() } : {}), ...(input.to ? { to: new Date(input.to).toISOString() } : {}),
    ...(input.query ? { query: input.query.trim() } : {}), ...(input.paths ? { paths: [...new Set(input.paths.map(canonicalMemoryPath))].sort() } : {}) }
}
function stale(message: string): Error { return documentError('MEMORY_CURATION_STALE', message) }
function codeOf(error: unknown): string { return (error as { code?: string })?.code ?? 'MEMORY_CURATION_UNAVAILABLE' }
