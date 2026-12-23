import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AccessMode, ContentReference, Run, Session, SessionInputSnapshot, SessionMode, ThinkingLevel } from '@keiko/protocol/domain'
import { assertContentReferenceCommand, canSyncWebReply, parseContentReferences, parsePlanCommand } from '@keiko/protocol/domain'
import { toast } from 'sonner'
import type { LocalConversationImage } from '../../models/conversation/chat-images.js'
import type { ConversationSendRequest, LocalConversationInput } from '../../models/conversation/conversation-submission.js'
import { promptDraftStore } from '../../models/conversation/prompt-draft-store.js'
import { createUuid } from '../../ui/uuid.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { gatewayClient, createSession } from '../../models/gateway/api.js'
import { appStore } from '../../models/workspace/app-store.js'

interface SubmissionOptions {
  draftKey: string
  session: Session | null
  agentId: string | null
  /** 当前会话或新建草稿选定的模型，提交期间固定为本次选择。 */
  modelId?: string
  thinkingLevel?: ThinkingLevel
  projectId: string | null
  workDirectory: string | null
  sessionMode: SessionMode
  permissionMode: AccessMode | null
  canStartRun: boolean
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
  images: readonly LocalConversationImage[]
  references: readonly ContentReference[]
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
 * 本地空闲时直接创建任务，忙碌或在渠道会话中则持久排队。普通发送先显示本地消息；
 * 只有正式回执能关联 Run，未知结果保留原请求供显式重试。导航只阻止影响当前页面的回调。
 */
export function useConversationSubmission(options: SubmissionOptions) {
  const controlRetry = useRef<ConversationSendRequest | undefined>(undefined)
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

  const submit = useCallback(async ({ input, workDirectory, images = [], thinkingLevel, references: rawReferences,
    onPresented, editedRun, continuedRun, retryId }: Pick<ConversationDraftSubmission, 'input'> &
      Partial<Omit<ConversationDraftSubmission, 'input'>> & { editedRun?: Run; continuedRun?: Run; retryId?: string }): Promise<boolean> => {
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
    if (previous) { input = previous.input; images = previous.images; rawReferences = previous.references }
    let references: readonly ContentReference[]
    try {
      references = parseContentReferences(rawReferences === undefined ? editedRun?.references : rawReferences)
      assertContentReferenceCommand(input, references)
    } catch (cause) { toast.error((cause as Error).message); return false }
    if (!input.trim() && !images.length && !editedRun?.attachments?.length && !references.length) return false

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
    const sendingImages = images.map(({ id, file, uploaded }) => ({ id, file, uploaded }))
    const preparedImages = [...sendingImages]
    let request = isControl ? controlRetry.current : previous?.request
    const targetInboxId = previous ? previous.targetInboxId : canSyncWebReply(input) ? options.targetInboxId : undefined
    const queued = request?.queued ?? (options.queueInputs && !isControl)
    const storeBeforeSend = appStore.getState()
    const local: LocalConversationInput | null = isControl ? null : {
      id: previous?.id ?? `local:${createUuid()}`,
      afterRunId: previous ? previous.afterRunId : (storeBeforeSend.conversationSessionId === (target?.id ?? null)
        ? storeBeforeSend.conversationRuns.at(-1)?.run.id ?? null : null),
      createdAt: previous?.createdAt ?? new Date().toISOString(),
      input, references, images: sendingImages, targetInboxId, queued,
    }
    const failLocal = (error: string) => {
      if (!local) return
      drafts.updateLocalMessage(key, local.id, (message) => message.status === 'sending'
        ? { ...local, images: preparedImages, status: 'failed', error, request } : message)
    }

    try {
      if (!isCurrent()) return false
      options.onBusy(null)
      const localMessageId = local?.id
      const scrollId = previous ? undefined : localMessageId
      updatePending({ sessionId: target?.id ?? null, isControl: isControl || queued, localMessageId, scrollId })
      if (local) {
        if (previous) drafts.updateLocalMessage(key, local.id, () => ({ ...local, status: 'sending' }))
        else drafts.addLocalMessage(key, { ...local, status: 'sending' })
        onPresented?.()
      }
      if (editedRun && (!target || editedRun.sessionId !== target.id)) throw new Error('编辑消息的会话已变化')
      if (continuedRun && (!target || continuedRun.sessionId !== target.id)) throw new Error('接续对话的会话已变化')
      if (!target) {
        if (!options.agentId) throw new Error('未找到可用的智能体，无法开始任务')
        const projectId = options.projectId
        const created = await createSession({ agentId: options.agentId, mode: options.sessionMode, permissionMode: options.permissionMode,
          modelId: options.modelId ?? null, thinkingLevel: selectedThinkingLevel ?? null,
          workDirectory: workDirectory === undefined ? options.workDirectory : workDirectory,
          ...(projectId ? { projectId } : {}) })
        if (!isCurrent()) return false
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

      const attachmentIds = editedRun?.attachments?.map((attachment) => attachment.id) ?? []
      for (const [index, image] of preparedImages.entries()) {
        if (!isCurrent() || controller.signal.aborted) return false
        if (image.uploaded?.sessionId === target.id) {
          attachmentIds.push(image.uploaded.attachment.id)
          continue
        }
        const attachment = await gatewayClient.uploadImage(target.id, image.file, image.file.name, controller.signal)
        preparedImages[index] = { ...image, uploaded: { sessionId: target.id, attachment } }
        attachmentIds.push(attachment.id)
      }
      if (!isCurrent() || controller.signal.aborted) return false
      const signature = JSON.stringify([target.id, input, attachmentIds, references, editedRun?.id, continuedRun?.id, targetInboxId])
      if (request?.signature !== signature) request = { signature, key: `desktop_${createUuid()}`, queued }
      if (isControl) controlRetry.current = request

      if (request.queued) {
        const { queue } = await gatewayClient.submitSessionInput(target.id, { input, attachmentIds, references, targetInboxId }, request.key)
        if (isCurrent()) options.onQueued(queue)
        if (local) drafts.updateLocalMessage(key, local.id, () => null)
        if (options.modelId) appStore.getState().setLastModelSelection(options.modelId, selectedThinkingLevel)
        if (isCurrent()) { updatePending(null); void (options.refreshAfterSend ?? options.refresh)().catch(() => undefined) }
        return true
      }
      const handle = continuedRun
        ? await gatewayClient.continueRun(continuedRun.id, request.key)
        : editedRun ? await gatewayClient.editRun(editedRun.id, input, request.key, attachmentIds, references)
          : await gatewayClient.startRun(target.id, input, request.key, attachmentIds, references)
      if (isControl) controlRetry.current = undefined
      const store = appStore.getState()
      const submittedSessionId = target.id
      const hasRun = store.conversationSessionId === submittedSessionId && store.conversationRuns.some((view) => view.run.id === handle.runId)
      if (local) drafts.updateLocalMessage(key, local.id, () => hasRun
        ? { id: local.id, runId: handle.runId, status: 'linked' }
        : { ...local, images: preparedImages, runId: handle.runId, status: 'accepted' })
      if (options.modelId) store.setLastModelSelection(options.modelId, selectedThinkingLevel)
      const storedSession = store.sessions.find((item) => item.id === submittedSessionId)
      if (storedSession && parsePlanCommand(input) !== null) store.updateSessionInStore({ ...storedSession, mode: 'plan' })
      // 受理后的快照读取失败不是发送失败，禁止据此创建另一条消息。
      if (isCurrent()) {
        updatePending(hasRun ? null : { sessionId: submittedSessionId, runId: handle.runId, isControl, localMessageId, scrollId })
        void (options.refreshAfterSend ?? options.refresh)().catch(() => undefined)
      }
      return true
    } catch (cause) {
      const error = cause as Error & { code?: string; status?: number }
      const code = error.code ?? ''
      const busy = code === 'WORKSPACE_BUSY' || code === 'SESSION_BUSY'
      if (code === 'ATTACHMENT_NOT_FOUND' || code === 'ATTACHMENT_INVALID') {
        for (const [index, image] of preparedImages.entries()) preparedImages[index] = { ...image, uploaded: undefined }
        request = undefined
      }
      if (busy) { request = undefined; if (isControl) controlRetry.current = undefined }
      const detail = controller.signal.aborted ? '发送已中断，可以重试。' : busy
        ? '当前会话已有未结束的任务，请稍后重试。' : code === 'MODEL_NOT_FOUND'
          ? formatErrorCode(code).detail : request && (!error.status || error.status >= 500)
            ? '未收到服务端的发送确认，可以重试。' : error.message
      failLocal(detail)
      if (isCurrent()) {
        updatePending(null)
        if (targetInboxId && targetInboxId === selection.current.targetInboxId && (code === 'CHANNEL_ROUTE_INVALID' || code === 'PERMISSION_DENIED')) {
          selection.current.onTargetInvalid?.()
        }
        if (busy) {
          options.onBusy(detail)
          if (!local) toast.error(detail)
          void options.refresh().catch(() => undefined)
        } else if (code === 'RUN_CONTINUATION_CONFLICT' || code === 'MESSAGE_EDIT_CONFLICT') {
          toast.error(code === 'RUN_CONTINUATION_CONFLICT' ? '对话已变化，请刷新后继续最后一轮任务' : '消息已变化，请刷新后编辑最后一条用户消息')
          void options.refresh().catch(() => undefined)
        } else if (!local) toast.error(`发起任务失败：${detail}`)
      }
      return false
    } finally {
      // 导航或切换设置可能在发出请求前返回，不让转移到时间线的正文消失。
      failLocal('发送已中断，可以重试。')
      if (alive.current && !pendingRunId.current) updatePending(null)
      inFlight.current = false
      if (uploadController.current === controller) uploadController.current = null
    }
  }, [updatePending])

  const send = useCallback((draft: ConversationDraftSubmission) => submit(draft), [submit])
  const resend = useCallback((run: Run, input: string, references: readonly ContentReference[]) => submit({ input, references, editedRun: run }), [submit])
  const continueRun = useCallback((run: Run) => submit({ input: '继续', continuedRun: run }), [submit])
  const retry = useCallback((id: string) => submit({ input: '', retryId: id }), [submit])
  return { send, resend, continueRun, retry, pending }
}
