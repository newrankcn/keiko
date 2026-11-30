import fs from 'node:fs'
import crypto from 'node:crypto'
import type { AgentCatalog, CurationControl, CurationJob, CurationJobSummary } from '@keiko/protocol'
import { CURATION_LIMITS, normalizeAgentId } from '@keiko/protocol'
import { deleteDocumentFile, documentError, hashDocument, readDocumentFile, replaceDocumentFile, resolveAgentDocumentDirectory, resolveDocumentPath } from './agent-document-files.js'

const ROOT = '.memory-maintenance'

/** 有限任务和控制文件；不复制原始历史，候选不参与正式记忆发现。 */
export class MemoryCurationStore {
  constructor(private readonly agentsPath: string, private readonly agents: AgentCatalog) {}

  /** 固定 Agent 内部根目录，不接受模型给出的磁盘目录。 */
  root(agentId: string): string {
    const id = normalizeAgentId(agentId)
    if (!this.agents.has(id)) throw documentError('AGENT_NOT_FOUND', 'Agent 不存在')
    return resolveAgentDocumentDirectory(this.agentsPath, id)
  }

  /** 缺失返回 undefined，损坏或超限报不可用；调用方不得从头重学。 */
  readControl(agentId: string): CurationControl | undefined {
    const root = this.root(agentId)
    const target = resolveDocumentPath(root, `${ROOT}/control.json`)
    if (!target) return undefined
    const value = parseJson<CurationControl>(readDocumentFile(target, CURATION_LIMITS.controlBytes).content)
    if (value.version !== 1 || value.agentId !== agentId || !['ready', 'paused', 'needs_rebaseline'].includes(value.state) ||
      !value.baseline || !value.baseline.sessions || !Array.isArray(value.baseline.excludedRunIds) ||
      !revisions(value.files) || !sequences(value.consumed) || !sequences(value.baseline.sessions) || !value.baseline.excludedRunIds.every((id) => typeof id === 'string') || value.baseline.excludedRunIds.length > 10000 || !revision(value.baselineFingerprint) ||
      typeof value.callsDate !== 'string' || !Number.isSafeInteger(value.dailyCalls) || value.dailyCalls < 0 || value.dailyCalls > CURATION_LIMITS.automaticDailyCalls ||
      value.lastAutomaticAt !== null && !timestamp(value.lastAutomaticAt)) {
      throw documentError('MEMORY_CURATION_UNAVAILABLE', '整理控制状态损坏，请从现在重新建立起点')
    }
    return value
  }

  /** 整体原子替换控制文件，单文件容量不足整笔拒绝。 */
  saveControl(value: CurationControl): void {
    this.replaceJson(value.agentId, `${ROOT}/control.json`, value)
  }

  /** 至多 20 个任务事实，不预载候选正文，非法目录/任务使维护暂停。 */
  list(agentId: string): CurationJob[] {
    const root = this.root(agentId)
    const directory = resolveDocumentPath(root, `${ROOT}/jobs`)
    if (!directory) return []
    if (!fs.lstatSync(directory).isDirectory()) throw documentError('MEMORY_CURATION_UNAVAILABLE', '任务目录类型非法')
    const names = fs.readdirSync(directory).filter((name) => /^cur_[a-f0-9-]{36}$/.test(name))
    if (names.length > CURATION_LIMITS.jobs) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '整理任务数量超限')
    return names.map((id) => this.read(agentId, id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  }

  /** 读取实际任务文件及 SHA-256 revision，解析失败不猜测恢复状态。 */
  read(agentId: string, id: string): CurationJob {
    const relative = this.jobPath(id, 'task.json')
    const target = resolveDocumentPath(this.root(agentId), relative)
    if (!target) throw documentError('MEMORY_CURATION_NOT_FOUND', '整理任务不存在')
    const file = readDocumentFile(target, CURATION_LIMITS.controlBytes)
    const job = parseJson<CurationJob>(file.content)
    if (job.version !== 1 || job.id !== id || job.agentId !== agentId || !Array.isArray(job.sources) ||
      !Array.isArray(job.candidates) || !Array.isArray(job.inputDocuments) || !job.coverage || !job.input ||
      !['queued', 'generating', 'ready', 'no_changes', 'failed', 'cancelled', 'interrupted', 'stale'].includes(job.status) ||
      job.automaticThrough !== undefined && !sequences(job.automaticThrough) ||
      !timestamp(job.expiresAt) || !timestamp(job.createdAt) || !timestamp(job.updatedAt) || !revision(job.baselineFingerprint) || !revision(job.requestDigest) ||
      typeof job.modelId !== 'string' || typeof job.modelConfigFingerprint !== 'string' || typeof job.timeZone !== 'string' || typeof job.automatic !== 'boolean' ||
      job.sources.length > 500 || job.inputDocuments.length > 5 || job.candidates.length > CURATION_LIMITS.candidates ||
      job.inputDocuments.some((doc) => typeof doc?.path !== 'string' || doc.revision !== null && !revision(doc.revision)) ||
      job.sources.some((source) => !source || typeof source.sourceRef !== 'string' || source.sourceRef.length > 2048 || !timestamp(source.createdAt) || !['user', 'assistant'].includes(source.role)) ||
      job.candidates.some((candidate) => !candidate || typeof candidate.path !== 'string' || !Number.isInteger(candidate.index) || candidate.index < 0 || candidate.index >= 5 || !['write', 'delete'].includes(candidate.action) ||
        !['pending', 'applying', 'applied', 'satisfied', 'discarded', 'conflict', 'unknown'].includes(candidate.status) || !Array.isArray(candidate.references) || candidate.references.some((ref) => typeof ref !== 'string') ||
        candidate.expectedRevision !== null && !revision(candidate.expectedRevision) || candidate.revision !== null && !revision(candidate.revision))) throw documentError('MEMORY_CURATION_UNAVAILABLE', '任务文件损坏')
    return { ...job, revision: file.revision }
  }

  /** 每次保存匹配上一实际文件 revision；迟到模型不能覆盖已经取消的任务。 */
  save(job: CurationJob): CurationJob {
    const root = this.root(job.agentId), relative = this.jobPath(job.id, 'task.json')
    const target = resolveDocumentPath(root, relative)
    const current = target ? readDocumentFile(target, CURATION_LIMITS.controlBytes).revision : null
    if (current !== (job.revision || null)) throw documentError('MEMORY_VERSION_CONFLICT', '整理任务版本已变化')
    const { revision: _revision, ...record } = { ...job, updatedAt: new Date().toISOString() }
    const content = `${JSON.stringify(record, null, 2)}\n`
    if (Buffer.byteLength(content, 'utf8') > CURATION_LIMITS.controlBytes) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '任务文件超过容量')
    replaceDocumentFile(root, relative, content, current)
    return { ...record, revision: hashDocument(content) }
  }

  /** 保留期内按 requestId 与规范输入摘要去重，容量满时拒绝新任务。 */
  create(job: Omit<CurationJob, 'id' | 'revision'>): CurationJob {
    const jobs = this.list(job.agentId)
    const duplicate = jobs.find((item) => item.requestId === job.requestId)
    if (duplicate) {
      if (duplicate.requestDigest !== job.requestDigest) throw documentError('MEMORY_VERSION_CONFLICT', 'requestId 已用于其他输入')
      return duplicate
    }
    if (jobs.length >= CURATION_LIMITS.jobs) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '已有 20 个任务，请等待 7 天保留期清理后再创建')
    return this.save({ ...job, id: `cur_${crypto.randomUUID()}`, revision: '' })
  }

  /** 仅受控维护服务可读候选；候选不是长期记忆或历史缓存。 */
  proposal(agentId: string, id: string, index: number): string {
    const target = resolveDocumentPath(this.root(agentId), this.jobPath(id, this.proposalName(index)))
    if (!target) throw documentError('MEMORY_CURATION_STALE', '候选正文不存在')
    return readDocumentFile(target, CURATION_LIMITS.outputBytes).content
  }

  /** 有界完整候选原子保存，发布前仍须核对来源与任务版本。 */
  saveProposal(agentId: string, id: string, index: number, content: string): void {
    const relative = this.jobPath(id, this.proposalName(index)), root = this.root(agentId)
    if (Buffer.byteLength(content, 'utf8') > CURATION_LIMITS.outputBytes) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '候选正文超限')
    const target = resolveDocumentPath(root, relative)
    replaceDocumentFile(root, relative, content, target ? readDocumentFile(target, CURATION_LIMITS.outputBytes).revision : null)
  }

  /** 只移除固定内部候选，不碰正式记忆和原历史。 */
  clearProposals(job: CurationJob): void {
    const root = this.root(job.agentId)
    for (let index = 0; index < CURATION_LIMITS.candidates; index++) {
      const relative = this.jobPath(job.id, this.proposalName(index)), target = resolveDocumentPath(root, relative)
      if (target) deleteDocumentFile(root, relative, readDocumentFile(target, CURATION_LIMITS.outputBytes).revision)
    }
  }

  /** 保留期回收任务及候选，不删除 Markdown 中已审核保存的来源引用。 */
  remove(job: CurationJob): void {
    this.clearProposals(job)
    const root = this.root(job.agentId), relative = this.jobPath(job.id, 'task.json')
    const target = resolveDocumentPath(root, relative)
    if (target) deleteDocumentFile(root, relative, readDocumentFile(target, CURATION_LIMITS.controlBytes).revision)
    const directory = resolveDocumentPath(root, `${ROOT}/jobs/${job.id}`)
    if (directory) fs.rmdirSync(directory)
  }

  private replaceJson(agentId: string, relative: string, value: unknown): void {
    const root = this.root(agentId), target = resolveDocumentPath(root, relative)
    const current = target ? readDocumentFile(target, CURATION_LIMITS.controlBytes).revision : null
    const content = `${JSON.stringify(value, null, 2)}\n`
    if (Buffer.byteLength(content, 'utf8') > CURATION_LIMITS.controlBytes) throw documentError('MEMORY_CURATION_CAPACITY_EXCEEDED', '控制状态超限，已暂停')
    replaceDocumentFile(root, relative, content, current)
  }
  private proposalName(index: number): string {
    if (!Number.isInteger(index) || index < 0 || index >= CURATION_LIMITS.candidates) throw documentError('INVALID_ARGUMENTS', '候选序号非法')
    return `proposal-${index}.md`
  }
  private jobPath(id: string, suffix: string): string {
    if (!/^cur_[a-f0-9-]{36}$/.test(id)) throw documentError('INVALID_ARGUMENTS', '整理任务 ID 非法')
    return `${ROOT}/jobs/${id}/${suffix}`
  }
}

/** 列表只返回任务摘要，原始引用和目标版本在受控预览时按需获取。 */
export function curationSummary(job: CurationJob): CurationJobSummary {
  const { input: _input, sources: _sources, inputDocuments: _documents, ...summary } = job
  return summary
}
function parseJson<T>(content: string): T {
  try { return JSON.parse(content) as T } catch { throw documentError('MEMORY_CURATION_UNAVAILABLE', '维护文件不是有效 JSON') }
}

function revision(value: unknown): boolean { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) }
function timestamp(value: unknown): boolean { return typeof value === 'string' && Number.isFinite(Date.parse(value)) }
function sequences(value: unknown): boolean { return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 10000 && Object.values(value).every((seq) => typeof seq === 'string' && /^(0|[1-9][0-9]*)$/.test(seq) && BigInt(seq) <= 9223372036854775807n) }
function revisions(value: unknown): boolean { return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 1000 && Object.values(value).every(revision) }
