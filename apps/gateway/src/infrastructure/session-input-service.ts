import {
  canSyncWebReply, conversationRecordId, parseImageAttachmentIds, type ChatAttachmentPort, editCommandSpans, parseSessionKey,
  type ChannelMessageStore,
  type ClaimedSessionInput,
  type ConversationContentPort, type Session, type SessionInputRuntimePort,
  type SessionInputRecord, type SessionInputSnapshot, type SubmitSessionInput, type TaskRuntime,
  type WebInputOrigin, type WebReplyTarget,
} from '@keiko/protocol'
import type { AgentStoreManager } from './database/agent-store-manager.js'
import type { StorageFacade } from './database/storage-facade.js'
import type { StorageCoordinator } from './database/storage-coordinator.js'
import { attachmentStorageError } from './attachment-space.js'
import { SqliteSessionInputs } from './database/sqlite-session-inputs.js'
import { isSharedChannelSession } from './database/sqlite-session-controls.js'
import { isSessionInputControl } from './session-input-debounce.js'

/** 队首启动失败回队时等下一次轮询，其余情况允许立即处理合并的唤醒。 */
export type SessionDriveResult = 'retry_later' | void

/** 只调度受信输入，不接管 Pi 推理；所有写入与原有实体操作共用存储准入。 */
export class SessionInputService implements SessionInputRuntimePort {
  private started = false
  private closing = false
  private updatePaused = false
  private readonly driving = new Map<string, Promise<void>>()
  private readonly again = new Set<string>()
  private readonly retryOnNextPoll = new Set<string>()
  private readonly subscriptions: Array<() => void> = []
  private readonly watched = new Map<string, Set<string>>()
  private nextCapacityAgentIndex = 0
  private debounceTimer?: NodeJS.Timeout
  private channelDriver?: (session: Session) => Promise<SessionDriveResult>
  private channelAllowsWork: (channelType: string, accountId: string) => boolean = () => true

  /** 注册渠道分支；本地与渠道共用同一个 Session 唤醒和在途任务。 */
  installChannelDriver(drive: (session: Session) => Promise<SessionDriveResult>, allows: (channelType: string, accountId: string) => boolean): void {
    this.channelDriver = drive
    this.channelAllowsWork = allows
  }

  constructor(private readonly databases: AgentStoreManager, private readonly store: StorageFacade,
    private readonly coordinator: StorageCoordinator, private readonly content: ConversationContentPort,
    private readonly runtime: () => TaskRuntime,
    private readonly isRunActive: (sessionId: string) => boolean,
    private readonly onError: (error: unknown) => void,
    private readonly channelMessages?: Pick<ChannelMessageStore, 'failBeforeRun' | 'webReplyTargets'>,
    private readonly attachments?: ChatAttachmentPort) {}

  /** 启动恢复先回收进程外的未送达认领，不创建新 Run。 */
  async recover(): Promise<void> {
    for (const identity of this.databases.listDatabases()) await this.failUnsentChannelSteers(identity.agentId)
    await this.coordinator.withAdmission(async () => {
      for (const identity of this.databases.listDatabases()) {
        this.content.transaction(identity.agentId, () => this.repository(identity.agentId).recover())
      }
    })
  }

  /** Gateway ready 后才认领；提交通知与补扫共用同一个 Session 调度入口。 */
  start(): void {
    if (this.started || this.closing) return
    this.started = true
    this.scanQueued()
    let ticks = 0
    this.debounceTimer = setInterval(() => {
      this.retryOnNextPoll.clear()
      if (++ticks % 8 === 0) this.scanQueued()
      else for (const agentId of this.watched.keys()) this.wakeAgent(agentId)
    }, 250)
    this.debounceTimer.unref()
  }

  beginClose(): void {
    this.closing = true
    if (this.debounceTimer) clearInterval(this.debounceTimer)
    this.debounceTimer = undefined
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe()
  }

  /** 在线更新软排空期间暂停新队列认领，不销毁已有订阅，供失败回退时原地恢复。 */
  pauseForUpdate(): void {
    this.updatePaused = true
  }

  /** 在线更新未停机即回退时恢复队列调度并重新扫描待发输入。 */
  resumeFromUpdate(): void {
    if (!this.updatePaused || this.closing) return
    this.updatePaused = false
    if (this.started) this.scanQueued()
  }

  /** 汇总当前所有已发现 Agent 库中尚未执行的待发输入总数（含本地与渠道）。 */
  countQueuedInputs(): number {
    let total = 0
    for (const { agentId } of this.databases.listDatabases()) {
      try { total += this.repository(agentId).countPendingDispatchInputs() }
      catch { /* 单个库临时不可读时不阻断汇总。 */ }
    }
    return total
  }

  async stop(): Promise<void> {
    this.beginClose()
    await Promise.allSettled([...this.driving.values()])
  }

  isSessionActive(sessionId: string): boolean { return [...this.driving.keys()].some((key) => (JSON.parse(key) as [string, string])[1] === sessionId) }

  /** HTTP 订阅也能查看外部会话中的 Web 排队项和最近的同步回执。 */
  async snapshot(sessionId: string, allowChannel = false): Promise<SessionInputSnapshot> {
    return this.withSession(sessionId, (session, repository) =>
      repository.snapshot(session.id, parseSessionKey(session.sessionKey).kind !== 'local'), false, allowChannel, undefined, true)
  }

  /** 只返回当前会话内仍有权投递的目标；客户端不提交平台地址。 */
  async replyTargets(sessionId: string, operatorId: string): Promise<readonly WebReplyTarget[]> {
    return this.withSession(sessionId, (session) => parseSessionKey(session.sessionKey).kind === 'automation'
      ? [] : this.channelMessages?.webReplyTargets(session.agentId, session.id, operatorId) ?? [], false, true, undefined, true)
  }

  /** 外部会话由 HTTP 入口传入已认证的来源，目标复核与入队共享写事务。 */
  async submit(sessionId: string, input: SubmitSessionInput, key: string, web?: WebInputOrigin): Promise<string> {
    if (this.closing) throw busy('服务正在关闭')
    if (input.attachmentIds?.length) {
      const previous = await this.withSession(sessionId, (session, repository) => {
        const kind = parseSessionKey(session.sessionKey).kind
        if (kind === 'automation') throw automationQueueUnavailable()
        return repository.hasSubmission(sessionId, key, kind === 'local' ? undefined : web?.operatorId)
      }, false, !!web, undefined, true)
      if (!previous) await this.attachments?.resolve(sessionId, input.attachmentIds, true)
    }
    const ref = await this.withSession(sessionId, (session, repository) => {
      const external = parseSessionKey(session.sessionKey).kind !== 'local'
      if (external) this.assertChannelWebInput(input, web)
      if (!external && web?.targetInboxId) throw Object.assign(new Error('本地会话没有渠道同步目标'), { code: 'CHANNEL_ROUTE_INVALID' })
      if (!external || !web) return repository.enqueue(session.id, input, key)
      return repository.enqueue(session.id, input, key, 20, new Date().toISOString(), {
        origin: web,
        assertTarget: (id) => {
          if (!this.channelMessages?.webReplyTargets(session.agentId, session.id, web.operatorId, id).length) {
            throw Object.assign(new Error('同步目标已失效，请重新选择'), { code: 'CHANNEL_ROUTE_INVALID' })
          }
        },
      })
    }, true, !!web).catch((error) => { throw input.attachmentIds?.length ? attachmentStorageError(error) : error })
    this.available(sessionId)
    return ref
  }

  async edit(sessionId: string, ref: string, revision: number, input: SubmitSessionInput, operatorId?: string): Promise<void> {
    if (input.attachmentIds?.length) {
      const session = await this.store.getSession(sessionId)
      if (session && parseSessionKey(session.sessionKey).kind === 'automation') throw automationQueueUnavailable()
      await this.attachments?.resolve(sessionId, input.attachmentIds, true, { kind: 'edit-input', inputRef: ref, revision })
    }
    await this.withSession(sessionId, (session, repository) => {
      const origin = this.assertWebInput(session, repository, ref, operatorId)
      if (origin) {
        const commandSpans = editCommandSpans(repository.get(ref, session.id).record, input.input, input.commandSpans)
        this.assertChannelWebInput({ ...input, commandSpans }, origin)
      }
      repository.edit(session.id, ref, revision, input)
    }, true, !!operatorId).catch((error) => { throw input.attachmentIds?.length ? attachmentStorageError(error) : error })
  }

  async cancel(sessionId: string, ref: string, revision: number, operatorId?: string): Promise<void> {
    await this.withSession(sessionId, (session, repository) => {
      this.assertWebInput(session, repository, ref, operatorId)
      repository.cancel(session.id, ref, revision)
    }, true, !!operatorId)
    this.available(sessionId)
  }

  async resumeQueue(sessionId: string, operatorId?: string): Promise<void> {
    await this.withSession(sessionId, (session, repository) => {
      repository.resume(session.id, parseSessionKey(session.sessionKey).kind === 'local' ? undefined : operatorId)
    }, true, !!operatorId)
    this.available(sessionId)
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
      const current = repository.get(ref, session.id).record
      if (current.revision !== revision || current.input === null || isSessionInputControl(current.input, current.commandSpans) || !active || !segment) {
        throw busy('当前任务或输入队列已经变化')
      }
      const target = { runId, eventRef: segment.id }
      if (origin.kind === 'channel') {
        if (!this.channelAllowsWork(origin.channelType, origin.accountId)) throw busy('渠道账号正在切换，暂不接受引导')
        const source = db.prepare(`SELECT channel_type, account_id, peer_kind, peer_id, sender_id FROM channel_inbox_messages
          WHERE message_kind = 'text' AND session_id = ? AND event_id = ?`).get(session.id, conversationRecordId(ref)) as Record<string, unknown> | undefined
        if (!source || source.channel_type !== origin.channelType || source.account_id !== origin.accountId ||
            source.peer_kind !== origin.peer.kind || source.peer_id !== origin.peer.id || source.sender_id !== origin.senderId) {
          throw busy('渠道输入来源不允许引导')
        }
        const claimed = repository.claimChannelHead(session.id, ref, revision, new Date().toISOString(), target)
        if (!claimed) throw busy('渠道队首尚不可引导')
        return { inputRef: claimed.ref, record: claimed.record }
      }
      this.assertLocalInput(session, ref)
      return { inputRef: ref, record: repository.claim(ref, revision, target) }
    }, true, origin.kind === 'channel', run.agentId)
  }

  async get(runId: string, ref: string): Promise<SessionInputRecord> {
    const run = await this.store.getRun(runId)
    if (!run) throw busy('引导任务不存在')
    return this.withSession(run.sessionId, (_session, repository) => {
      const record = repository.get(ref, run.sessionId).record
      if (record.runId !== runId || record.delivery !== 'steer' || record.state !== 'dispatching') throw busy('引导消息已变化')
      return record
    }, false, true, run.agentId, true)
  }

  /** 渠道引导已经认领但未交付时，按原收件结束并保留可操作的图片失败原因。 */
  async release(runId: string, ref: string, errorCode?: string): Promise<void> {
    const run = await this.store.getRun(runId)
    if (!run || parseSessionKey(run.execution.baseSessionKey).kind === 'automation') return
    const source = this.databases.getDatabase(run.agentId).prepare(`SELECT id FROM channel_inbox_messages
      WHERE message_kind = 'text' AND event_id = ? AND session_id = ? LIMIT 1`)
      .get(conversationRecordId(ref), run.sessionId) as { id: string } | undefined
    if (source && this.channelMessages) {
      const outcomeCode = errorCode && ['MODEL_IMAGE_UNSUPPORTED', 'ATTACHMENT_INVALID', 'ATTACHMENT_NOT_FOUND',
        'ATTACHMENT_TOO_LARGE', 'ATTACHMENT_LIMIT_EXCEEDED'].includes(errorCode) ? errorCode : 'CHANNEL_ROUTE_INVALID'
      await this.channelMessages.failBeforeRun({ agentId: run.agentId, messageId: source.id, outcomeCode, updatedAt: new Date().toISOString() })
      return
    }
    await this.withSession(run.sessionId, (_session, repository) => {
      if (repository.get(ref, run.sessionId).record.runId === runId) repository.release(ref, 'INPUT_FAILED')
    }, false, true, run.agentId)
  }

  /** 不持锁访问数据库，供 Runtime 准备阶段释放时唤醒现有队列。 */
  available(sessionId: string): void {
    for (const [agentId, sessions] of this.watched) if (sessions.has(sessionId)) void this.wakeSession(agentId, sessionId)
  }

  /** 执行槽释放后跨 Agent 轮转重查本地持久队列；Runtime 仍负责原子准入。 */
  capacityAvailable(): void {
    if (!this.started || this.closing || this.updatePaused) return
    const buckets = [...this.watched].map(([agentId, sessions]) => [...sessions].map((sessionId) => ({ agentId, sessionId }))).filter((sessions) => sessions.length > 0)
    if (!buckets.length) return
    const start = this.nextCapacityAgentIndex % buckets.length
    this.nextCapacityAgentIndex = (start + 1) % buckets.length
    const ordered = [...buckets.slice(start), ...buckets.slice(0, start)]
    const maxLen = Math.max(...ordered.map((sessions) => sessions.length))
    for (let index = 0; index < maxLen; index++) {
      for (const sessions of ordered) {
        const item = sessions[index]
        if (item) void this.wakeSession(item.agentId, item.sessionId)
      }
    }
  }

  async settled(sessionId: string, runId: string, options?: { readonly shutdown?: boolean }): Promise<void> {
    const session = await this.store.getSession(sessionId)
    if (!session || parseSessionKey(session.sessionKey).kind === 'automation') return
    await this.failUnsentChannelSteers(session.agentId, runId)
    await this.coordinator.withAdmission(async () => this.content.transaction(session.agentId, () => this.repository(session.agentId).releaseRun(runId, options)))
  }

  /** 将旧执行器遗留的未送达引导收口为原来源失败，避免其阻塞或被独立重跑。 */
  private async failUnsentChannelSteers(agentId: string, runId?: string): Promise<void> {
    if (!this.channelMessages) return
    const db = this.databases.getDatabase(agentId)
    const rows = db.prepare(`SELECT c.id AS messageId, s.session_key AS sessionKey FROM channel_inbox_messages c
      JOIN run_events e ON e.id = c.event_id AND e.session_id = c.session_id
      JOIN sessions s ON s.id = c.session_id
      WHERE c.message_kind = 'text'
        AND e.type = 'session.input.dispatching' AND json_extract(e.data, '$.delivery') = 'steer'
        AND (? IS NULL OR json_extract(e.data, '$.runId') = ?)`).all(runId ?? null, runId ?? null) as { messageId: string; sessionKey: string }[]
    for (const row of rows) {
      if (parseSessionKey(row.sessionKey).kind === 'automation') continue
      await this.channelMessages.failBeforeRun({ agentId, messageId: row.messageId,
        outcomeCode: 'CHANNEL_ROUTE_INVALID', updatedAt: new Date().toISOString() })
    }
  }

  private repository(agentId: string): SqliteSessionInputs { return new SqliteSessionInputs(this.databases.getDatabase(agentId)) }

  /** Web 续聊允许已上传的图片，不开放内容引用，也不把控制指令当作图文消息执行。 */
  private assertChannelWebInput(input: SubmitSessionInput, origin?: WebInputOrigin): void {
    parseImageAttachmentIds(input.attachmentIds)
    if (input.references?.length) throw Object.assign(new Error('渠道会话暂不支持内容引用'), { code: 'INVALID_ARGUMENTS' })
    if (!canSyncWebReply(input.input, input.commandSpans)) {
      if (input.attachmentIds?.length) throw Object.assign(new Error('独立控制指令不能附带图片，请分开发送'), { code: 'INVALID_ARGUMENTS' })
      if (origin?.targetInboxId) throw Object.assign(new Error('独立控制指令不能同步至渠道'), { code: 'INVALID_ARGUMENTS' })
    }
  }

  /** 外部会话只允许操作者管理自己提交的 Web 输入，禁止改写他人的待同步正文。 */
  private assertWebInput(session: Session, repository: SqliteSessionInputs, ref: string, operatorId?: string): WebInputOrigin | undefined {
    if (parseSessionKey(session.sessionKey).kind === 'local') {
      this.assertLocalInput(session, ref)
      return
    }
    const origin = repository.get(ref, session.id).record.webOrigin
    if (!operatorId || origin?.operatorId !== operatorId) {
      throw Object.assign(new Error('只能修改本人提交的 Web 消息'), { code: 'PERMISSION_DENIED' })
    }
    return origin
  }

  /** 共享主会话中也不能通过 Web 改写渠道已经确认的输入和来源。 */
  private assertLocalInput(session: Session, ref: string): void {
    if (this.databases.getDatabase(session.agentId).prepare("SELECT 1 FROM channel_inbox_messages WHERE message_kind = 'text' AND event_id = ?").get(conversationRecordId(ref))) {
      throw Object.assign(new Error('渠道输入不能通过 Web 编辑、取消或引导'), { code: 'SESSION_CHANNEL_MISMATCH' })
    }
  }

  /**
   * 只有已核验的 Web 入口及内部调度可以操作渠道会话，扩展入口仍按本地会话校验。
   * 纯只读查询使用 deferred 事务且跳过修订号轮询与提交广播，避免与流式写入争抢 SQLite 写锁。
   */
  private async withSession<T>(sessionId: string, operation: (session: Session, repository: SqliteSessionInputs) => T,
    writable = true, allowChannel = false, agentId?: string, readOnly = false): Promise<T> {
    return this.coordinator.withAdmission(async () => {
      if (writable && !readOnly) this.coordinator.assertAdmissionHealthy()
      const session = await this.store.assertSessionUsableWithinAdmission(sessionId, agentId)
      const parts = parseSessionKey(session.sessionKey)
      if (parts.kind === 'automation' && !readOnly) throw automationQueueUnavailable()
      if (!allowChannel && parts.kind !== 'local') throw Object.assign(new Error('外部渠道会话不能追加本地输入'), { code: 'SESSION_CHANNEL_MISMATCH' })
      const repository = this.repository(session.agentId)
      const db = this.databases.getDatabase(session.agentId)
      if (readOnly) {
        return db.transaction(() => operation(session, repository)).deferred()
      }
      const before = repository.queue(sessionId)?.revision ?? 0
      const result = db.transaction(() => operation(session, repository)).immediate()
      if (this.started && !this.closing && (writable || parts.kind === 'local')) {
        this.watchAgent(session.agentId)
        if (repository.hasDispatchableInput(sessionId)) this.watched.get(session.agentId)!.add(sessionId)
        else this.watched.get(session.agentId)!.delete(sessionId)
      }
      if ((repository.queue(sessionId)?.revision ?? 0) !== before) {
        this.store.notifyEventsCommitted(session.agentId, {
          affectsOverview: true,
          sessionIds: new Set([sessionId]),
          deltasOnly: false,
        })
      }
      return result
    })
  }

  private watchAgent(agentId: string): void {
    if (this.watched.has(agentId)) return
    this.watched.set(agentId, new Set())
    this.subscriptions.push(this.store.subscribeEvents(agentId, () => this.wakeAgent(agentId)))
  }

  /** 定期从事件查漏；某个 Agent 库不可读时其余 Agent 仍可排队。 */
  private scanQueued(): void {
    for (const { agentId } of this.databases.listDatabases()) {
      try {
        this.watchAgent(agentId)
        const rows = this.databases.getDatabase(agentId).prepare(`SELECT e.session_id AS sessionId, s.session_key AS sessionKey
          FROM run_events e INDEXED BY idx_run_events_pending_inputs JOIN sessions s ON s.id = e.session_id
          WHERE e.session_id IS NOT NULL AND e.type IN ('session.input.queued', 'session.input.dispatching')
          GROUP BY e.session_id ORDER BY MIN(e.id)`).all() as { sessionId: string; sessionKey: string }[]
        for (const { sessionId, sessionKey } of rows) {
          if (parseSessionKey(sessionKey).kind !== 'automation') this.watched.get(agentId)!.add(sessionId)
        }
        this.wakeAgent(agentId)
      } catch (error) { this.onError(error) }
    }
  }

  private wakeAgent(agentId: string): void {
    if (!this.started || this.closing || this.updatePaused) return
    for (const sessionId of this.watched.get(agentId) ?? []) void this.wakeSession(agentId, sessionId)
  }

  /** 同一 Agent 和 Session 的重复唤醒合并为一次补查；不同 Session 可各自准备 Run。 */
  wakeSession(agentId: string, sessionId: string): Promise<void> {
    if (!this.started || this.closing || this.updatePaused) return Promise.resolve()
    this.watchAgent(agentId)
    this.watched.get(agentId)!.add(sessionId)
    const key = driveKey(agentId, sessionId)
    const existing = this.driving.get(key)
    if (existing) { this.again.add(key); return existing }
    if (this.retryOnNextPoll.has(key)) return Promise.resolve()
    const task = this.drive(agentId, sessionId).catch((cause: unknown) => {
      const code = (cause as { code?: string }).code
      if (['SESSION_NOT_FOUND', 'SESSION_EXPIRED', 'SESSION_ROUTE_CHANGED', 'AGENT_NOT_FOUND'].includes(code ?? '')) {
        this.watched.get(agentId)?.delete(sessionId)
      } else this.onError(cause)
    }).finally(() => {
      this.driving.delete(key)
      if (this.again.delete(key) && this.watched.get(agentId)?.has(sessionId)) void this.wakeSession(agentId, sessionId)
    })
    this.driving.set(key, task)
    return task
  }

  /** 创建失败也会释放准备占用和执行槽。回队或对账抛错时同样推迟重试，异常交给外层上报。 */
  private async driveChannel(session: Session): Promise<void> {
    let result: SessionDriveResult = 'retry_later'
    try {
      result = await this.channelDriver?.(session)
    } finally {
      if (result === 'retry_later') this.retryOnNextPoll.add(driveKey(session.agentId, session.id))
    }
  }

  private async drive(agentId: string, sessionId: string): Promise<void> {
    const session = await this.store.getSession(sessionId, agentId)
    if (this.closing || this.updatePaused || !session || session.agentId !== agentId ||
        parseSessionKey(session.sessionKey).kind === 'automation' || !this.repository(agentId).hasDispatchableInput(sessionId)) {
      if (!this.updatePaused) this.watched.get(agentId)?.delete(sessionId)
      return
    }
    const external = parseSessionKey(session.sessionKey).kind !== 'local'
    if (external) {
      // 此 Session 的其他调度任务已经退出。未绑定 Run 的普通认领可按原批次回到队首，已认领的 steer 仍归原执行段。
      const selectStranded = () => this.databases.getDatabase(agentId).prepare(`SELECT CAST(e.id AS TEXT) AS ref, i.channel_type, i.account_id FROM run_events e
        LEFT JOIN channel_inbox_messages i ON i.session_id = e.session_id AND i.event_id = e.id AND i.message_kind = 'text'
        WHERE e.session_id = ? AND e.type = 'session.input.dispatching' AND json_extract(e.data, '$.delivery') = 'queue'
          AND (i.id IS NOT NULL OR json_extract(e.data, '$.webOrigin.kind') = 'web') LIMIT 1`)
        .get(sessionId) as { ref: string; channel_type: string | null; account_id: string | null } | undefined
      if (selectStranded()) await this.withSession(sessionId, (_session, repository) => {
        const stranded = selectStranded()
        if (stranded && (!stranded.channel_type || this.channelAllowsWork(stranded.channel_type, stranded.account_id!))) repository.release(stranded.ref)
      }, false, true, agentId)
      if (this.closing) return
    }
    const ref = this.repository(agentId).head(sessionId)
    if (!ref) return
    const channelHead = this.databases.getDatabase(agentId).prepare(
      "SELECT 1 FROM channel_inbox_messages WHERE session_id = ? AND message_kind = 'text' AND event_id = ?",
    ).get(sessionId, conversationRecordId(ref))
    if (channelHead) return this.driveChannel(session)
    if (this.isRunActive(sessionId)) return
    const selected = await this.withSession(sessionId, (session, repository) => {
      const runtime = this.runtime()
      if (runtime.hasExecutionCapacity && !runtime.hasExecutionCapacity(session.agentId, session.id)) return null
      const db = this.databases.getDatabase(session.agentId)
      if (this.isRunActive(sessionId) || repository.queue(session.id)?.pausedReason ||
          db.prepare("SELECT 1 FROM runs WHERE session_id = ? AND status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling') LIMIT 1").get(session.id) ||
          db.prepare("SELECT 1 FROM run_events WHERE session_id = ? AND type = 'session.input.dispatching' LIMIT 1").get(session.id)) return null
      // Web 续聊逐条认领，复核队首防止跨来源合并或越过同期到达的渠道输入。
      if (external) {
        if (repository.head(session.id) !== ref) return null
        const { record } = repository.get(ref, session.id)
        if (!record.webOrigin) throw Object.assign(new Error('渠道队首缺少来源'), { code: 'CHANNEL_ROUTE_INVALID' })
        return { session, ref, record: repository.claim(ref, record.revision) }
      }
      const claimed = repository.claimDebounced(session.id, new Date().toISOString())
      if (!claimed) return null
      return { session, ref: claimed.ref, record: claimed.record }
    }, true, external, agentId)
    if (!selected || this.closing) {
      if (selected) await this.withSession(sessionId, (_session, repository) => repository.release(selected.ref), true, external, agentId)
      return
    }
    try {
      const { session, ref, record } = selected
      await this.runtime().start({ sessionId, inputRef: ref, inputRevision: record.revision, input: record.input!, attachmentIds: record.attachmentIds,
        references: record.references, commandSpans: record.commandSpans, idempotencyKey: `queued:${ref}`, requireImmediateCapacity: true,
        execution: { version: 1, runtimeKey: session.sessionKey, baseSessionKey: session.sessionKey, origin: record.webOrigin ?? { kind: 'local' } } })
    } catch (cause) {
      const code = (cause as { code?: string }).code
      const transient = ['WORKSPACE_BUSY', 'SESSION_BUSY', 'GATEWAY_NOT_READY', 'RUNTIME_STOPPED', 'EXECUTION_CAPACITY_FULL'].includes(code ?? '') ||
        external && code === 'STORAGE_BACKPRESSURE'
      if (external) this.retryOnNextPoll.add(driveKey(agentId, sessionId))
      await this.withSession(sessionId, (current, repository) => {
        if (transient) repository.release(selected.ref)
        else repository.fail(selected.ref, code ?? 'INPUT_FAILED', !isSharedChannelSession(current.sessionKey))
      }, false, external, agentId)
      if (!transient) throw cause
    }
  }
}

function driveKey(agentId: string, sessionId: string): string { return JSON.stringify([agentId, sessionId]) }

function busy(message: string): Error { return Object.assign(new Error(message), { code: 'WORKSPACE_BUSY' }) }

function automationQueueUnavailable(): Error {
  return Object.assign(new Error('自动化会话不支持输入队列、引导或渠道同步'), { code: 'SESSION_CHANNEL_MISMATCH' })
}
