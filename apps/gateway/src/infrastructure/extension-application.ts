import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import { normalizeAgentId, parseSessionKey, parseSessionInputPayload, parseQuestionResolution,
  parseChatAttachmentIds, parseContentReferences, parseCommandSpans, isRunTerminalStatus, projectConversationRun, assertRunExecutionSessionBinding,
  resolveSessionPermissionMode, CHAT_ATTACHMENT_LIMITS, CHAT_IMAGE_LIMITS, isFileAttachmentId, type Session, type AgentConfig } from '@keiko/protocol'
import { EXTENSION_OPERATIONS, KeikoError, isKeikoError, validateExtensionOperation, readExtensionResult, type ExtensionBusinessApi, type ExtensionOperationRequest,
  type ExtensionPermission, type JsonValue, type ListResult } from '@keiko/protocol/extension/host'
import { assertJsonValue } from '@keiko/protocol/extension/host'
import type { ServerDependencies } from '../transport/http/server.js'
import { resolveDirectoryAccessMode } from '../transport/http/directory-access.js'
import { principalHasPermission, type AuthPrincipal } from './rbac/auth-service.js'
import { parseCreateProjectInput, parseProjectUpdate } from './project-input.js'
import { buildAgentSummaryView } from './agent-configuration-service.js'
import { updateSessionSettings } from './session-update.js'
import { createLocalSession } from './session-creation.js'
import { managementMemoryGuard } from './agent-history-service.js'
import { readMemoryRecallAudit } from './memory-recall-audit.js'
import { agentDeleteArgs } from './job-arguments.js'
import { readGitStatus } from './git-status.js'
import { listFileMentions } from './file-mentions.js'
import { readFilePreview } from './file-preview.js'
import { pickDirectoryNative } from './native-directory-picker.js'

/** 单次扩展业务操作的调用上下文；用于按触发用户 RBAC 与扩展白名单校验附加高危权限（如 chat:full_access）。 */
export interface ExtensionOperationExecutionContext {
  /** 由 Client 命令桥触发时的当前登录主体；后台自主触发时为 undefined。 */
  principal?: AuthPrincipal
  /** 核验扩展侧附加权限（如 chat:full_access）；默认严格拦截未声明或未获批的调用。 */
  assertExtensionPermission?: (permission: ExtensionPermission) => void
}

/** 类型化业务直接复用应用服务和事务，不经 HTTP 注入或六类路由白名单。 */
export class ExtensionApplication {
  private readonly api: ExtensionBusinessApi
  private readonly executionContext = new AsyncLocalStorage<ExtensionOperationExecutionContext>()
  constructor(private readonly deps: ServerDependencies) { this.api = this.createApi() }

  /** 权限在父进程入口核验；此处核对操作、参数预算、就绪、附加高危权限和 Agent 删除引用。 */
  async invoke(input: ExtensionOperationRequest, signal: AbortSignal, execution?: ExtensionOperationExecutionContext): Promise<JsonValue> {
    return this.executionContext.run(execution ?? {}, () => this.invokeInternal(input, signal))
  }

  private async invokeInternal(input: ExtensionOperationRequest, signal: AbortSignal): Promise<JsonValue> {
    const definition = EXTENSION_OPERATIONS[input?.operation]
    assertJsonValue(input, definition?.binary === 'input' ? 16 * 1024 * 1024 : 256 * 1024, 128)
    if (!definition || !Array.isArray(input.args) || input.args.length !== definition.arguments ||
      Object.keys(input).some((key) => !['operation', 'args', 'idempotencyKey'].includes(key))) throw error('INVALID_ARGUMENTS')
    validateExtensionOperation(input.operation, 'input', input.args)
    if (definition.idempotent && (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey || input.idempotencyKey.length > 256 ||
      input.idempotencyKey.trim() !== input.idempotencyKey || /[\u0000-\u001f\u007f]/.test(input.idempotencyKey))) throw error('INVALID_ARGUMENTS')
    if (signal.aborted) throw error('CALL_CANCELLED')
    const state = this.deps.getGatewayStatus?.().state ?? 'ready'
    if (state !== 'ready' && !(state === 'draining' && (definition.effect === 'read' || input.operation.endsWith('.cancel')))) throw error('GATEWAY_NOT_READY')
    if (definition.effect !== 'read' && this.deps.systemUpdates?.isBlocked() && !input.operation.endsWith('.cancel')) throw error('KEIKO_UPDATE_BUSY')
    const releases: (() => void)[] = []
    let returned = false
    try {
      if (!['agents.delete', 'agents.previewDeletion', 'jobs.retry', 'jobs.cancel'].includes(input.operation)) {
        for (const agentId of await this.targetAgents(input)) {
          const release = this.deps.agentDeletion?.enter(agentId)
          if (release) releases.push(release)
        }
      }
      let owner: unknown = this.api
      const parts = input.operation.split('.')
      for (const part of parts.slice(0, -1)) owner = (owner as Record<string, unknown>)[part]
      const method = (owner as Record<string, unknown>)[parts.at(-1)!]
      if (typeof method !== 'function') throw error('FEATURE_UNSUPPORTED')
      const args: unknown[] = [...input.args]
      if (definition.binary === 'input') {
        const value = args[1] as { bytes: string }
        if (!value || typeof value.bytes !== 'string' || value.bytes.length > Math.ceil(CHAT_ATTACHMENT_LIMITS.maxFileBytes / 3) * 4) throw error('ATTACHMENT_TOO_LARGE')
        const bytes = Buffer.from(value.bytes, 'base64')
        if (bytes.byteLength > CHAT_ATTACHMENT_LIMITS.maxFileBytes || bytes.toString('base64') !== value.bytes) throw error('ATTACHMENT_INVALID')
        args[1] = { ...value, bytes }
      }
      if (signal.aborted) throw error('CALL_CANCELLED')
      let output: unknown = await method.apply(owner, [...args, { signal, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) }])
      returned = true
      if (definition.binary === 'output') {
        const content = output as { bytes: Uint8Array; mimeType: string; fileName?: string }
        output = { ...content, bytes: Buffer.from(content.bytes).toString('base64') }
      }
      const result = output === undefined ? null : JSON.parse(JSON.stringify(output))
      assertJsonValue(result, 32 * 1024 * 1024, 128)
      validateExtensionOperation(input.operation, 'output', result)
      return result
    } catch (cause) {
      if (returned && definition.effect === 'write') throw new KeikoError({ code: 'OPERATION_OUTCOME_UNKNOWN', message: '操作已执行但结果未能交付，请核对业务事实', outcome: 'unknown' })
      if (isKeikoError(cause)) throw cause
      const failure = cause as { code?: string; message?: string; job?: JsonValue }
      throw new KeikoError({ code: failure.code ?? 'INTERNAL_ERROR', message: failure.message ?? '业务操作失败', outcome: failure.code || definition.effect === 'read' ? 'known' : 'unknown',
        ...(failure.job ? { details: { job: failure.job } } : {}) })
    } finally { for (const release of releases.reverse()) release() }
  }

  /** 同时保护原归属与新目标；嵌套输入不能绕过 Agent 删除准入。 */
  private async targetAgents(input: ExtensionOperationRequest): Promise<Set<string>> {
    const ids = new Set<string>(), operation = input.operation, first = input.args[0]
    const addSession = async (id: string) => { const value = await this.deps.store.getSession(id); if (value) ids.add(value.agentId) }
    const addRun = async (id: string) => { const value = await this.deps.store.getRun(id); if (value) ids.add(value.agentId) }
    if (typeof first === 'string') {
      if (/^(agents|memory|skills)\./.test(operation)) ids.add(normalizeAgentId(first))
      else if (operation === 'sessions.findByKey') { const value = await this.deps.store.getSessionByKey(first); if (value) ids.add(value.agentId) }
      else if (/^(sessions|plans|attachments)\./.test(operation)) await addSession(first)
      else if (/^(runs|telemetry)\./.test(operation)) await addRun(first)
      else if (/^(projects|worktrees)\./.test(operation)) { const value = await this.deps.store.getProject(first); if (value?.agentId) ids.add(value.agentId) }
      else if (operation === 'approvals.resolve') { const value = await this.deps.store.getApproval(first); if (value) await addRun(value.runId) }
    }
    for (const value of input.args) if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (typeof value.agentId === 'string') ids.add(normalizeAgentId(value.agentId))
      if (typeof value.sessionId === 'string') await addSession(value.sessionId)
      if (typeof value.runId === 'string') await addRun(value.runId)
      if (typeof value.projectId === 'string') { const project = await this.deps.store.getProject(value.projectId); if (project?.agentId) ids.add(project.agentId) }
      if (typeof value.sessionKey === 'string') ids.add(parseSessionKey(value.sessionKey).agentId)
    }
    if (operation === 'sessions.create' && !ids.size) ids.add(this.deps.agentConfig.id)
    return ids
  }

  private createApi(): ExtensionBusinessApi {
    const d = this.deps, store = d.store
    const agent = (id: string): AgentConfig => {
      const normalized = normalizeAgentId(id)
      return required(d.agents?.get(normalized) ?? (d.agentConfig.id === normalized ? d.agentConfig : undefined), 'AGENT_NOT_FOUND')
    }
    const session = async (id: string) => required(await store.getSession(id), 'SESSION_NOT_FOUND')
    const run = async (id: string) => required(await store.getRun(id), 'RUN_NOT_FOUND')
    const capabilities = (s: Session) => {
      const parts = parseSessionKey(s.sessionKey)
      let current = s.status === 'active' && (!s.expiresAt || Date.parse(s.expiresAt) > Date.now()) && parts.kind === 'local'
      if (current) {
        const sessionMode = s.executionMode ?? 'host'
        const targetAgent = resolveAgent(s.agentId)
        if (targetAgent && (targetAgent.executionMode ?? 'host') !== sessionMode) {
          current = false
        } else if (sessionMode === 'sandbox' && d.sandboxCapabilities && !d.sandboxCapabilities.getSummary().available) {
          current = false
        }
      }
      return { canStartRun: current }
    }
    const route = async (s: Session) => ({ session: s, activeRunId: (await store.getActiveRunBySession(s.id))?.id ?? null, capabilities: capabilities(s) })
    const inputs = () => required(d.inputs)
    const models = () => required(d.modelProviderService)
    const mcp = () => required(d.mcpServerService)
    const memory = () => required(d.memory)
    const curations = () => required(d.curations)
    const jobs = () => required(d.jobs)
    const job = (id: string) => { const value = jobs().require(id); if (value.type !== 'agent.delete') throw error('JOB_NOT_FOUND'); return value }
    const resolveAgent = (id: string): AgentConfig | undefined => {
      try {
        const normalized = normalizeAgentId(id)
        return d.agents?.get(normalized) ?? (d.agentConfig.id === normalized ? d.agentConfig : undefined)
      } catch { return undefined }
    }
    const assertFullAccess = (message: string): void => {
      const ctx = this.executionContext.getStore()
      if (ctx?.principal && !principalHasPermission(ctx.principal, 'chat:full_access')) {
        throw new KeikoError({ code: 'PERMISSION_DENIED', message, outcome: 'not-dispatched' })
      }
      ctx?.assertExtensionPermission?.('chat:full_access')
    }
    const assertSessionFullAccess = (s: Session): void => {
      const targetAgent = resolveAgent(s.agentId)
      if (targetAgent && resolveSessionPermissionMode(s, targetAgent) === 'full') {
        assertFullAccess('当前会话处于免审批 Full 模式，缺少 chat:full_access 权限')
      }
    }
    const assertRunFullAccess = async (runId: string): Promise<void> => {
      const existingRun = await store.getRun(runId)
      if (!existingRun) return
      const existingSession = await store.getSession(existingRun.sessionId)
      if (existingSession) assertSessionFullAccess(existingSession)
    }
    const assertCreateSessionFullAccess = (input: import('@keiko/protocol/extension').CreateSessionInput): void => {
      if (input.permissionMode === 'full') {
        assertFullAccess('当前缺少切换免审批 Full 模式的权限（chat:full_access）')
        return
      }
      if (input.permissionMode !== undefined && input.permissionMode !== null) return
      let targetAgentId = d.agentConfig.id
      if (typeof input.agentId === 'string' && input.agentId.trim()) {
        try { targetAgentId = normalizeAgentId(input.agentId.trim()) } catch { return }
      } else if (typeof input.sessionKey === 'string' && input.sessionKey.trim()) {
        try { targetAgentId = parseSessionKey(input.sessionKey).agentId } catch { return }
      }
      const targetAgent = resolveAgent(targetAgentId)
      if (targetAgent && resolveSessionPermissionMode({ permissionMode: null }, targetAgent) === 'full') {
        assertFullAccess('目标智能体默认为免审批 Full 模式，缺少 chat:full_access 权限，请显式指定 permissionMode=auto')
      }
    }
    const assertUpdateSessionFullAccess = async (sessionId: string, input: import('@keiko/protocol').UpdateSessionInput): Promise<void> => {
      if (!Object.hasOwn(input, 'permissionMode')) return
      if (input.permissionMode === 'full') {
        assertFullAccess('当前缺少切换免审批 Full 模式的权限（chat:full_access）')
        return
      }
      if (input.permissionMode !== null) return
      const existing = await store.getSession(sessionId)
      if (!existing) return
      const targetAgent = resolveAgent(existing.agentId)
      if (targetAgent && resolveSessionPermissionMode({ permissionMode: null }, targetAgent) === 'full') {
        assertFullAccess('当前智能体默认为免审批 Full 模式，缺少 chat:full_access 权限，无法恢复跟随智能体权限')
      }
    }
    const directoryAccessOptions = (permissionMode: import('@keiko/protocol').AccessMode | null | undefined) => {
      const ctx = this.executionContext.getStore()
      if (permissionMode === 'full' && (!ctx?.principal || principalHasPermission(ctx.principal, 'chat:full_access'))) {
        ctx?.assertExtensionPermission?.('chat:full_access')
      }
      return ctx?.principal ? { principal: ctx.principal, enforcePrincipal: true } : undefined
    }
    const access = (id: string) => ({ agentId: agent(id).id, runtimeKey: null, workingDirectory: null })
    const workspace = async (id: string, location: string, input: { sessionId?: string; permissionMode?: import('@keiko/protocol').AccessMode | null }) => {
      const a = agent(id), mode = await resolveDirectoryAccessMode(a, store, input, directoryAccessOptions(input.permissionMode))
      const directory = d.workspaceService.resolveWorkingDirectory(location, mode)
      return { directory, excluded: mode === 'full' ? [] : d.workspaceService.getResourceAccessScope(directory).excludedRoots }
    }
    return {
      agents: {
        list: async () => ({
          ...list(
            (d.agents ? [...d.agents.values()] : [d.agentConfig])
              .filter((a) => !d.agentDeletion?.isDeleting(a.id))
              .map((a) => buildAgentSummaryView(a, d.sandboxCapabilities)),
          ),
          defaultAgentId: d.agentConfig.id,
        }),
        get: async (id) => required(d.agentConfiguration).get(id),
        create: async (input) => required(d.agentConfiguration).create(input),
        update: async (id, input) => required(d.agentConfiguration).update(id, input),
        setModel: async (id, input) => models().bindAgentModel(normalizeAgentId(id), input.modelId),
        setAccessMode: async (id, input) => required(d.updateAgentAccessMode)(normalizeAgentId(id), input.accessMode),
        previewDeletion: (id) => required(d.agentConfiguration).deletionPreview(id),
        delete: async (id, input, options) => (await required(d.agentConfiguration).delete(id, { ...input, idempotencyKey: options.idempotencyKey })).job,
        instructions: { get: async (id) => required(d.agentConfiguration).getInstructions(id), update: async (id, input) => required(d.agentConfiguration).updateInstructions(id, input) },
      },
      sessions: {
        list: async (query) => {
          const rows = (await store.listSessions(query.projectId)).filter((s) => !query.agentId || s.agentId === normalizeAgentId(query.agentId))
          const page = paginate(rows, query.cursor, query.limit)
          return { ...page, items: await Promise.all(page.items.map(async (s) => ({ ...s, activeRunStatus: (await store.getActiveRunBySession(s.id))?.status ?? null, capabilities: capabilities(s) }))) }
        },
        listSummaries: async (query) => paginate((await store.listSessionSummaries(query.projectId)).filter((s) =>
          (query.all || s.isCurrent) && (!query.agentId || s.agentId === normalizeAgentId(query.agentId))), query.cursor, query.limit),
        get: async (id) => route(await session(id)),
        findByKey: async (key) => route(required(await store.getSessionByKey(key), 'SESSION_NOT_FOUND')),
        create: async (input, options) => {
          assertCreateSessionFullAccess(input)
          return (await createLocalSession(d, input, options)).session
        },
        update: async (id, input) => {
          await assertUpdateSessionFullAccess(id, input)
          return required(await updateSessionSettings(store, id, input), 'SESSION_NOT_FOUND')
        },
        delete: async (id) => { if (!await store.deleteSession(id)) throw error('SESSION_NOT_FOUND') },
        getConversation: async (id, input) => {
          const snapshot = required(await store.getConversationSnapshot(id, input.before, input.limit ?? 20), 'SESSION_NOT_FOUND')
          const statistics = await d.telemetry?.sessionStatistics(snapshot.session.agentId, id)
          return { sessionId: id, mode: snapshot.session.mode, runs: snapshot.runs.map((source) => projectConversationRun(source, snapshot.session)),
            activeRunId: snapshot.activeRunId, inputQueue: snapshot.inputQueue, currentTaskGroup: snapshot.currentTaskGroup, nextCursor: snapshot.nextCursor,
            contextUsage: { contextTokens: null, measurement: null, inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
              totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 0, ...statistics?.contextUsage, contextWindow: snapshot.contextWindow },
            performance: statistics?.performance ?? { averageFirstTokenMs: null, tokensPerSecond: null }, capabilities: capabilities(snapshot.session) }
        },
        listMessages: async (id, query) => {
          const s = await session(id), limit = bounded(query.limit ?? 100, 1000), after = query.after ?? '0'
          if (!/^(0|[1-9]\d*)$/.test(after) || BigInt(after) > 9223372036854775807n) throw error('INVALID_ARGUMENTS')
          const rows = await store.getMessagesBySession(id, after, limit)
          const items = await Promise.all(rows.map(async (message) => {
            const r = await store.getRun(message.runId)
            let origin: import('@keiko/protocol').RunExecutionSnapshot['origin'] | null = null
            if (r?.sessionId === id) { try { assertRunExecutionSessionBinding(r.execution, s); origin = r.execution.origin } catch { /* 无法核验的来源保持未知。 */ } }
            return { ...message, origin }
          }))
          return { items, nextCursor: items.length === limit ? items.at(-1)!.recordId : null }
        },
        listFiles: async (id) => {
          await session(id)
          return list(await required(d.sandboxFiles).listFiles(id))
        },
        listFilePage: async (id, query) => {
          await session(id)
          return required(d.sandboxFiles).listFilePage(id, query)
        },
        uploadFile: async (id, input, options) => {
          await session(id)
          return required(d.sandboxFiles).uploadFile({
            sessionId: id,
            fileName: input.fileName,
            mimeType: input.mimeType,
            bytes: Buffer.from(input.bytes),
            ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
          })
        },
        inputs: {
          get: (id) => inputs().snapshot(id),
          enqueue: async (id, input, options) => {
            const existing = await store.getSession(id)
            if (existing) assertSessionFullAccess(existing)
            return { inputRef: await inputs().submit(id, parseSessionInputPayload(input), options.idempotencyKey), queue: await inputs().snapshot(id) }
          },
          edit: async (id, input) => {
            const existing = await store.getSession(id)
            if (existing) assertSessionFullAccess(existing)
            const { inputRef, revision, ...payload } = input
            await inputs().edit(id, inputRef, revision, parseSessionInputPayload(payload))
            return inputs().snapshot(id)
          },
          cancel: async (id, input) => { await inputs().cancel(id, input.inputRef, input.revision); return inputs().snapshot(id) },
          steer: async (id, input) => {
            const existing = await store.getSession(id)
            if (existing) assertSessionFullAccess(existing)
            await inputs().steer(id, input.inputRef, input.revision, input.runId)
            return inputs().snapshot(id)
          },
          resume: async (id) => {
            const existing = await store.getSession(id)
            if (existing) assertSessionFullAccess(existing)
            await inputs().resumeQueue(id)
            return inputs().snapshot(id)
          },
          watch: () => { throw error('FEATURE_UNSUPPORTED') },
        },
      },
      runs: {
        start: async (input, options) => {
          const s = await session(input.sessionId), parts = parseSessionKey(s.sessionKey)
          assertSessionFullAccess(s)
          await store.assertSessionUsable(s.id)
          if (parts.kind !== 'local') throw error('SESSION_CHANNEL_MISMATCH')
          const payload = parseSessionInputPayload({ input: input.input, commandSpans: input.commandSpans, ...(input.attachmentIds ? { attachmentIds: input.attachmentIds } : {}), ...(input.references ? { references: input.references } : {}) })
          return d.runtime.start({ sessionId: s.id, ...payload, idempotencyKey: options.idempotencyKey,
            execution: { version: 1, runtimeKey: s.sessionKey, baseSessionKey: s.sessionKey, origin: { kind: 'local' } } })
        },
        get: async (id) => { const r = await run(id); return { run: r, pendingApproval: r.status === 'waiting_approval' ? await store.getPendingApprovalByRun(id) : null,
          pendingQuestion: r.status === 'waiting_input' ? await store.getPendingQuestionByRun(id) : null } },
        edit: async (id, input, options) => {
          await assertRunFullAccess(id)
          const commandSpans = input.commandSpans === undefined ? undefined : parseCommandSpans(input.input, input.commandSpans)
          return d.runtime.reopen(id, { kind: 'edit', input: input.input, idempotencyKey: options.idempotencyKey,
            ...(input.attachmentIds !== undefined ? { attachmentIds: parseChatAttachmentIds(input.attachmentIds) } : {}),
            ...(commandSpans !== undefined ? { commandSpans } : {}),
            ...(input.references !== undefined ? { references: parseContentReferences(input.references, input.input, commandSpans) } : {}) })
        },
        continue: async (id, options) => {
          await assertRunFullAccess(id)
          return d.runtime.reopen(id, { kind: 'continue', idempotencyKey: options.idempotencyKey })
        },
        cancel: (id) => d.runtime.cancel(id),
        resume: async (id) => {
          await assertRunFullAccess(id)
          return d.runtime.resume(id)
        },
        listEvents: async (id, input) => {
          const r = required(await store.getRunState(id), 'RUN_NOT_FOUND'), after = input.after ?? 0
          if (!Number.isSafeInteger(after) || after < 0 || after > await store.getLastEventSeq(id)) throw error('INVALID_ARGUMENTS')
          const events = await store.getEvents(id, after, bounded(input.limit ?? 50, 100)), nextCursor = events.at(-1)?.seq ?? after
          return readExtensionResult('runs.listEvents', { events, tools: await store.listToolInvocationsByRun(id), nextCursor,
            done: isRunTerminalStatus((await store.getRunState(id) ?? r).status) && nextCursor >= await store.getLastEventSeq(id) })
        },
        watch: () => { throw error('FEATURE_UNSUPPORTED') },
      },
      approvals: { resolve: async (id, decision) => {
        if (decision !== 'approve' && decision !== 'reject') throw error('INVALID_ARGUMENTS')
        const approval = required(await store.getApproval(id), 'APPROVAL_NOT_FOUND'), r = await run(approval.runId)
        await store.assertSessionUsable(r.sessionId)
        const now = new Date().toISOString()
        if (approval.status === 'expired' || approval.status === 'pending' && Date.now() >= Date.parse(approval.expiresAt)) {
          if (approval.status === 'pending') await store.expireApprovalAtomic(id, now)
          throw error('APPROVAL_EXPIRED')
        }
        const result = await store.resolveApprovalAtomic({ approvalId: id, decision, resolvedAt: now,
          event: { runId: r.id, seq: 0, type: 'approval.resolved', timestamp: now, data: { approvalId: id, decision } } })
        void d.runtime.resume(r.id).catch(() => undefined)
        return required(result, 'APPROVAL_NOT_FOUND')
      } },
      questions: { answer: async (input) => {
        const question = required(await store.getQuestion(input.runId, input.questionId), 'QUESTION_NOT_FOUND')
        const { runId, questionId, ...answer } = input
        const resolved = await store.resolveQuestionAtomic(runId, questionId, parseQuestionResolution(question, answer))
        void d.runtime.resume(runId).catch(() => undefined)
        return resolved
      } },
      plans: { list: async (id) => list(await required(d.plans).list(id)), get: (id, planId) => required(d.plans).get(id, planId),
        download: async (id, planId) => { const result = await required(d.plans).download(id, planId); return { bytes: new TextEncoder().encode(result.content), mimeType: 'text/markdown', fileName: result.fileName } } },
      attachments: { getLimits: async () => ({ ...CHAT_IMAGE_LIMITS, attachmentLimits: CHAT_ATTACHMENT_LIMITS }),
        upload: (id, input) => required(d.attachments).upload(id, Buffer.from(input.bytes), input.mimeType, input.fileName),
        get: async (id, attachmentId) => {
          if (!d.attachments && isFileAttachmentId(attachmentId)) {
            const result = await required(d.sandboxFiles).readFileContent(id, attachmentId)
            return { bytes: result.bytes, mimeType: result.attachment.mimeType, fileName: result.attachment.fileName }
          }
          const result = await required(d.attachments).content(id, attachmentId)
          return { bytes: result.bytes, mimeType: result.attachment.mimeType, fileName: result.attachment.fileName }
        } },
      projects: {
        list: async (query) => list(await store.listProjects(query.agentId ? agent(query.agentId).id : undefined)),
        get: async (id) => required(await store.getProject(id), 'PROJECT_NOT_FOUND'),
        create: async (raw) => {
          const input = parseCreateProjectInput(raw)
          const now = new Date().toISOString(), agentId = input.agentId ? agent(input.agentId).id : undefined
          return store.createProject({ ...input, id: `project_${crypto.randomUUID()}`, agentId,
            directory: d.workspaceService.resolveWorkingDirectory(input.directory),
            additionalDirectories: input.additionalDirectories?.map((value) => d.workspaceService.resolveWorkingDirectory(value)) ?? [], createdAt: now, updatedAt: now })
        },
        update: async (id, raw) => { const input = parseProjectUpdate(raw); return required(await store.updateProject(id, { ...input,
          ...(input.agentId ? { agentId: agent(input.agentId).id } : {}), ...(input.directory ? { directory: d.workspaceService.resolveWorkingDirectory(input.directory) } : {}),
          ...(input.additionalDirectories ? { additionalDirectories: input.additionalDirectories.map((value) => d.workspaceService.resolveWorkingDirectory(value)) } : {}) }), 'PROJECT_NOT_FOUND') },
        delete: async (id) => { if (!await store.deleteProject(id)) throw error('PROJECT_NOT_FOUND') },
      },
      worktrees: { list: (id) => required(d.worktrees).list(id), create: (id, input) => required(d.worktrees).create(id, input),
        previewDeletion: (id, input) => required(d.worktrees).preview(id, input.path), delete: (id, input) => required(d.worktrees).remove(id, input) },
      workspace: {
        getGitStatus: async (input) => readGitStatus((await workspace(input.agentId, input.path, input)).directory),
        listFileMentions: async (input) => { const value = await workspace(input.agentId, input.path, input); return listFileMentions(value.directory, input.query ?? '', value.excluded) },
        previewFile: async (input) => { const value = await workspace(input.agentId, input.directory, input); return readFilePreview(value.directory, input.filePath, value.excluded) },
        pickDirectory: async (input) => { const result = await pickDirectoryNative(input.prompt); return { path: result.path ?? null, cancelled: result.cancelled ?? !result.path } },
      },
      skills: { list: async (id, input) => {
        const a = agent(id)
        if ((a.executionMode ?? 'host') === 'sandbox') {
          return { agentId: a.id, directorySelection: 'agent' as const, skills: [], diagnostics: [] }
        }
        const mode = await resolveDirectoryAccessMode(a, store, input, directoryAccessOptions(input.permissionMode))
        const directorySelection = input.directory === undefined ? 'agent' : 'current', directory = input.directory === undefined ? a.workspace : input.directory
        const workingDirectory = directory ? d.workspaceService.resolveWorkingDirectory(directory, mode) : null
        return d.skillCatalog ? { ...await d.skillCatalog.list({ agentId: a.id, workingDirectory }), directorySelection }
          : { agentId: a.id, directorySelection, skills: [], diagnostics: [] }
      } },
      models: { providers: {
        list: async () => list(models().listProviders().map(redactProvider)), create: async (input) => redactProvider(models().createProvider(input)),
        update: async (id, input) => redactProvider(models().updateProvider(id, input)), delete: async (id) => models().deleteProvider(id),
        discover: async (id) => list(await models().discoverModels(id)),
      }, create: async (id, input) => models().createModel(id, input), update: async (id, modelId, input) => models().updateModel(id, modelId, input),
      delete: async (id, modelId) => models().deleteModel(id, modelId), getThinkingDefaults: async (id, modelId) => models().getThinkingDefaults(id, modelId) },
      mcp: { servers: { list: async () => list(await mcp().listServers()), get: async (id) => { const result = await mcp().getServer(id); return { ...result, tools: [...result.tools] } },
        create: (input) => mcp().createServer(input), update: (id, input) => mcp().updateServer(id, input), delete: (id, input) => mcp().deleteServer(id, input.expectedVersion), test: (id) => mcp().testServer(id) },
        tools: { list: async (id) => { const result = await mcp().listTools(id); return { ...result, tools: [...result.tools] } },
          refresh: async (id) => { const result = await mcp().discoverServer(id); return { tools: [...result.tools], warnings: [...result.warnings] } } } },
      memory: { getInfo: (id) => memory().getInfo(agent(id).id), documents: { list: async (id) => list(await memory().listDocuments(agent(id).id)),
        get: (id, location) => memory().getDocument(agent(id).id, location), write: (id, input) => memory().write(agent(id).id, input), delete: (id, input) => memory().delete(agent(id).id, input) },
        search: (id, input) => required(d.recall).search(access(id), input, managementMemoryGuard()), getFragment: (id, input) => required(d.recall).get(access(id), input, managementMemoryGuard()),
        history: { search: (id, input) => required(d.recall).searchHistory(access(id), input, managementMemoryGuard()), get: (id, input) => required(d.recall).getHistory(access(id), input, managementMemoryGuard()) },
        explain: (id, input) => required(d.recall).explain(access(id), input, managementMemoryGuard()),
        getRecallAudit: (id, runId) => readMemoryRecallAudit(required(d.memoryFacts), agent(id).id, runId),
        curations: { create: (id, input) => curations().create(agent(id).id, input), list: async (id, input) => { const result = await curations().list(agent(id).id, input.before, input.limit); return { items: result.jobs, nextCursor: result.nextCursor, control: result.control } },
          preview: (id, jobId) => curations().preview(agent(id).id, jobId), apply: (id, jobId, input) => curations().apply(agent(id).id, jobId, input),
          cancel: (id, jobId, input) => curations().cancel(agent(id).id, jobId, input.expectedRevision), discard: (id, jobId, input) => curations().discard(agent(id).id, jobId, input.expectedRevision), rebaseline: (id) => curations().rebaseline(agent(id).id) } },
      channels: { accounts: { list: async () => list(await required(d.channelManager).listAccounts()) }, wecom: {
        getConfiguration: async () => required(d.channelConfiguration).getWecomConfiguration(), updateConfiguration: (input) => required(d.channelConfiguration).updateWecomConfiguration(input),
        setCredential: (id, input) => required(d.channelConfiguration).updateWecomCredential(id, input) } },
      jobs: { list: async (input) => { if (input.type && input.type !== 'agent.delete') throw error('INVALID_ARGUMENTS'); const limit = bounded(input.limit ?? 50, 100), rows = jobs().store.list({ ...input, type: 'agent.delete', limit }); return { items: rows.map((value) => jobs().summary(value)), nextCursor: rows.length === limit ? rows.at(-1)!.id : null } },
        get: async (id) => jobs().summary(job(id)), findAgentDeletion: async (id, key) => {
          const requestKey = crypto.createHash('sha256').update(JSON.stringify(key)).digest('hex')
          const value = jobs().store.byType('agent.delete').find((value) => { const args = agentDeleteArgs(value); return args.agentId === normalizeAgentId(id) && args.requestKey === requestKey })
          return value ? jobs().summary(value) : null
        }, retry: async (id) => { job(id); const result = await jobs().executeNow(id, true); await required(d.agentDeletion).requireSuccess(result); return result }, cancel: async (id) => jobs().cancel(job(id).id) },
      telemetry: {
        listRunTraces: async (id, input) => { const r = await run(id); await store.assertSessionUsable(r.sessionId); return required(d.telemetry).list({ ...input, runId: id }) },
        getRunTrace: async (id, traceId, input) => { const r = await run(id); await store.assertSessionUsable(r.sessionId); const page = required(await required(d.telemetry).getTrace(traceId, input.cursor, input.limit, id), 'TRACE_NOT_FOUND'); return { ...page, spans: page.spans.map((span) => runSpan(span, id)) } },
        listRunSpanEvents: async (id, traceId, spanId, input) => {
          const r = await run(id); await store.assertSessionUsable(r.sessionId)
          const telemetry = required(d.telemetry)
          let cursor: string | undefined, owned = false
          do { const page = required(await telemetry.getTrace(traceId, cursor, 100, id), 'TRACE_NOT_FOUND'); owned = page.spans.some((span) => span.context.spanId === spanId && exclusiveRun(span.attributes['keiko.run.id'], id)); cursor = page.nextCursor ?? undefined } while (!owned && cursor)
          if (!owned) throw error('TRACE_NOT_FOUND')
          const page = required(await telemetry.getEvents(traceId, spanId, input.after, input.limit), 'TRACE_NOT_FOUND')
          return { ...page, events: page.events.filter((event) => !event.attributes['keiko.run.id'] || event.attributes['keiko.run.id'] === id) }
        },
      },
      gateway: {
        getStatus: async () => {
          const { instanceId, version, state, platform, sandbox } = required(d.getGatewayStatus)()
          return {
            instanceId,
            version,
            state,
            ...(platform ? { platform } : {}),
            ...(sandbox ? { sandbox } : {}),
          }
        },
      },
    }
  }
}

function error(code: string): KeikoError { return new KeikoError({ code, message: code, outcome: 'not-dispatched' }) }
function required<T>(value: T | null | undefined, code = 'FEATURE_UNSUPPORTED'): T { if (value == null) throw error(code); return value }
function bounded(value: number, max: number): number { if (!Number.isSafeInteger(value) || value < 1 || value > max) throw error('INVALID_ARGUMENTS'); return value }
function list<T>(items: readonly T[]): ListResult<T> { return { items, nextCursor: null } }
function paginate<T extends { id: string }>(items: readonly T[], cursor?: string, limit?: number): ListResult<T> {
  const index = cursor === undefined ? -1 : items.findIndex((item) => item.id === cursor)
  if (cursor !== undefined && index < 0) throw error('INVALID_ARGUMENTS')
  const remaining = items.slice(index + 1), page = limit === undefined ? remaining : remaining.slice(0, bounded(limit, 1000))
  return { items: page, nextCursor: page.length < remaining.length ? page.at(-1)!.id : null }
}
function redactProvider(provider: import('@keiko/protocol/gateway').ModelProviderView): import('@keiko/protocol/extension').ModelProviderView {
  const { apiKey: _secret, ...view } = provider
  return view
}

/** 共享 Span 只保留拓扑；禁止用 Run 查询取回其他执行的属性、事件和跨 Trace links。 */
function exclusiveRun(value: unknown, runId: string): boolean {
  return value === runId || Array.isArray(value) && value.length === 1 && value[0] === runId
}
function runSpan(span: import('@keiko/protocol').TelemetrySpan, runId: string): import('@keiko/protocol').TelemetrySpan {
  if (!exclusiveRun(span.attributes['keiko.run.id'], runId)) return { ...span, name: 'keiko.ancestor', statusCode: 'UNSET', statusDescription: undefined,
    attributes: {}, events: [], links: [], resource: { attributes: {} }, scope: { name: 'keiko.ancestor', attributes: {} } }
  return { ...span, links: [], events: span.events.filter((event) => event.attributes['keiko.run.id'] === undefined || exclusiveRun(event.attributes['keiko.run.id'], runId)) }
}
