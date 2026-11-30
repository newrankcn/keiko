import type { AgentMemoryPort, CurationControl, CurationControlSummary, HistoryStoragePort, MemoryDocumentSummary, MemoryMutationObserver, MemoryOperationGuard } from '@keiko/protocol'
import { documentError, hashDocument, resolveDocumentPath } from './agent-document-files.js'
import type { MemoryCurationStore } from './memory-curation-store.js'

/** 来源起点和文件指纹；未知编辑先暂停，绝不从旧历史猜测恢复。 */
export class MemoryCurationControl implements MemoryMutationObserver {
  constructor(private readonly memory: AgentMemoryPort, private readonly history: HistoryStoragePort,
    private readonly store: MemoryCurationStore, private readonly invalidate: (agentId: string, exceptJobId?: string) => void) {}

  summary(agentId: string): CurationControlSummary {
    try {
      const value = this.store.readControl(agentId)
      return value ? { initialized: true, state: value.state, reason: value.reason, dailyCalls: value.dailyCalls, lastAutomaticAt: value.lastAutomaticAt, lastSkippedMessages: value.lastSkippedMessages } :
        { initialized: false, state: 'uninitialized', dailyCalls: 0, lastAutomaticAt: null }
    } catch { return { initialized: true, state: 'paused', reason: 'MEMORY_CURATION_UNAVAILABLE', dailyCalls: 0, lastAutomaticAt: null } }
  }

  async rebaseline(agentId: string): Promise<CurationControl> {
    this.invalidate(agentId)
    const documents = await this.memory.listDocuments(agentId)
    const value = await this.capture(agentId, documents)
    await this.verify(agentId)
    return value
  }

  async verify(agentId: string): Promise<CurationControl> {
    const value = this.store.readControl(agentId)
    if (!value || value.state !== 'ready') throw documentError('MEMORY_CURATION_PAUSED', '请从现在重新建立整理起点')
    let documents: MemoryDocumentSummary[]
    try { documents = await this.memory.listDocuments(agentId) } catch (error) {
      value.state = 'paused'; value.reason = 'MEMORY_CURATION_CAPACITY_EXCEEDED'; this.store.saveControl(value); this.invalidate(agentId); throw error
    }
    const current = this.store.readControl(agentId)
    if (!current || current.state !== 'ready' || current.baselineFingerprint !== value.baselineFingerprint) throw documentError('MEMORY_CURATION_PAUSED', '来源起点在核对期间发生变化')
    if (hashDocument(JSON.stringify(fileRevisions(documents))) !== hashDocument(JSON.stringify(current.files))) {
      current.state = 'paused'; current.reason = 'MEMORY_SOURCE_CHANGED'; this.store.saveControl(current); this.invalidate(agentId)
      throw documentError('MEMORY_CURATION_PAUSED', '源文件发生外部编辑，旧草稿已失效')
    }
    return current
  }

  async before(agentId: string, documents: readonly MemoryDocumentSummary[], guard?: MemoryOperationGuard): Promise<void> {
    const value = this.store.readControl(agentId)
    if (!value) return
    if (guard?.maintenanceJobId) {
      if (value.state !== 'ready' || hashDocument(JSON.stringify(fileRevisions(documents))) !== hashDocument(JSON.stringify(value.files))) {
        value.state = 'paused'; value.reason = 'MEMORY_SOURCE_CHANGED'; this.store.saveControl(value); this.invalidate(agentId)
        throw documentError('MEMORY_CURATION_PAUSED', '源文件已变化，不能应用草稿')
      }
      return
    }
    value.state = 'needs_rebaseline'; value.reason = 'MEMORY_EDITED'; this.store.saveControl(value); this.invalidate(agentId)
  }

  async after(agentId: string, documents: readonly MemoryDocumentSummary[], guard?: MemoryOperationGuard): Promise<void> {
    const value = this.store.readControl(agentId)
    if (!value) return
    if (guard?.maintenanceJobId) { value.files = fileRevisions(documents); this.store.saveControl(value); return }
    await this.capture(agentId, documents)
  }

  /** 只在首次初始化时建立现在的起点；已有暂停或损坏状态不能从旧资料猜测恢复。 */
  async initialize(agentId: string, documents: readonly MemoryDocumentSummary[]): Promise<void> {
    const value = this.store.readControl(agentId)
    if (value) return
    // 此钩子位于文件队列内；不能通过 memory 再次读取文件而重入同一锁。
    if (resolveDocumentPath(this.store.root(agentId), '.memory-maintenance')) { this.invalidate(agentId); throw documentError('MEMORY_CURATION_PAUSED', '控制文件缺失，请从现在继续') }
    await this.capture(agentId, documents)
  }

  private async capture(agentId: string, documents: readonly MemoryDocumentSummary[]): Promise<CurationControl> {
    let previous: CurationControl | undefined
    try { previous = this.store.readControl(agentId) } catch { /* 显式重建可替换损坏控制，绝不回扫旧输入。 */ }
    this.invalidate(agentId)
    const baseline = await this.history.captureHistoryBaseline(agentId)
    const value: CurationControl = { version: 1, agentId, state: 'ready', baseline,
      baselineFingerprint: hashDocument(JSON.stringify({ baseline, establishedAt: new Date().toISOString() })), consumed: { ...baseline.sessions },
      files: fileRevisions(documents), callsDate: previous?.callsDate ?? '', dailyCalls: previous?.dailyCalls ?? 0, lastAutomaticAt: previous?.lastAutomaticAt ?? null }
    this.store.saveControl(value)
    return value
  }
}

function fileRevisions(documents: readonly MemoryDocumentSummary[]): Record<string, string> {
  return Object.fromEntries([...documents].sort((a, b) => a.path.localeCompare(b.path)).map((doc) => [doc.path, doc.revision]))
}
