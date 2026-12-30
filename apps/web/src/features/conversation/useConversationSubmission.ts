import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AccessMode, AgentExecutionMode, ContentReference, CommandSpan, Run, Session, SessionInputSnapshot, SessionMode, ThinkingLevel } from '@keiko/protocol/domain'
import { assertContentReferenceCommand, canSyncWebReply, classifyInput, isAutomationFollowupText, parseCommandSpans } from '@keiko/protocol/domain'
import { toast } from 'sonner'
import { prepareDraftReferences } from '../../models/conversation/content-reference-draft.js'
import { uploadChatAttachments, type LocalConversationAttachment } from '../../models/conversation/chat-attachments.js'
import { gatewayCapabilitiesStore } from '../../models/gateway/capabilities-store.js'
import type { ConversationSendRequest, LocalConversationInput } from '../../models/conversation/conversation-submission.js'
import { submitPlanImplementation, type PlanImplementationRequest } from '../../models/conversation/plan-implementation.js'
import { promptDraftStore } from '../../models/conversation/prompt-draft-store.js'
import { createUuid } from '../../ui/uuid.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { assertInlineReferencesAvailable, gatewayClient, createSession, isInlineCommandsAvailable } from '../../models/gateway/api.js'
import { appStore } from '../../models/workspace/app-store.js'

interface SubmissionOptions {
  draftKey: string
  session: Session | null
  agentId: string | null
  /** 预期执行模式（仅用于核对新建会话与目标智能体一致，不作为创建覆盖值发送给服务端）。 */
  expectedExecutionMode?: AgentExecutionMode
  /** 当前会话或新建草稿选定的模型，提交期间固定为本次选择。 */
  modelId?: string
  thinkingLevel?: ThinkingLevel
  projectId: string | null
  workDirectory: string | null
  sessionMode: SessionMode
  permissionMode: AccessMode | null
  canStartRun: boolean
  /** 独立自动化输出不走队列；明确拒绝时不消费输入框草稿。 */
  automationFollowup?: boolean
  /** 方案实施只允许在已加载、可直接发起任务且无待处理输入的本地会话。 */
  canImplementPlan: boolean
  /** 渠道会话总是入队，本地会话在忙碌时排队。 */
  queueInputs: boolean
  targetInboxId?: string
  onTargetInvalid?: () => void
  /** 冲突或异常兜底时的全量会话刷新。 */
  refresh: () => Promise<void>
  /** 正常发送受理后的轻量增量刷新；省略时回退至 refresh。 */
  refreshAfterSend?: () => Promise<void>
  onCreated: (sessionId: string) => void
  onQueued: (snapshot: SessionInputSnapshot) => void
  onBusy: (reason: string | null) => void
}

/** 草稿发送后立即由时间线接管；校验未通过时不消费草稿。 */
export interface ConversationDraftSubmission {
  input: string
  workDirectory: string | null
  attachments: readonly LocalConversationAttachment[]
  /** 草稿原样传入；校验和省略空白批注只作用于提交副本。 */
  references: readonly ContentReference[]
  commandSpans?: readonly CommandSpan[]
  thinkingLevel?: ThinkingLevel
  onPresented: () => void
}

/** 当前提交门禁；runId 只取自受理回执，可在正式快照到达前用于中止。 */
export interface PendingConversationInput {
  sessionId: string | null
  isControl: boolean
  runId?: string
  localMessageId?: string
  /** 首次插入可见气泡才发出滚底意图，受理、重试和失败不重复发出。 */
  scrollId?: string
}

/**
 * 普通消息在本地空闲时直接创建任务，忙碌或在渠道会话中则持久排队；卡片动作独立提交。
 * 只有正式回执能关联 Run，未知结果保留原请求供显式重试。导航只阻止影响当前页面的回调。
 */
export function useConversationSubmission(options: SubmissionOptions) {
  const controlRetry = useRef<ConversationSendRequest | undefined>(undefined)
  const implementationRetries = useRef(new Map<string, PlanImplementationRequest>())
  const inFlight = useRef(false)
  const uploadController = useRef<AbortController | null>(null)
  const creating = useRef(false)
  const navigation = useRef({ epoch: 0 })
  const alive = useRef(true)
  const selection = useRef(options)
  useLayoutEffect(() => { selection.current = options }, [options])
  const [pending, setPending] = useState<PendingConversationInput | null>(null)
  const pendingRunId = useRef<string | undefined>(undefined)
  const updatePending = useCallback((value: PendingConversationInput | null) => {
    pendingRunId.current = value?.runId
    setPending(value)
  }, [])

  useEffect(() => {
    const nav = navigation.current
    alive.current = true
    const unsubscribe = appStore.subscribe((state, previous) => {
      if (state.currentSessionId !== previous.currentSessionId) {
        nav.epoch += 1
        if (!creating.current) {
          uploadController.current?.abort()
          updatePending(null)
        }
      } else if (pendingRunId.current && state.conversationRuns !== previous.conversationRuns &&
          state.conversationRuns.some((view) => view.run.id === pendingRunId.current)) {
        updatePending(null)
      }
    })
    return () => { alive.current = false; nav.epoch += 1; uploadController.current?.abort(); unsubscribe() }
  }, [updatePending])

  const submit = useCallback(async ({ input, workDirectory, attachments = [], thinkingLevel, references: rawReferences, commandSpans,
    onPresented, editedRun, editedIds, continuedRun, retryId }: Pick<ConversationDraftSubmission, 'input'> &
      Partial<Omit<ConversationDraftSubmission, 'input'>> & {
        editedRun?: Run; editedIds?: readonly string[]; continuedRun?: Run; retryId?: string
      }): Promise<boolean> => {
    if (inFlight.current || pendingRunId.current) return false
    const options = selection.current
    let key = options.draftKey
    const drafts = promptDraftStore.getState()
    const entries = drafts.localMessages[key]
    if (entries?.some((item) => item.status === 'sending')) return false
    const retry = retryId ? entries?.find((item) => item.id === retryId) : undefined
    if (retryId && retry?.status !== 'failed') return false
    const previous = retry?.status === 'failed' ? retry : undefined
    const isControl = Boolean(editedRun || continuedRun)
    if (previous) { input = previous.input; attachments = previous.attachments; rawReferences = previous.references; commandSpans = previous.commandSpans }
    const count = editedIds?.length ?? editedRun?.attachments?.length ?? attachments.length
    if (options.automationFollowup && (isControl || count || rawReferences?.length || commandSpans?.length || !isAutomationFollowupText(input))) {
      toast.error('追问仅支持文字，不支持斜杠指令')
      return false
    }
    let references: readonly ContentReference[]
    try {
      commandSpans = parseCommandSpans(input, commandSpans)
      references = prepareDraftReferences(rawReferences ?? editedRun?.references, input, commandSpans)
      assertInlineReferencesAvailable(references, editedRun?.references)
      if ((commandSpans.length || editedRun?.commandSpans?.length) && !isInlineCommandsAvailable()) throw new Error('当前 Gateway 不支持命令标签，请先升级')
      assertContentReferenceCommand(input, references, commandSpans, count)
      const capabilities = gatewayCapabilitiesStore.getState()
      if (count && options.expectedExecutionMode === 'sandbox' && !capabilities.sandboxChatAttachments) {
        throw new Error('请升级 Gateway 后再发送沙盒会话附件')
      }
      if (count && options.expectedExecutionMode !== 'sandbox' && !capabilities.chatAttachments &&
          (attachments.some((item) => item.kind === 'file') || classifyInput(input, commandSpans).control === '/plan')) {
        throw new Error('请升级 Gateway 后再发送文件或使用 /plan 携带附件')
      }
    } catch (cause) { toast.error((cause as Error).message); return false }
    if (!input.trim() && !count && !references.length) return false

    inFlight.current = true
    const controller = new AbortController()
    uploadController.current = controller
    let epoch = navigation.current.epoch
    let target = options.session
    const isCurrent = () => alive.current && navigation.current.epoch === epoch &&
      appStore.getState().currentSessionId === (target?.id ?? null) &&
      (target !== null || (selection.current.draftKey === options.draftKey && selection.current.agentId === options.agentId &&
        selection.current.workDirectory === options.workDirectory && selection.current.permissionMode === options.permissionMode))
    const selectedThinkingLevel = thinkingLevel ?? options.thinkingLevel
    const prepared = [...attachments]
    let request = isControl ? controlRetry.current : previous?.request
    const targetInboxId = previous ? previous.targetInboxId : canSyncWebReply(input, commandSpans) ? options.targetInboxId : undefined
    const queued = !options.automationFollowup && (request?.queued ?? (options.queueInputs && !isControl))
    // 收到明确拒绝前，人工续聊草稿仍保留在输入框；未知结果只允许按原键重试。
    let keepFollowupDraft = Boolean(options.automationFollowup && !previous)
    let local: LocalConversationInput | null = null
    const failLocal = (error: string) => {
      const entry = local
      if (!entry) return
      drafts.updateLocalMessage(key, entry.id, (message) => message.status === 'sending'
        ? { ...entry, attachments: prepared, status: 'failed', error, request } : message)
    }

    try {
      if (!isCurrent()) return false
      options.onBusy(null)
      const storeBeforeSend = appStore.getState()
      local = isControl ? null : {
        id: previous?.id ?? `local:${createUuid()}`,
        afterRunId: previous ? previous.afterRunId : (storeBeforeSend.conversationSessionId === (target?.id ?? null)
          ? storeBeforeSend.conversationRuns.at(-1)?.run.id ?? null : null),
        createdAt: previous?.createdAt ?? new Date().toISOString(),
        input, references, commandSpans, attachments, targetInboxId, queued,
      }
      const localMessageId = local?.id
      const scrollId = previous ? undefined : localMessageId
      updatePending({ sessionId: target?.id ?? null, isControl: isControl || queued, localMessageId, scrollId })
      if (local) {
        const sending = { ...local, status: 'sending' as const }
        if (previous) drafts.updateLocalMessage(key, local.id, () => sending)
        else drafts.addLocalMessage(key, sending)
        if (!keepFollowupDraft) onPresented?.()
      }
      if (editedRun && (!target || editedRun.sessionId !== target.id)) throw new Error('编辑消息的会话已变化')
      if (continuedRun && (!target || continuedRun.sessionId !== target.id)) throw new Error('接续对话的会话已变化')
      if (!target) {
        if (!options.agentId) throw new Error('未找到可用的智能体，无法开始任务')
        const expectSandbox = options.expectedExecutionMode === 'sandbox'
        const projectId = expectSandbox ? null : options.projectId
        const effectiveDir = expectSandbox ? null : (workDirectory === undefined ? options.workDirectory : workDirectory)
        // 不传 executionMode 覆盖值，由 Gateway 按目标智能体自动继承并固化；返回后核对一致才启动 Run。
        const created = await createSession({
          agentId: options.agentId,
          mode: expectSandbox ? 'normal' : options.sessionMode,
          permissionMode: options.permissionMode,
          modelId: options.modelId ?? null,
          thinkingLevel: selectedThinkingLevel ?? null,
          ...(expectSandbox ? {} : { workDirectory: effectiveDir }),
          ...(projectId ? { projectId } : {}),
        })
        if (!isCurrent()) return false
        if (options.expectedExecutionMode && (created.executionMode ?? 'host') !== options.expectedExecutionMode) {
          throw new Error('新建会话的执行模式与所选智能体预期不一致，已取消发起任务，请刷新页面后重试。')
        }
        const sessionKey = `session:${created.id}`
        creating.current = true
        try { appStore.getState().addSession(created) } finally { creating.current = false }
        drafts.moveDraft(key, sessionKey)
        if (local) drafts.updateLocalMessage(key, local.id, (message) => message, sessionKey)
        key = sessionKey
        target = created
        epoch = navigation.current.epoch
        options.onCreated(created.id)
        updatePending({ sessionId: created.id, isControl: isControl || queued, localMessageId, scrollId })
      } else if (!options.canStartRun) {
        throw new Error('当前会话暂不可发起任务')
      }

      // 回执未知时原清单全部已有 ID；先原样重放幂等请求，不重传文件或改投队列。
      const sessionId = target.id
      const attachmentIds = editedIds ?? editedRun?.attachments?.map((item) => item.id) ??
        await uploadChatAttachments(sessionId, prepared, (item) => gatewayClient.uploadAttachment(sessionId, item.file, item.file.name,
          { idempotencyKey: 'chat_' + item.id, signal: controller.signal }))
      if (!isCurrent() || controller.signal.aborted) return false
      const signature = JSON.stringify([target.id, input, ...(commandSpans.length ? [commandSpans] : []), attachmentIds, references, editedRun?.id, continuedRun?.id, targetInboxId])
      if (!request || request.signature !== signature || request.queued !== queued) {
        request = { signature, key: `desktop_${createUuid()}`, queued }
      }
      if (isControl) controlRetry.current = request

      if (request.queued) {
        const { queue } = await gatewayClient.submitSessionInput(target.id, { input, attachmentIds, references, ...(commandSpans.length ? { commandSpans } : {}), targetInboxId }, request.key)
        if (isCurrent()) options.onQueued(queue)
        if (local) drafts.updateLocalMessage(key, local.id, () => null)
        if (options.modelId) appStore.getState().setLastModelSelection(options.modelId, selectedThinkingLevel)
        if (isCurrent()) { updatePending(null); void (options.refreshAfterSend ?? options.refresh)().catch(() => undefined) }
        return true
      }
      const handle = continuedRun
        ? await gatewayClient.continueRun(continuedRun.id, request.key)
        : editedRun ? await gatewayClient.editRun(editedRun.id, input, request.key, attachmentIds, references,
          commandSpans.length || editedRun.commandSpans?.length ? commandSpans : undefined)
          : await gatewayClient.startRun(target.id, input, request.key, attachmentIds, references, commandSpans)
      if (keepFollowupDraft) { onPresented?.(); keepFollowupDraft = false }
      if (isControl) controlRetry.current = undefined
      const store = appStore.getState()
      const submittedSessionId = target.id
      const hasRun = store.conversationSessionId === submittedSessionId && store.conversationRuns.some((view) => view.run.id === handle.runId)
      const entry = local
      if (entry) drafts.updateLocalMessage(key, entry.id, () => hasRun
        ? { id: entry.id, runId: handle.runId, status: 'linked' }
        : { ...entry, attachments: prepared, runId: handle.runId, status: 'accepted' })
      if (options.modelId) store.setLastModelSelection(options.modelId, selectedThinkingLevel)
      const storedSession = store.sessions.find((item) => item.id === submittedSessionId)
      if (storedSession && classifyInput(input, commandSpans).plan) store.updateSessionInStore({ ...storedSession, mode: 'plan' })
      // 受理后的快照读取失败不是发送失败，禁止据此创建另一条消息。
      if (isCurrent()) {
        updatePending(hasRun ? null : { sessionId: submittedSessionId, runId: handle.runId, isControl, localMessageId, scrollId })
        void (options.refreshAfterSend ?? options.refresh)().catch(() => undefined)
      }
      return true
    } catch (cause) {
      const error = cause as Error & { code?: string; status?: number; unavailableAttachmentIds?: readonly string[] }
      const code = error.code ?? ''
      const busy = code === 'WORKSPACE_BUSY' || code === 'SESSION_BUSY'
      if (code === 'ATTACHMENT_NOT_FOUND' && error.unavailableAttachmentIds?.length && request) {
        const missing = new Set(error.unavailableAttachmentIds)
        for (const [index, item] of prepared.entries()) {
          if (item.uploaded && missing.has(item.uploaded.attachment.id)) prepared[index] = { ...item, uploaded: undefined }
        }
        // 下一次显式重试补传缺项；清单变化由签名检查分配新请求键，保留投递方式。
      }
      if (busy) { request = undefined; if (isControl) controlRetry.current = undefined }
      const unknownOutcome = Boolean(request && code !== 'ATTACHMENT_STORAGE_FULL' && (!error.status || error.status >= 500))
      if (keepFollowupDraft && unknownOutcome) { onPresented?.(); keepFollowupDraft = false }
      const detail = controller.signal.aborted ? '发送已中断，可以重试。' : busy
        ? '当前会话已有未结束的任务，请稍后重试。' : code === 'MODEL_NOT_FOUND'
          ? formatErrorCode(code).detail : unknownOutcome ? '未收到服务端的发送确认，可以重试。' : error.message
      if (!keepFollowupDraft) failLocal(detail)
      if (isCurrent()) {
        updatePending(null)
        if (targetInboxId && targetInboxId === selection.current.targetInboxId && (code === 'CHANNEL_ROUTE_INVALID' || code === 'PERMISSION_DENIED')) {
          selection.current.onTargetInvalid?.()
        }
        if (busy) {
          options.onBusy(detail)
          if (!local || keepFollowupDraft) toast.error(detail)
          void options.refresh().catch(() => undefined)
        } else if (code === 'RUN_CONTINUATION_CONFLICT' || code === 'MESSAGE_EDIT_CONFLICT') {
          toast.error(code === 'RUN_CONTINUATION_CONFLICT' ? '对话已变化，请刷新后继续最后一轮任务' : '消息已变化，请刷新后编辑最后一条用户消息')
          void options.refresh().catch(() => undefined)
        } else if (!local || keepFollowupDraft) toast.error(`发起任务失败：${detail}`)
      }
      return false
    } finally {
      // 安全拒绝不留下乐观消息；已转移正文的正常发送或未知回执失败仍可从时间线重试。
      if (keepFollowupDraft && local) drafts.updateLocalMessage(key, local.id, () => null)
      else failLocal('发送已中断，可以重试。')
      if (alive.current && !pendingRunId.current) updatePending(null)
      inFlight.current = false
      if (uploadController.current === controller) uploadController.current = null
    }
  }, [updatePending])

  const send = useCallback((draft: ConversationDraftSubmission) => submit(draft), [submit])
  const resend = useCallback((run: Run, input: string, references: readonly ContentReference[], commandSpans: readonly CommandSpan[], editedIds: readonly string[]) => submit({ input, references, commandSpans, editedRun: run, editedIds }), [submit])
  const continueRun = useCallback((run: Run) => submit({ input: '继续', continuedRun: run }), [submit])
  const retry = useCallback((id: string) => submit({ input: '', retryId: id }), [submit])
  /** 卡片动作只占用提交门禁。发送失败不写入草稿或时间线，网络疑义只在用户重按时重试。 */
  const implementPlan = useCallback(async (planId: string, run: Run) => {
    const options = selection.current
    const sessionId = run.sessionId
    if (inFlight.current || pendingRunId.current || options.session?.id !== sessionId || !options.canImplementPlan ||
        promptDraftStore.getState().localMessages[options.draftKey]?.some((entry) => entry.status === 'sending')) return false
    const controller = new AbortController()
    const epoch = navigation.current.epoch
    const isCurrent = () => alive.current && navigation.current.epoch === epoch && appStore.getState().currentSessionId === sessionId
    inFlight.current = true
    uploadController.current = controller
    updatePending({ sessionId, isControl: true })
    try {
      options.onBusy(null)
      const result = await submitPlanImplementation(sessionId, planId, implementationRetries.current, {
        assertAvailable: () => {
          const store = appStore.getState()
          const session = store.sessions.find((item) => item.id === sessionId)
          if (!isCurrent() || controller.signal.aborted) throw new Error('原会话已切换。')
          if (!selection.current.canImplementPlan || !store.isGatewayHealthy || session?.status !== 'active' ||
              (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) || store.activeRun) {
            throw new Error('当前会话无法直接发起实施，请稍后重试。')
          }
        },
        readPlan: () => gatewayClient.getSessionPlan(sessionId, planId, controller.signal),
        readSession: () => gatewayClient.getSession(sessionId),
        newKey: () => `desktop_${createUuid()}`,
        dispatch: ({ revision, key }) => gatewayClient.implementSessionPlan(sessionId, planId, { expectedRevision: revision }, key, controller.signal),
      })
      if (isCurrent()) {
        const store = appStore.getState()
        const runId = result.run.runId
        store.updateSessionInStore(result.session)
        const hasRun = store.conversationSessionId === sessionId && store.conversationRuns.some((view) => view.run.id === runId)
        updatePending(hasRun ? null : { sessionId, runId, isControl: true })
        void (options.refreshAfterSend ?? options.refresh)().catch(() => undefined)
      }
      return true
    } catch (cause) {
      if (isCurrent()) {
        const error = cause as Error & { code?: string }
        if (error.code === 'WORKSPACE_BUSY' || error.code === 'SESSION_BUSY') options.onBusy(error.message)
        toast.error(`未能发起实施：${error.message}`)
        await options.refresh().catch(() => undefined)
      }
      return false
    } finally {
      if (isCurrent() && !pendingRunId.current) updatePending(null)
      inFlight.current = false
      if (uploadController.current === controller) uploadController.current = null
    }
  }, [updatePending])
  return { send, resend, continueRun, retry, implementPlan, pending }
}
