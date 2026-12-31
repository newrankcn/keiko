import { isPlanModeOnlyRun, isRunTerminalStatus } from '@keiko/protocol/domain'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ContentReference, CommandSpan, Run, WebReplyStatus, WebReplyTarget } from '@keiko/protocol/domain'
import type { AgentSummary, ConversationRunView } from '@keiko/protocol/gateway'
import { Loader2 } from 'lucide-react'
import { useStore } from 'zustand'
import { replyAddress } from '../../models/conversation/channel-replies.js'
import { NO_LOCAL_CONVERSATION_MESSAGES } from '../../models/conversation/conversation-submission.js'
import { buildConversationTimeline } from '../../models/conversation/conversation-timeline.js'
import { shouldScrollToBottomForPendingInput } from '../../models/conversation/message-scroll.js'
import { promptDraftStore } from '../../models/conversation/prompt-draft-store.js'
import { appStore } from '../../models/workspace/app-store.js'
import { Button } from '../../ui/button.js'
import { KeikoLogo } from '../../ui/KeikoLogo.js'
import { resolveScrollBehavior } from '../../ui/utils.js'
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
import {
  useConversationRenderWindow,
  type ConversationRenderWindow,
  type TimelineWindowRow,
} from './conversation-render-window.js'
import { LocalConversationMessage } from './LocalConversationMessage.js'
import { SelectionReferenceMenu, type AddSelectionReference } from './SelectionReferenceMenu.js'
import type { PendingConversationInput } from './useConversationSubmission.js'

const EMPTY_RUNS: readonly ConversationRunView[] = []

interface MessageTimelineProps {
  sessionId: string | null
  draftKey: string
  promotingSessionId: string | null
  pendingInput: PendingConversationInput | null
  isLoading: boolean
  isLoadingHistory: boolean
  isLoadingNewer?: boolean
  loadingError: string | null
  anchorRunId?: string | null
  onLoadHistory: () => Promise<void>
  onLoadNewer?: () => Promise<void>
  onJumpToLatest?: () => Promise<void>
  onRetry: () => void
  onApprovalResolved: () => void
  onOpenFile: (href: string, run: Run) => void
  onOpenFileChange: (path: string, views: readonly ConversationRunView[]) => void
  onImplementPlan?: (planId: string, run: Run) => Promise<boolean>
  currentAgent: AgentSummary | null
  /** 空白对话只有在输入入口可用时才提示下一步。 */
  showInputHint: boolean
  hideApproval: boolean
  canEditMessages: boolean
  replies?: readonly WebReplyStatus[]
  replyTargets?: readonly WebReplyTarget[]
  onReplyTo?: (target: WebReplyTarget) => void
  onAddReference?: AddSelectionReference
  onRetrySend?: (id: string) => Promise<boolean>
  onResend: (run: Run, input: string, references: readonly ContentReference[], commandSpans: readonly CommandSpan[], attachmentIds: readonly string[]) => Promise<boolean>
  onContinue: (run: Run) => Promise<boolean>
}

/** 每次新发送只主动滚底一次，等待同次提交的输入区布局调整完成后再测量。 */
function MessageTimelineScrollSync({ sessionId, pendingInput }: { sessionId: string | null; pendingInput: PendingConversationInput | null }) {
  const { scrollToEnd } = useMessageScroller()
  const previous = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (!pendingInput || !shouldScrollToBottomForPendingInput(pendingInput, previous.current, sessionId)) return
    let disposed = false
    queueMicrotask(() => {
      if (disposed) return
      previous.current = pendingInput.scrollId
      scrollToEnd({ behavior: 'auto' })
    })
    return () => { disposed = true }
  }, [pendingInput, scrollToEnd, sessionId])
  return null
}

/** 保留外层 MessageScrollerItem 壳节点并按视口窗口按需挂载重型 Run 子树。 */
const TimelineRunItem = memo(function TimelineRunItem({
  row,
  renderWindow,
  pinned,
  agentName,
  reply,
  onReply,
  hideApproval,
  onApprovalResolved,
  onOpenFile,
  onOpenFileChange,
  onImplementPlan,
  editDisabled,
  highlighted,
  onContinue,
  onResend,
}: {
  row: Extract<TimelineWindowRow, { view: ConversationRunView }>
  renderWindow: ConversationRenderWindow
  pinned: boolean
  agentName: string
  reply?: WebReplyStatus
  onReply?: (target: WebReplyTarget) => void
  hideApproval: boolean
  onApprovalResolved: () => void
  onOpenFile: (href: string, run: Run) => void
  onOpenFileChange: (path: string, views: readonly ConversationRunView[]) => void
  onImplementPlan?: MessageTimelineProps['onImplementPlan']
  editDisabled: boolean
  highlighted?: boolean
  onContinue?: (run: Run) => Promise<boolean>
  onResend?: (run: Run, input: string, references: readonly ContentReference[], commandSpans: readonly CommandSpan[], attachmentIds: readonly string[]) => Promise<boolean>
}) {
  const subscribe = useCallback(
    (listener: () => void) => renderWindow.subscribe(row.key, listener),
    [renderWindow, row.key],
  )
  const getSnapshot = useCallback(
    () => pinned || renderWindow.isMounted(row.key),
    [pinned, renderWindow, row.key],
  )
  const mounted = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const attachRef = useCallback((node: HTMLDivElement | null) => {
    renderWindow.register(row.key, node)
  }, [renderWindow, row.key])
  const placeholderHeight = mounted ? 0 : renderWindow.getPlaceholderHeight(row)

  return (
    <MessageScrollerItem ref={attachRef} messageId={row.key}>
      {mounted ? (
        <ConversationRun
          view={row.view}
          agentName={agentName}
          reply={reply}
          onReply={onReply}
          hideApproval={hideApproval}
          onApprovalResolved={onApprovalResolved}
          onOpenFile={onOpenFile}
          onOpenFileChange={onOpenFileChange}
          onImplementPlan={onImplementPlan}
          editDisabled={editDisabled}
          highlighted={highlighted}
          onContinue={onContinue}
          onResend={onResend}
        />
      ) : (
        <div aria-hidden="true" style={{ height: placeholderHeight }} />
      )}
    </MessageScrollerItem>
  )
})

/** 对话细粒度订阅执行快照；自动吸底、上滚脱离、历史前插与视口窗口化由同一滚动容器协作处理。 */
export const MessageTimeline = memo(function MessageTimeline({ sessionId, draftKey, promotingSessionId, pendingInput, isLoading, isLoadingHistory, isLoadingNewer = false, loadingError, anchorRunId,
  replies, replyTargets, onReplyTo, onLoadHistory, onLoadNewer, onJumpToLatest, onRetry, onApprovalResolved, onOpenFile, onOpenFileChange, onImplementPlan,
  currentAgent, showInputHint, hideApproval, canEditMessages, onAddReference, onRetrySend, onResend, onContinue }: MessageTimelineProps) {
  const storedSessionId = useStore(appStore, (state) => state.conversationSessionId)
  const runs = useStore(appStore, (state) => state.conversationSessionId === sessionId ? state.conversationRuns : EMPTY_RUNS)
  const cursor = useStore(appStore, (state) => state.conversationCursor)
  const prevCursor = useStore(appStore, (state) => state.conversationPrevCursor)
  const isLatestPage = useStore(appStore, (state) => state.conversationIsLatestPage)
  const messages = useStore(promptDraftStore, (state) => state.localMessages[draftKey] ?? NO_LOCAL_CONVERSATION_MESSAGES)
  const promoted = useStore(promptDraftStore, (state) => {
    // 新会话创建后，路由提交前仍在原时间线展示同一条气泡。
    if (sessionId !== null || !storedSessionId) return undefined
    const entries = state.localMessages[`session:${storedSessionId}`]
    return promotingSessionId === storedSessionId ? entries?.at(-1)
      : entries?.find((message) => message.id === pendingInput?.localMessageId)
  })
  const { rows, linked } = useMemo(() => buildConversationTimeline(runs, promoted ? [...messages, promoted] : messages), [runs, messages, promoted])
  useEffect(() => {
    for (const { id, runId } of linked) {
      promptDraftStore.getState().updateLocalMessage(draftKey, id, (message) => message.status === 'accepted'
        ? { status: 'linked', id, runId } : message)
    }
  }, [draftKey, linked])
  const dismiss = useCallback((id: string) => promptDraftStore.getState().updateLocalMessage(draftKey, id,
    (message) => message.status === 'failed' ? null : message), [draftKey])
  const addresses = useMemo(() => new Set(replyTargets?.map(replyAddress)), [replyTargets])
  const deliveryByRun = useMemo(() => new Map(replies?.map((item) => [item.runId, item] as const)), [replies])
  const viewport = useRef<HTMLDivElement>(null)
  const { renderWindow, attachViewport, pinnedIds } = useConversationRenderWindow(viewport, rows)
  const scrolledAnchorRef = useRef<string | null>(null)
  useEffect(() => {
    if (!anchorRunId || storedSessionId !== sessionId || isLoading) return
    const key = `${sessionId}:${anchorRunId}`
    if (scrolledAnchorRef.current === key) return
    if (!runs.some((view) => view.run.id === anchorRunId)) return
    const timer = window.setTimeout(() => {
      const container = viewport.current
      if (!container) return
      const target = container.querySelector<HTMLElement>(`[data-conversation-run="${CSS.escape(anchorRunId)}"]`)
      if (target) {
        scrolledAnchorRef.current = key
        target.scrollIntoView({ behavior: resolveScrollBehavior('smooth'), block: 'center' })
      }
    }, 60)
    return () => window.clearTimeout(timer)
  }, [anchorRunId, isLoading, runs, sessionId, storedSessionId])
  const agentName = currentAgent?.name || currentAgent?.id || 'Keiko'
  const editableRun = canEditMessages && runs.every((view) => isRunTerminalStatus(view.run.status)) ? runs.at(-1) : undefined
  const interactionsDisabled = isLoading || Boolean(loadingError) || Boolean(pendingInput)
  // 本地气泡已经出现时不额外插入加载状态；延迟图标避免快速切换空会话时闪现。
  const isEmpty = !loadingError && rows.length === 0
  const awaitingInitialLoad = isLoading && isEmpty
  const [showLoadingSpinner, setShowLoadingSpinner] = useState(false)
  useEffect(() => {
    if (!awaitingInitialLoad) { setShowLoadingSpinner(false); return }
    const timer = window.setTimeout(() => setShowLoadingSpinner(true), 150)
    return () => window.clearTimeout(timer)
  }, [awaitingInitialLoad])

  return (
    <MessageScrollerProvider autoScroll={isLatestPage && !anchorRunId} defaultScrollPosition={anchorRunId ? 'start' : 'end'} scrollEdgeThreshold={48}>
      <MessageScroller>
        <MessageScrollerViewport ref={attachViewport} aria-label="对话消息" preserveScrollOnPrepend className="conversation-scroll-viewport px-4 pt-6">
          <div className={`mx-auto max-w-[780px] ${isEmpty ? 'flex min-h-full flex-col' : 'space-y-6'}`}>
            {loadingError && <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-destructive/30 bg-destructive-muted p-3.5 text-[12px] text-destructive">
              <span className="min-w-0 break-words">{loadingError}</span><Button variant="outline" size="sm" onClick={onRetry}>重试</Button>
            </div>}
            {cursor && storedSessionId === sessionId && <div className="flex justify-center">
              <Button size="sm" variant="ghost" aria-label="加载更早对话" aria-busy={isLoadingHistory} disabled={isLoadingHistory} onClick={() => void onLoadHistory().catch(() => undefined)}>
                {isLoadingHistory ? <Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" /> : '加载更早对话'}
              </Button>
            </div>}
            {showLoadingSpinner && awaitingInitialLoad && (
              <div role="status" className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 aria-hidden="true" className="size-4 motion-safe:animate-spin" />正在加载对话…
              </div>
            )}
            {!isLoading && isEmpty && <div className="flex flex-1 flex-col items-center justify-center gap-5 px-4 py-8 text-center motion-safe:animate-keiko-reveal">
              <div className="conversation-welcome-mark flex size-16 shrink-0 items-center justify-center rounded-[22px] border border-workbench-accent/20 text-workbench-accent">
                <KeikoLogo size={32} variant="mark" />
              </div>
              <div className="max-w-full space-y-1.5">
                <h2 className="text-[clamp(1.25rem,4cqi,1.75rem)] font-semibold tracking-tight [overflow-wrap:anywhere]">{agentName}</h2>
                {showInputHint && <p className="text-sm text-muted-foreground">在下方输入你想完成的任务。</p>}
              </div>
            </div>}
            <MessageScrollerContent className={isEmpty ? undefined : 'pb-6'}>
              {rows.map((row) => {
                if ('message' in row) return <MessageScrollerItem key={row.key} messageId={row.key}>
                  <LocalConversationMessage message={row.message} agentName={agentName} onDismiss={dismiss}
                    onRetry={onRetrySend} />
                </MessageScrollerItem>
                const { view } = row
                const isAnchorTarget = Boolean(anchorRunId && view.run.id === anchorRunId)
                const editable = view === editableRun && view.origin?.kind === 'local'
                const canReply = Boolean(view.origin?.kind === 'channel' && addresses.has(replyAddress(view.origin)) && onReplyTo)
                return (
                  <TimelineRunItem
                    key={row.key}
                    row={row}
                    renderWindow={renderWindow}
                    pinned={pinnedIds.has(row.key) || isAnchorTarget}
                    agentName={agentName}
                    reply={deliveryByRun.get(view.run.id) ?? view.reply}
                    onReply={canReply ? onReplyTo : undefined}
                    hideApproval={hideApproval || view.origin?.kind === 'automation'}
                    onApprovalResolved={onApprovalResolved}
                    onOpenFile={onOpenFile}
                    onOpenFileChange={onOpenFileChange}
                    onImplementPlan={interactionsDisabled ? undefined : onImplementPlan}
                    editDisabled={editable || canReply ? interactionsDisabled : false}
                    highlighted={isAnchorTarget}
                    onContinue={editable && view.run.input.trim() !== '/compact' && !isPlanModeOnlyRun(view.run) &&
                      (view.run.status === 'failed' || view.run.status === 'cancelled') ? onContinue : undefined}
                    onResend={editable && !view.run.planImplementation ? onResend : undefined}
                  />
                )
              })}
            </MessageScrollerContent>
            {!isLatestPage && storedSessionId === sessionId && (
              <div className="flex items-center justify-center gap-2 pb-6">
                {prevCursor && onLoadNewer && (
                  <Button size="sm" variant="outline" aria-label="加载更新对话" aria-busy={isLoadingNewer} disabled={isLoadingNewer} onClick={() => void onLoadNewer().catch(() => undefined)}>
                    {isLoadingNewer ? <Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" /> : '加载更新对话'}
                  </Button>
                )}
                {onJumpToLatest && (
                  <Button size="sm" variant="secondary" onClick={() => void onJumpToLatest().catch(() => undefined)}>
                    回到最新
                  </Button>
                )}
              </div>
            )}
          </div>
        </MessageScrollerViewport>
        <SelectionReferenceMenu rootRef={viewport} sessionId={sessionId} onAdd={onAddReference} />
        <MessageScrollerButton direction="end" />
      </MessageScroller>
      <MessageTimelineScrollSync sessionId={sessionId} pendingInput={pendingInput} />
    </MessageScrollerProvider>
  )
})
