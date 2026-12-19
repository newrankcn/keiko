import {
  parseSessionKey,
  type ChannelMessageStore,
  type ClaimedSessionInput,
  type ConversationContentPort, type Session, type SessionInputRuntimePort,
  type SessionInputRecord, type SessionInputSnapshot, type SubmitSessionInput, type TaskRuntime,
} from '@keiko/protocol'
import type { AgentStoreManager } from './database/agent-store-manager.js'
import type { StorageFacade } from './database/storage-facade.js'
import type { StorageCoordinator } from './database/storage-coordinator.js'
import { SqliteSessionInputs } from './database/sqlite-session-inputs.js'
import { updateChannelMessages } from './database/sqlite-channel-messages.js'
import {
  appendSessionInputText,
  isMergeableSessionInput,
  isSessionInputControl,
  isSessionInputDebounceElapsed,
  isWithinSessionInputDebounceWindow,
} from './session-input-debounce.js'

/** 只调度受信输入，不接管 Pi 推理；所有写入与原有实体操作共用存储准入。 */
export class SessionInputService implements SessionInputRuntimePort {
  private started = false
  private closing = false
  private readonly driving = new Map<string, Promise<void>>()
  private readonly again = new Set<string>()
  private readonly subscriptions: Array<() => void> = []
  private readonly watched = new Map<string, Set<string>>()
  private nextCapacityAgentIndex = 0
  private debounceTimer?: NodeJS.Timeout

  constructor(private readonly databases: AgentStoreManager, private readonly store: StorageFacade,
    private readonly coordinator: StorageCoordinator, private readonly content: ConversationContentPort,
    private readonly runtime: () => TaskRuntime,
    private readonly isRunActive: (sessionId: string) => boolean,
    private readonly onError: (error: unknown) => void,
    private readonly channelMessages?: Pick<ChannelMessageStore, 'failBeforeRun'>) {}

  /** 启动恢复先回收进程外的未送达认领，不创建新 Run。 */
  async recover(): Promise<void> {
    for (const identity of this.databases.listDatabases()) await this.failUnsentChannelSteers(identity.agentId)
    await this.coordinator.withAdmission(async () => {
      for (const identity of this.databases.listDatabases()) {
        this.content.transaction(identity.agentId, () => this.repository(identity.agentId).recover())
      }
    })
  }

  /** Gateway ready 后才认领；提交通知只唤醒有本地队列的会话。 */
  start(): void {
    if (this.started || this.closing) return
    this.started = true
    for (const identity of this.databases.listDatabases()) {
      this.watchAgent(identity.agentId)
      const rows = this.databases.getDatabase(identity.agentId).prepare("SELECT id, session_key AS sessionKey FROM sessions s WHERE EXISTS (SELECT 1 FROM run_events e WHERE e.session_id = s.id AND e.type IN ('session.input.queued','session.input.dispatching','session.input.failed'))").all() as { id: string; sessionKey: string }[]
      for (const row of rows) {
        if (parseSessionKey(row.sessionKey).kind === 'local') this.watched.get(identity.agentId)!.add(row.id)
      }
      this.wakeAgent(identity.agentId)
    }
    this.debounceTimer = setInterval(() => {
      for (const identity of this.databases.listDatabases()) this.wakeAgent(identity.agentId)
    }, 250)
    this.debounceTimer.unref()
  }

  beginClose(): void {
    this.closing = true
    if (this.debounceTimer) clearInterval(this.debounceTimer)
    this.debounceTimer = undefined
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe()
  }

  async stop(): Promise<void> {
    this.beginClose()
    await Promise.allSettled([...this.driving.values()])
  }

  isSessionActive(sessionId: string): boolean { return this.driving.has(sessionId) }

  async snapshot(sessionId: string): Promise<SessionInputSnapshot> {
    return this.withSession(sessionId, (session, repository) => repository.snapshot(session.id), false)
  }

  async submit(sessionId: string, input: SubmitSessionInput, key: string): Promise<string> {
    if (this.closing) throw busy('服务正在关闭')
    const ref = await this.withSession(sessionId, (session, repository) => repository.enqueue(session.id, input, key))
    this.wake(sessionId)
    return ref
  }

  async edit(sessionId: string, ref: string, revision: number, input: SubmitSessionInput): Promise<void> {
    await this.withSession(sessionId, (session, repository) => {
      this.assertLocalInput(session, ref)
      repository.edit(session.id, ref, revision, input)
    })
  }

  async cancel(sessionId: string, ref: string, revision: number): Promise<void> {
    await this.withSession(sessionId, (session, repository) => {
      this.assertLocalInput(session, ref)
      repository.cancel(session.id, ref, revision)
    })
    this.wake(sessionId)
  }

  async resumeQueue(sessionId: string): Promise<void> {
    await this.withSession(sessionId, (session, repository) => repository.resume(session.id))
    this.wake(sessionId)
  }

  async steer(sessionId: string, ref: string, revision: number, runId: string): Promise<void> {
    await this.withSession(sessionId, (session, repository) => { this.assertLocalInput(session, ref); repository.get(ref, sessionId) })
    await this.runtime().steer(runId, ref, revision)
  }

  /** 事务内认领当前执行段；本地保持原来源限制，渠道额外复核发起人和 FIFO，冲突不转投其他 Run。 */
  async claimSteer(runId: string, ref: string, revision: number): Promise<ClaimedSessionInput> {
    const run = await this.store.getRun(runId)
    if (!run || !['local', 'channel'].includes(run.execution.origin.kind) || run.status !== 'running' || run.input.trim() === '/compact') throw busy('当前任务暂不接受引导')
    const origin = run.execution.origin
    return this.withSession(run.sessionId, (session, repository) => {
      const db = this.databases.getDatabase(session.agentId)
      const active = db.prepare("SELECT 1 FROM runs WHERE id = ? AND session_id = ? AND status = 'running'").get(runId, session.id)
      const segment = db.prepare("SELECT CAST(id AS TEXT) AS id FROM run_events WHERE session_id = ? AND run_id = ? AND type IN ('run.created','run.reopened') AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1")
        .get(session.id, runId) as { id: string } | undefined
      let selectedRef = ref
      let current = repository.get(ref, session.id).record
      if (current.revision !== revision || current.input === null || isSessionInputControl(current.input) || !active || !segment) {
        throw busy('当前任务或输入队列已经变化')
      }
      if (origin.kind === 'channel') {
        // 共享 Session 仅允许同一渠道账号、Peer、发送者的连续队首输入参与合并和引导。
        const source = db.prepare(`SELECT * FROM channel_messages WHERE direction = 0 AND kind = 'text'
          AND session_id = ? AND event_id = ? AND status = 'queued'`).get(session.id, ref) as Record<string, unknown> | undefined
        const rows = db.prepare(`SELECT * FROM channel_messages WHERE direction = 0 AND kind = 'text'
          AND session_id = ? AND status = 'queued'
          AND EXISTS(SELECT 1 FROM run_events e WHERE e.id = CAST(channel_messages.event_id AS INTEGER) AND e.type = 'session.input.queued')
          ORDER BY seq LIMIT 21`).all(session.id) as Record<string, unknown>[]
        const head = rows[0]
        if (!source || !head || String(head.event_id) !== ref || source.channel_type !== origin.channelType ||
            source.account_id !== origin.accountId || source.peer_kind !== origin.peer.kind || source.peer_id !== origin.peer.id ||
            source.sender_id !== origin.senderId || repository.queue(session.id)?.pausedReason) throw busy('渠道输入来源或队列状态不允许引导')
        const group = [{ row: source, input: current }]
        let mergedText = current.input
        let previousTimestamp = String(source.created_at)
        if (isMergeableSessionInput(current)) {
          for (const row of rows.slice(1)) {
            if (row.channel_type !== source.channel_type || row.account_id !== source.account_id || row.peer_kind !== source.peer_kind ||
                row.peer_id !== source.peer_id || row.sender_id !== source.sender_id ||
                !isWithinSessionInputDebounceWindow(String(group[0]!.row.created_at), previousTimestamp, String(row.created_at))) break
            const refId = String(row.event_id)
            const next = repository.get(refId, session.id).record
            if (!isMergeableSessionInput(next)) break
            const combined = appendSessionInputText(mergedText, next.input!)
            if (combined === null) break
            group.push({ row, input: next })
            mergedText = combined
            previousTimestamp = String(row.created_at)
          }
        }
        const firstAt = String(group[0]!.row.created_at)
        const lastAt = String(group[group.length - 1]!.row.created_at)
        const now = new Date().toISOString()
        if (!isSessionInputDebounceElapsed(firstAt, lastAt, now)) throw busy('渠道输入仍在防抖窗口内')
        if (group.length > 1) {
          for (const item of group.slice(0, -1)) {
            repository.cancel(session.id, String(item.row.event_id), item.input.revision)
            updateChannelMessages(db, `UPDATE channel_messages SET status = 'ignored', result_code = 'CHANNEL_INPUT_MERGED', updated_at = ?
              WHERE id = ? AND direction = 0 AND status = 'queued'`, now, item.row.id)
          }
          const latest = group[group.length - 1]!
          selectedRef = String(latest.row.event_id)
          const latestInput = repository.get(selectedRef, session.id).record
          repository.edit(session.id, selectedRef, latestInput.revision, { input: mergedText })
          current = repository.get(selectedRef, session.id).record
        }
      } else this.assertLocalInput(session, ref)
      return { inputRef: selectedRef,
        record: repository.claim(selectedRef, current.revision, { runId, eventRef: segment.id }) }
    }, true, origin.kind === 'channel')
  }

  async get(runId: string, ref: string): Promise<SessionInputRecord> {
    const run = await this.store.getRun(runId)
    if (!run) throw busy('引导任务不存在')
    return this.withSession(run.sessionId, (_session, repository) => {
      const record = repository.get(ref, run.sessionId).record
      if (record.runId !== runId || record.delivery !== 'steer' || record.state !== 'dispatching') throw busy('引导消息已变化')
      return record
    }, false, true)
  }

  async release(runId: string, ref: string): Promise<void> {
    const run = await this.store.getRun(runId)
    if (!run) return
    const source = this.databases.getDatabase(run.agentId).prepare(`SELECT id FROM channel_messages
      WHERE direction = 0 AND kind = 'text' AND event_id = ? AND session_id = ? AND status = 'queued' LIMIT 1`)
      .get(ref, run.sessionId) as { id: string } | undefined
    if (source && this.channelMessages) {
      await this.channelMessages.failBeforeRun({ messageId: source.id, outcomeCode: 'CHANNEL_ROUTE_INVALID', updatedAt: new Date().toISOString() })
      return
    }
    await this.withSession(run.sessionId, (_session, repository) => {
      if (repository.get(ref, run.sessionId).record.runId === runId) repository.release(ref, 'INPUT_FAILED')
    }, false, true)
  }

  /** 不持锁访问数据库，供 Runtime 准备阶段释放时唤醒现有队列。 */
  available(sessionId: string): void {
    if ([...this.watched.values()].some((sessions) => sessions.has(sessionId))) this.wake(sessionId)
  }

  /** 执行槽释放后跨 Agent 轮转重查本地持久队列；Runtime 仍负责原子准入。 */
  capacityAvailable(): void {
    if (!this.started || this.closing) return
    const buckets = [...this.watched.values()].map((sessions) => [...sessions]).filter((sessions) => sessions.length > 0)
    if (!buckets.length) return
    const start = this.nextCapacityAgentIndex % buckets.length
    this.nextCapacityAgentIndex = (start + 1) % buckets.length
    const ordered = [...buckets.slice(start), ...buckets.slice(0, start)]
    const maxLen = Math.max(...ordered.map((sessions) => sessions.length))
    for (let index = 0; index < maxLen; index++) {
      for (const sessions of ordered) {
        const sessionId = sessions[index]
        if (sessionId) this.wake(sessionId)
      }
    }
  }

  async settled(sessionId: string, runId: string): Promise<void> {
    const session = await this.store.getSession(sessionId)
    if (!session) return
    await this.failUnsentChannelSteers(session.agentId, runId)
    await this.coordinator.withAdmission(async () => this.content.transaction(session.agentId, () => this.repository(session.agentId).releaseRun(runId)))
    this.available(sessionId)
  }

  /** 将旧执行器遗留的未送达引导收口为原来源失败，避免其阻塞或被独立重跑。 */
  private async failUnsentChannelSteers(agentId: string, runId?: string): Promise<void> {
    if (!this.channelMessages) return
    const db = this.databases.getDatabase(agentId)
    const rows = db.prepare(`SELECT c.id AS messageId FROM channel_messages c
      JOIN run_events e ON e.id = CAST(c.event_id AS INTEGER) AND e.session_id = c.session_id
      WHERE c.direction = 0 AND c.kind = 'text' AND c.status = 'queued'
        AND e.type = 'session.input.dispatching' AND json_extract(e.data, '$.delivery') = 'steer'
        AND (? IS NULL OR json_extract(e.data, '$.runId') = ?)`).all(runId ?? null, runId ?? null) as { messageId: string }[]
    for (const row of rows) await this.channelMessages.failBeforeRun({ messageId: row.messageId,
      outcomeCode: 'CHANNEL_ROUTE_INVALID', updatedAt: new Date().toISOString() })
  }

  private repository(agentId: string): SqliteSessionInputs { return new SqliteSessionInputs(this.databases.getDatabase(agentId)) }

  /** 共享主会话中也不能通过 Web 改写渠道已经确认的输入和来源。 */
  private assertLocalInput(session: Session, ref: string): void {
    if (this.databases.getDatabase(session.agentId).prepare("SELECT 1 FROM channel_messages WHERE direction = 0 AND kind = 'text' AND event_id = ?").get(ref)) {
      throw Object.assign(new Error('渠道输入不能通过 Web 编辑、取消或引导'), { code: 'SESSION_CHANNEL_MISMATCH' })
    }
  }

  /** 外部入口只处理本地会话；allowChannel 仅供已核验 Run 来源的内部引导生命周期使用。 */
  private async withSession<T>(sessionId: string, operation: (session: Session, repository: SqliteSessionInputs) => T, writable = true, allowChannel = false): Promise<T> {
    return this.coordinator.withAdmission(async () => {
      if (writable) this.coordinator.assertAdmissionHealthy()
      const session = await this.store.assertSessionUsableWithinAdmission(sessionId)
      const parts = parseSessionKey(session.sessionKey)
      if (!allowChannel && parts.kind !== 'local') throw Object.assign(new Error('外部渠道会话不能追加本地输入'), { code: 'SESSION_CHANNEL_MISMATCH' })
      const repository = this.repository(session.agentId)
      const before = repository.queue(sessionId)?.revision ?? 0
      const result = this.databases.getDatabase(session.agentId).transaction(() => operation(session, repository)).immediate()
      if (this.started && !this.closing && parts.kind === 'local') {
        this.watchAgent(session.agentId)
        if (repository.hasPending(sessionId)) this.watched.get(session.agentId)!.add(sessionId)
        else this.watched.get(session.agentId)!.delete(sessionId)
      }
      if ((repository.queue(sessionId)?.revision ?? 0) !== before) this.store.notifyEventsCommitted(session.agentId)
      return result
    })
  }

  private watchAgent(agentId: string): void {
    if (this.watched.has(agentId)) return
    this.watched.set(agentId, new Set())
    this.subscriptions.push(this.store.subscribeEvents(agentId, () => this.wakeAgent(agentId)))
  }

  private wakeAgent(agentId: string): void {
    if (!this.started || this.closing) return
    for (const sessionId of this.watched.get(agentId) ?? []) this.wake(sessionId)
  }

  private wake(sessionId: string): void {
    if (!this.started || this.closing) return
    if (this.driving.has(sessionId)) { this.again.add(sessionId); return }
    const task = this.drive(sessionId).catch((cause: unknown) => {
      const code = (cause as { code?: string }).code
      if (['SESSION_NOT_FOUND', 'SESSION_EXPIRED', 'SESSION_ROUTE_CHANGED', 'AGENT_NOT_FOUND'].includes(code ?? '')) {
        for (const sessions of this.watched.values()) sessions.delete(sessionId)
      } else this.onError(cause)
    }).finally(() => {
      this.driving.delete(sessionId)
      if (this.again.delete(sessionId)) this.wake(sessionId)
    })
    this.driving.set(sessionId, task)
  }

  private async drive(sessionId: string): Promise<void> {
    if (this.isRunActive(sessionId)) return
    const selected = await this.withSession(sessionId, (session, repository) => {
      const runtime = this.runtime()
      if (runtime.hasExecutionCapacity && !runtime.hasExecutionCapacity(session.agentId, session.id)) return null
      const db = this.databases.getDatabase(session.agentId)
      if (this.isRunActive(sessionId) || repository.queue(session.id)?.pausedReason ||
          db.prepare("SELECT 1 FROM runs WHERE session_id = ? AND status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling') LIMIT 1").get(session.id) ||
          db.prepare("SELECT 1 FROM channel_messages WHERE direction = 0 AND session_id = ? AND status IN ('queued','starting') LIMIT 1").get(session.id)) return null
      const claimed = repository.claimDebounced(session.id, new Date().toISOString())
      if (!claimed) return null
      return { session, ref: claimed.ref, record: claimed.record }
    })
    if (!selected || this.closing) {
      if (selected) await this.withSession(sessionId, (_session, repository) => repository.release(selected.ref))
      return
    }
    try {
      const { session, ref, record } = selected
      await this.runtime().start({ sessionId, inputRef: ref, input: record.input!, attachmentIds: record.attachmentIds,
        references: record.references, idempotencyKey: `queued:${ref}`, requireImmediateCapacity: true,
        execution: { version: 1, runtimeKey: session.sessionKey, baseSessionKey: session.sessionKey, origin: { kind: 'local' } } })
    } catch (cause) {
      const code = (cause as { code?: string }).code
      const transient = ['WORKSPACE_BUSY', 'SESSION_BUSY', 'GATEWAY_NOT_READY', 'RUNTIME_STOPPED', 'EXECUTION_CAPACITY_FULL'].includes(code ?? '')
      await this.withSession(sessionId, (_session, repository) => transient ? repository.release(selected.ref) : repository.fail(selected.ref, code ?? 'INPUT_FAILED'), false)
      if (!transient) throw cause
    }
  }
}

function busy(message: string): Error { return Object.assign(new Error(message), { code: 'WORKSPACE_BUSY' }) }
