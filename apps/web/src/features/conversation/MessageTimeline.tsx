import { isPlanModeOnlyRun, isRunTerminalStatus } from '@keiko/protocol/domain'
import { useLayoutEffect, useMemo, useRef } from 'react'
import type { ContentReference, Run } from '@keiko/protocol/domain'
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
  onLoadHistory, onRetry, onApprovalResolved, onOpenFile, onOpenFileChange, currentAgent, hideApproval, canEditMessages, onAddReference, onResend, onContinue }: MessageTimelineProps) {
  const storedSessionId = useStore(appStore, (state) => state.conversationSessionId)
  const storedRuns = useStore(appStore, (state) => state.conversationRuns)
  const cursor = useStore(appStore, (state) => state.conversationCursor)
  const runs = storedSessionId === sessionId ? storedRuns : EMPTY_RUNS
  const responses = useMemo(() => groupConversationRuns(runs), [runs])
  const viewport = useRef<HTMLDivElement>(null)
  // 收到 Run ID 后才能可靠去重；提交中的正文仍留在输入框，不猜测正式消息归属。
  const pending = pendingInput?.sessionId === sessionId && pendingInput.runId &&
    !runs.some((view) => view.run.id === pendingInput.runId) ? pendingInput : null
  const agentName = currentAgent?.name || currentAgent?.id || 'Keiko'

  return (
    <MessageScrollerProvider
      key={sessionId ?? 'draft'}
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
            {isLoading && !runs.length && <div role="status" className="flex justify-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" /></div>}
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
                return (
                  <MessageScrollerItem key={response.id} messageId={response.id}>
                    <ConversationRun response={response} agentName={agentName}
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
              {pending && !pending.isControl && (
                <MessageScrollerItem key={`pending:${pending.runId}`} messageId={`pending:${pending.runId}`}>
                  <div className="ml-auto max-w-[85%] space-y-2 whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary-muted px-4 py-2.5 text-[13px] leading-relaxed">
                    <MessageImages sessionId={sessionId!} attachments={pending.attachments} />
                    {pending.input && <div>{pending.input}</div>}
                    <MessageReferences references={pending.references} />
                  </div>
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
