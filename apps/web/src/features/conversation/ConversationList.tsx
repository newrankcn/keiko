import { useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { Bot, ChevronRight, Plus } from 'lucide-react'
import type { Session } from '@keiko/protocol/domain'
import type { SidebarProjectSnapshot } from '@keiko/protocol/extension'
import { notificationStore } from '../../models/notifications/notification-store.js'
import { groupSidebarSessions } from '../../models/workspace/sidebar.js'
import { IconButton } from '../../ui/icon-button.js'

const DEFAULT_VISIBLE_AGENT_SESSIONS = 8

/** 按智能体归组渲染独立对话与外部渠道对话树。 */
export function ConversationList({ snapshot, activeAgentId, onStartNewSession, renderSessionItem }: {
  snapshot: SidebarProjectSnapshot
  activeAgentId?: string
  onStartNewSession: (projectId: null, agentId?: string) => void
  renderSessionItem: (session: Session, indented?: boolean) => ReactNode
}) {
  const { currentSessionId, draftProjectId, searchQuery } = snapshot
  const normalizedQuery = searchQuery.trim()
  const { agentGroups } = groupSidebarSessions(snapshot)
  const attentionBySession = useStore(notificationStore, (state) => state.attentionBySession)
  const unreadBySession = useStore(notificationStore, (state) => state.unreadBySession)
  const [collapsedAgents, setCollapsedAgents] = useState<Record<string, boolean>>({})
  const [expandedAllAgents, setExpandedAllAgents] = useState<Record<string, boolean>>({})

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between px-1.5 py-1 text-[12px] text-muted-foreground font-medium">
        <span>智能体</span>
      </div>

      {agentGroups.length === 0 ? (
        <div className="px-2.5 py-1.5 text-[12px] text-muted-foreground/80">
          {normalizedQuery ? '无匹配智能体或对话' : '暂无可用智能体'}
        </div>
      ) : (
        <div className="space-y-3">
          {agentGroups.map(({ agent, sessions: agentSessions }) => {
            const agentLabel = agent.name || agent.id
            const isCollapsed = !normalizedQuery && Boolean(collapsedAgents[agent.id])
            const showAll = Boolean(expandedAllAgents[agent.id]) || Boolean(normalizedQuery)
            const visibleList = showAll
              ? agentSessions
              : agentSessions.slice(0, DEFAULT_VISIBLE_AGENT_SESSIONS)
            const hasMore = !normalizedQuery && agentSessions.length > DEFAULT_VISIBLE_AGENT_SESSIONS
            const isDraftForAgent =
              currentSessionId === null && draftProjectId === null && activeAgentId === agent.id
            const hasCollapsedAlert = isCollapsed && agentSessions.some((sess) => (
              Boolean(attentionBySession[sess.id]) ||
              snapshot.runStatuses[sess.id] === 'waiting_approval' ||
              snapshot.runStatuses[sess.id] === 'waiting_input' ||
              snapshot.runStatuses[sess.id] === 'interrupted' ||
              Boolean(unreadBySession[sess.id])
            ))

            return (
              <div key={agent.id} className="space-y-0.5">
                <div
                  onClick={() =>
                    setCollapsedAgents((prev) => ({
                      ...prev,
                      [agent.id]: !prev[agent.id],
                    }))
                  }
                  className={`group flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl cursor-pointer transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.985] motion-reduce:active:scale-100 ${
                    isDraftForAgent
                      ? 'bg-card text-foreground shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70 dark:bg-accent dark:ring-border'
                      : 'hover:bg-accent/60 text-foreground'
                  }`}
                >
                  <div className="flex flex-1 items-center gap-1.5 min-w-0">
                    <ChevronRight
                      className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ease-[var(--ease-keiko-spring)] motion-reduce:transition-none ${
                        isCollapsed ? '' : 'rotate-90'
                      }`}
                    />
                    <Bot className="h-4 w-4 text-muted-foreground shrink-0" />
                    <span className="text-[13px] font-semibold truncate" title={`${agentLabel} (${agent.id})`}>
                      {agentLabel}
                    </span>
                    {hasCollapsedAlert && (
                      <span
                        title="包含待处理或未读会话"
                        className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
                        aria-label="包含待处理或未读会话"
                      />
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <IconButton
                      aria-label={`在 ${agentLabel} 下新建对话`}
                      tooltip="在此智能体下新建对话"
                      size="icon-sm"
                      className="h-5 w-5 text-muted-foreground hover:text-foreground"
                      onClick={(event) => {
                        event.stopPropagation()
                        setCollapsedAgents((prev) => (prev[agent.id] ? { ...prev, [agent.id]: false } : prev))
                        onStartNewSession(null, agent.id)
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                </div>

                {!isCollapsed && (
                  <>
                    {visibleList.length === 0 ? (
                      <div className="pl-7 pr-2 py-1 text-[12px] text-muted-foreground/70">
                        暂无对话
                      </div>
                    ) : (
                      visibleList.map((sess) => renderSessionItem(sess, true))
                    )}

                    {hasMore && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedAllAgents((prev) => ({
                            ...prev,
                            [agent.id]: !prev[agent.id],
                          }))
                        }
                        className="w-full text-left pl-7 pr-2 py-1 text-[12px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                      >
                        {showAll ? '收起显示' : `展开显示（共 ${agentSessions.length} 条）`}
                      </button>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
