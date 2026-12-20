import { isPlanModeOnlyRun, isRunTerminalStatus } from '@keiko/protocol/domain'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ContentReference, Run, WebReplyStatus, WebReplyTarget } from '@keiko/protocol/domain'
import { replyAddress } from '../../models/conversation/channel-replies.js'
import type { AgentSummary, ConversationRunView } from '@keiko/protocol/gateway'
import type { PendingConversationInput } from './useConversationSubmission.js'
import { Bot, Loader2 } from 'lucide-react'
import { appStore } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'
import { Button } from '../../ui/button.js'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '../../ui/message-scroller.js'
import { ConversationRun } from './ConversationRun.js'
import { MessageReferences } from './ContentReferences.js'
import { SelectionReferenceMenu } from './SelectionReferenceMenu.js'
import { MessageImages } from './MessageImages.js'
import { groupConversationRuns } from '../../models/conversation/conversation-timeline.js'
import { shouldScrollToBottomForPendingInput } from '../../models/conversation/message-scroll.js'

const EMPTY_RUNS: readonly ConversationRunView[] = []

interface MessageTimelineProps {
  sessionId: string | null
  pendingInput: PendingConversationInput | null
  isLoading: boolean
  isLoadingHistory: boolean
  loadingError: string | null
  onLoadHistory: () => Promise<void>
  onRetry: () => void
  onApprovalResolved: () => void
  onOpenFile: (href: string, run: Run) => void
  onOpenFileChange: (path: string, views: readonly ConversationRunView[]) => void
  currentAgent: AgentSummary | null
  hideApproval: boolean
  canEditMessages: boolean
  replies?: readonly WebReplyStatus[]
  replyTargets?: readonly WebReplyTarget[]
  onReplyTo?: (target: WebReplyTarget) => void
  onAddReference?: (content: string) => void
  onResend: (run: Run, input: string, references: readonly ContentReference[]) => Promise<boolean>
  onContinue: (run: Run) => Promise<boolean>
}

/** 发送消息产生新的待提交快照时，同步将时间线滚到底部并恢复吸底跟随。 */
function MessageTimelineScrollSync({
  sessionId,
  pendingInput,
}: {
  sessionId: string | null
  pendingInput: PendingConversationInput | null
}) {
  const { scrollToEnd } = useMessageScroller()
  const previousPendingRef = useRef<PendingConversationInput | null>(null)

  useLayoutEffect(() => {
    const shouldScroll = shouldScrollToBottomForPendingInput(
      pendingInput,
      previousPendingRef.current,
      sessionId,
    )
    previousPendingRef.current = pendingInput
    if (shouldScroll) {
      scrollToEnd({ behavior: 'auto' })
    }
  }, [pendingInput, sessionId, scrollToEnd])

  return null
}

/**
 * 对话展示直接订阅细粒度执行快照，Token 更新不传播到整页 App。
 * 滚动吸底、上滚脱离与历史前插锚定由 MessageScroller 统一托管。
 */
export function MessageTimeline({ sessionId, pendingInput, isLoading, isLoadingHistory, loadingError,
  replies, replyTargets, onReplyTo,
  onLoadHistory, onRetry, onApprovalResolved, onOpenFile, onOpenFileChange, currentAgent, hideApproval, canEditMessages, onAddReference, onResend, onContinue }: MessageTimelineProps) {
  const storedSessionId = useStore(appStore, (state) => state.conversationSessionId)
  const storedRuns = useStore(appStore, (state) => state.conversationRuns)
  const cursor = useStore(appStore, (state) => state.conversationCursor)
  const runs = storedSessionId === sessionId ? storedRuns : EMPTY_RUNS
  const responses = useMemo(() => groupConversationRuns(runs), [runs])
  const addresses = useMemo(() => new Set(replyTargets?.map(replyAddress)), [replyTargets])
  const deliveryByRun = useMemo(() => new Map(replies?.map((item) => [item.runId, item] as const)), [replies])
  const viewport = useRef<HTMLDivElement>(null)
  // 收到 Run ID 后才能可靠去重；提交中的正文仍留在输入框，不猜测正式消息归属。
  const pending = pendingInput?.sessionId === sessionId && pendingInput.runId &&
    !runs.some((view) => view.run.id === pendingInput.runId) ? pendingInput : null
  const pendingTimeLabel = pending?.createdAt ? new Date(pending.createdAt).toLocaleTimeString() : null
  const agentName = currentAgent?.name || currentAgent?.id || 'Keiko'
  // 延迟展示加载转圈，避免本地毫秒级切换会话时顶部出现一闪而过的加载图标。
  const awaitingInitialLoad = isLoading && !runs.length
  const [showLoadingSpinner, setShowLoadingSpinner] = useState(false)
  useEffect(() => {
    if (!awaitingInitialLoad) {
      setShowLoadingSpinner(false)
      return
    }
    const timer = window.setTimeout(() => setShowLoadingSpinner(true), 150)
    return () => window.clearTimeout(timer)
  }, [awaitingInitialLoad])

  return (
    <MessageScrollerProvider
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={48}
    >
      <MessageTimelineScrollSync sessionId={sessionId} pendingInput={pendingInput} />
      <MessageScroller>
        <MessageScrollerViewport
          ref={viewport}
          aria-label="对话消息"
          preserveScrollOnPrepend
          className="conversation-scroll-viewport px-4 pt-6"
        >
          <div className="mx-auto max-w-[780px] space-y-6">
            {loadingError && <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-destructive/30 bg-destructive-muted p-3.5 text-[12px] text-destructive">
              <span className="min-w-0 break-words">{loadingError}</span><Button variant="outline" size="sm" onClick={onRetry}>重试</Button>
            </div>}
            {cursor && storedSessionId === sessionId && <div className="flex justify-center">
              <Button size="sm" variant="ghost" disabled={isLoadingHistory} onClick={() => void onLoadHistory().catch(() => undefined)}>
                {isLoadingHistory ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '加载更早对话'}
              </Button>
            </div>}
            {showLoadingSpinner && awaitingInitialLoad && <div role="status" className="flex justify-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" /></div>}
            {!isLoading && !runs.length && !pending && <div className="flex min-h-[40vh] flex-col items-center justify-center text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-border/70 bg-secondary/80 text-foreground shadow-[var(--shadow-keiko-sm)]">
                <Bot className="h-6 w-6" />
              </div>
              <h2 className="mt-3.5 text-[18px] font-semibold tracking-tight">{agentName}</h2>
              <p className="mt-1 text-[13px] text-muted-foreground">有什么可以帮你？</p>
            </div>}
            <MessageScrollerContent className="pb-6">
              {responses.map((response, index) => {
                const view = response.runs[response.runs.length - 1]
                const origin = response.runs[0].origin
                const target = origin?.kind === 'channel' && addresses.has(replyAddress(origin))
                  ? { inboxId: origin.inboundMessageId, channelType: origin.channelType, accountId: origin.accountId, peer: origin.peer }
                  : null
                return (
                  <MessageScrollerItem key={response.id} messageId={response.id}>
                    <ConversationRun response={response} agentName={agentName}
                      reply={deliveryByRun.get(view.run.id) ?? view.reply}
                      onReply={target && onReplyTo ? () => onReplyTo(target) : undefined}
                      hideApproval={hideApproval} onApprovalResolved={onApprovalResolved} onOpenFile={onOpenFile} onOpenFileChange={onOpenFileChange}
                      editDisabled={isLoading || Boolean(loadingError) || Boolean(pendingInput)}
                      onContinue={canEditMessages && index === responses.length - 1 && view.origin?.kind === 'local' &&
                        view.run.input.trim() !== '/compact' &&
                        !isPlanModeOnlyRun(view.run) &&
                        (view.run.status === 'failed' || view.run.status === 'cancelled') &&
                        runs.every((item) => isRunTerminalStatus(item.run.status)) ? () => onContinue(view.run) : undefined}
                      onResend={canEditMessages && index === responses.length - 1 && view.origin?.kind === 'local' &&
                        isRunTerminalStatus(view.run.status) && runs.every((item) => isRunTerminalStatus(item.run.status))
                        ? (input, references) => onResend(view.run, input, references) : undefined} />
                  </MessageScrollerItem>
                )
              })}
              {pending && !pending.isControl && pending.runId && (
                <MessageScrollerItem key={pending.runId} messageId={pending.runId}>
                  {/* 与正式 ConversationRun 保持一致的布局和气泡宽度，避免快照到达时出现宽度骤缩与高度跳变。 */}
                  <article className="space-y-5">
                    <div className="ml-auto flex w-[85%] flex-col items-end">
                      <div className="max-w-full space-y-2 whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary-muted px-4 py-2.5 text-[13px] leading-relaxed">
                        <MessageImages sessionId={sessionId!} attachments={pending.attachments} />
                        {pending.input && <div>{pending.input}</div>}
                        <MessageReferences references={pending.references} />
                      </div>
                      {pendingTimeLabel && (
                        <div className="mt-1 max-w-full break-all text-right text-[11px] text-muted-foreground">
                          Web · {pendingTimeLabel}
                        </div>
                      )}
                    </div>
                    <div className="space-y-2">
                      <div className="flex items-center gap-2 text-[12px] font-semibold">
                        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground shadow-[var(--shadow-keiko-sm)]">K</span>
                        <span>{agentName}</span>
                        {pendingTimeLabel && <span className="text-[11px] font-normal text-muted-foreground">{pendingTimeLabel}</span>}
                      </div>
                      <div className="min-w-0 space-y-3 pl-7">
                        <div role="status" aria-label="正在生成回复" className="flex h-4 items-center gap-1 text-muted-foreground">
                          {[0, 140, 280].map((delay) => <span key={delay} aria-hidden="true"
                            className="h-1.5 w-1.5 animate-run-dot-bounce rounded-full bg-current motion-reduce:animate-none"
                            style={{ animationDelay: `${delay}ms` }} />)}
                        </div>
                      </div>
                    </div>
                  </article>
                </MessageScrollerItem>
              )}
            </MessageScrollerContent>
          </div>
        </MessageScrollerViewport>
        <SelectionReferenceMenu rootRef={viewport} sessionId={sessionId} onAdd={onAddReference} />
        <MessageScrollerButton direction="end" />
      </MessageScroller>
    </MessageScrollerProvider>
  )
}
