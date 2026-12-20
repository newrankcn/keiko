import { useEffect, useRef, useState } from 'react'
import type { ContentReference, Run, Session } from '@keiko/protocol/domain'
import { assertContentReferenceCommand, canSyncWebReply, parseContentReferences, parsePlanCommand } from '@keiko/protocol/domain'
import { toast } from 'sonner'
import type { DraftImage, ImageProgress } from '../../models/conversation/chat-images.js'
import { createUuid } from '../../ui/uuid.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { gatewayClient, createSession } from '../../models/gateway/api.js'
import { appStore } from '../../models/workspace/app-store.js'

interface SubmissionOptions {
  session: Session | null
  agentId: string | null
  /** 当前会话或新建草稿选定的模型，提交期间固定为本次选择。 */
  modelId?: string
  /** 当前模型记住的有效等级，未显式传入等级的继续对话也沿用此值。 */
  thinkingLevel?: import('@keiko/protocol/domain').ThinkingLevel
  projectId: string | null
  workDirectory?: string | null
  sessionMode?: import('@keiko/protocol/domain').SessionMode
  permissionMode?: import('@keiko/protocol/domain').AccessMode | null
  canStartRun: boolean
  /** 渠道会话总是入队，本地会话在忙碌时排队。 */
  queueInputs: boolean
  targetInboxId?: string
  onTargetInvalid?: () => void
  refresh: () => Promise<void>
  onCreated: (sessionId: string) => void
  onBusy: (reason: string | null) => void
}

/** 确认持久化前的用户输入只作 UI 占位，不伪造 Message 序号或 Run 配置。 */
export interface PendingConversationInput {
  sessionId: string | null
  input: string
  references?: readonly ContentReference[]
  /** 接续只标记提交状态，不生成待发送的用户气泡。 */
  isControl?: boolean
  runId?: string
  /** 仅用于待同步占位展示的本地时间戳，不作为服务端持久化时间。 */
  createdAt?: string
  attachments?: readonly import('@keiko/protocol/domain').ImageAttachment[]
}

/**
 * 本地空闲时直接创建任务，忙碌或在渠道会话中则持久排队；相同提交重试复用投递方式及幂等键。
 * 导航代际使迟到的响应无法更新当前页面；已被服务端接收的发送仍返回成功以消费原草稿。
 */
export function useConversationSubmission(options: SubmissionOptions) {
  const retry = useRef<{ signature: string; key: string; queued: boolean } | null>(null)
  const inFlight = useRef(false)
  const uploadController = useRef<AbortController | null>(null)
  const creating = useRef(false)
  const navigation = useRef({ epoch: 0 })
  const alive = useRef(true)
  const selection = useRef({ agentId: options.agentId, projectId: options.projectId, workDirectory: options.workDirectory, permissionMode: options.permissionMode })
  selection.current = { agentId: options.agentId, projectId: options.projectId, workDirectory: options.workDirectory, permissionMode: options.permissionMode }
  const [pending, setPending] = useState<PendingConversationInput | null>(null)
  useEffect(() => {
    const nav = navigation.current
    alive.current = true
    const unsubscribe = appStore.subscribe((state, previous) => {
      if (state.currentSessionId !== previous.currentSessionId) {
        if (!creating.current) uploadController.current?.abort()
        nav.epoch += 1
        setPending(null)
      } else if (state.conversationRuns !== previous.conversationRuns) {
        setPending((current) => current?.runId && state.conversationRuns.some((view) => view.run.id === current.runId)
          ? null : current)
      }
    })
    return () => { alive.current = false; nav.epoch += 1; uploadController.current?.abort(); unsubscribe() }
  }, [])

  const submit = async (input: string, workDirectory: string | null, images: readonly DraftImage[] = [], onProgress?: ImageProgress, onSessionCreated?: (id: string) => void, thinkingLevel?: import('@keiko/protocol/domain').ThinkingLevel, contentReferences?: readonly ContentReference[], editedRun?: Run, continuedRun?: Run): Promise<boolean> => {
    if (inFlight.current) return false
    let references: readonly ContentReference[]
    try {
      references = parseContentReferences(contentReferences === undefined ? editedRun?.references : contentReferences)
      assertContentReferenceCommand(input, references)
    } catch (cause) { toast.error((cause as Error).message); return false }
    if (!input.trim() && !images.length && !editedRun?.attachments?.length && !references.length) return false
    inFlight.current = true
    const controller = new AbortController()
    uploadController.current = controller
    let epoch = navigation.current.epoch
    const selectedThinkingLevel = thinkingLevel ?? options.thinkingLevel
    let target = options.session
    const isCurrent = () => alive.current && navigation.current.epoch === epoch &&
      appStore.getState().currentSessionId === (target?.id ?? null) &&
      (target !== null || (selection.current.agentId === options.agentId && selection.current.projectId === options.projectId && selection.current.workDirectory === options.workDirectory && selection.current.permissionMode === options.permissionMode))
    options.onBusy(null)
    setPending({ sessionId: target?.id ?? null, input, references, isControl: true })
    try {
      if (editedRun && (!target || editedRun.sessionId !== target.id)) throw new Error('编辑消息的会话已变化')
      if (continuedRun && (!target || continuedRun.sessionId !== target.id)) throw new Error('接续对话的会话已变化')
      if (!target) {
        if (!options.agentId) throw new Error('未找到可用的智能体，无法开始任务')
        const projectId = options.projectId
        const created = await createSession({ agentId: options.agentId, mode: options.sessionMode ?? 'normal', permissionMode: options.permissionMode ?? null,
          modelId: options.modelId ?? null, thinkingLevel: selectedThinkingLevel ?? null, workDirectory,
          ...(projectId ? { projectId } : {}) })
        if (!isCurrent()) return false
        onSessionCreated?.(created.id)
        creating.current = true
        try { appStore.getState().addSession(created) } finally { creating.current = false }
        target = created
        epoch = navigation.current.epoch
        options.onCreated(created.id)
        setPending({ sessionId: created.id, input, references, isControl: true })
      } else if (!options.canStartRun) {
        throw new Error('当前会话暂不可发起任务')
      }
      const attachmentIds: string[] = editedRun?.attachments?.map((attachment) => attachment.id) ?? []
      const attachments: import('@keiko/protocol/domain').ImageAttachment[] = [...(editedRun?.attachments ?? [])]
      for (const image of images) {
        if (!isCurrent() || controller.signal.aborted) return false
        if (image.uploaded?.sessionId === target.id) {
          attachmentIds.push(image.uploaded.attachment.id)
          attachments.push(image.uploaded.attachment)
          continue
        }
        onProgress?.(image.id, { status: 'uploading', error: undefined })
        try {
          const attachment = await gatewayClient.uploadImage(target.id, image.file, image.file.name, controller.signal)
          if (!isCurrent()) {
            onProgress?.(image.id, { status: 'pending', error: undefined })
            return false
          }
          onProgress?.(image.id, { status: 'uploaded', uploaded: { sessionId: target.id, attachment } })
          attachmentIds.push(attachment.id)
          attachments.push(attachment)
        } catch (cause) {
          onProgress?.(image.id, isCurrent()
            ? { status: 'error', error: (cause as Error).message }
            : { status: 'pending', error: undefined })
          throw cause
        }
      }
      if (!isCurrent() || controller.signal.aborted) return false
      const targetInboxId = canSyncWebReply(input) ? options.targetInboxId : undefined
      const signature = JSON.stringify([target.id, input, attachmentIds, references, editedRun?.id, continuedRun?.id, targetInboxId])
      if (retry.current?.signature !== signature) retry.current = {
        signature, key: `desktop_${createUuid()}`, queued: options.queueInputs && !continuedRun && !editedRun,
      }
      if (retry.current.queued) {
        await gatewayClient.submitSessionInput(target.id, { input, attachmentIds, references, targetInboxId }, retry.current.key)
        retry.current = null
        if (options.modelId) appStore.getState().setLastModelSelection(options.modelId, selectedThinkingLevel)
        if (isCurrent()) { setPending(null); void options.refresh().catch(() => undefined) }
        return true
      }
      const handle = continuedRun
        ? await gatewayClient.continueRun(continuedRun.id, retry.current.key)
        : editedRun ? await gatewayClient.editRun(editedRun.id, input, retry.current.key, attachmentIds, references)
          : await gatewayClient.startRun(target.id, input, retry.current.key, attachmentIds, references)
      if (options.modelId) {
        appStore.getState().setLastModelSelection(options.modelId, selectedThinkingLevel)
      }
      retry.current = null
      const submittedSessionId = target.id
      let storedSession = appStore.getState().sessions.find((item) => item.id === submittedSessionId)
      if (storedSession && parsePlanCommand(input) !== null) {
        storedSession = { ...storedSession, mode: 'plan' }
        appStore.getState().updateSessionInStore(storedSession)
      }
      // 服务端已接收时仍消费原草稿；导航只阻止更新当前页面的提交占位。
      if (!isCurrent()) return true
      setPending(appStore.getState().conversationRuns.some((view) => view.run.id === handle.runId)
        ? null : { sessionId: target.id, input, references, runId: handle.runId, createdAt: new Date().toISOString(), attachments, isControl: Boolean(editedRun || continuedRun) })
      // 服务端已接收即视为成功；快照读取失败不能把同一输入变成新的任务。
      void options.refresh().catch(() => undefined)
      return true
    } catch (cause) {
      if (isCurrent()) {
        const error = cause as Error & { code?: string }
        if (['ATTACHMENT_NOT_FOUND', 'ATTACHMENT_INVALID'].includes(error.code ?? '')) {
          for (const image of images) onProgress?.(image.id, { status: 'pending', uploaded: undefined, error: undefined })
        }
        setPending(null)
        if (options.targetInboxId && (error.code === 'CHANNEL_ROUTE_INVALID' || error.code === 'PERMISSION_DENIED')) {
          options.onTargetInvalid?.()
        }
        if (error.code === 'WORKSPACE_BUSY' || error.code === 'SESSION_BUSY') {
          // 明确未受理的占用冲突可在同步状态后重新选择投递方式。
          retry.current = null
          const reason = '当前会话已有未结束的任务，请等待其完成或先中止它。'
          options.onBusy(reason)
          toast.error(reason)
          void options.refresh().catch(() => undefined)
        } else if (error.code === 'MODEL_NOT_FOUND') {
          toast.error(formatErrorCode(error.code).detail)
        } else if (error.code === 'RUN_CONTINUATION_CONFLICT') {
          toast.error('对话已变化，请刷新后继续最后一轮任务')
          void options.refresh().catch(() => undefined)
        } else if (error.code === 'MESSAGE_EDIT_CONFLICT') {
          toast.error('消息已变化，请刷新后编辑最后一条用户消息')
          void options.refresh().catch(() => undefined)
        } else toast.error(`发起任务失败：${error.message}`)
      }
      return false
    } finally { inFlight.current = false; if (uploadController.current === controller) uploadController.current = null }
  }
  /** 接续作为控制动作提交，与普通发送共用同步锁及幂等签名；不追加用户消息或占位气泡。 */
  const continueRun = (run: Run) => submit('继续', options.session?.workDirectory ?? null,
    [], undefined, undefined, undefined, undefined, undefined, run)
  return { submit, continueRun, pending }
}
