import { useState, type FormEvent, type MouseEvent } from 'react'
import { useStore } from 'zustand'
import type { SidebarProjectSnapshot, SidebarProjectHostActions } from '@keiko/protocol/extension'
import type { RunStatus, Session } from '@keiko/protocol/domain'
import { AlertTriangle, Bot, Folder, GripVertical, HelpCircle, Loader2, Pencil, Pin, PinOff, ShieldAlert, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '../../ui/badge.js'
import { IconButton } from '../../ui/icon-button.js'
import { useRailSorting } from '../../ui/useRailSorting.js'
import { notificationStore, type UnreadTerminalKind } from '../../models/notifications/notification-store.js'
import { getSessionDisplayTitle, type SidebarPinnedSession } from '../../models/workspace/sidebar.js'
import { getSessionChannelLabel, getSessionSource } from '../../models/workspace/session-source.js'
import { moveRailItem, toggleRailPin } from '../../models/workspace/rail-order.js'

const PINNED_SESSIONS_SORT_GROUP = JSON.stringify(['sessions', 'pinned'])

/** 共享行交互和排序，实现与槽位选择、左右布局生命周期独立。 */
export function useSidebarRows(snapshot: SidebarProjectSnapshot, actions: SidebarProjectHostActions) {
  const { projects, sessions, runStatuses, currentSessionId } = snapshot
  const attentionBySession = useStore(notificationStore, (state) => state.attentionBySession)
  const unreadBySession = useStore(notificationStore, (state) => state.unreadBySession)
  const { renameSession: onRenameSession, deleteSession: onDeleteSession, selectSession: onSelectSession } = actions
  const railPreferences = { projects: snapshot.preferences.projects, sessions: snapshot.preferences.conversations }
  const onRailPreferencesChange = (kind: 'projects' | 'sessions', prefs: SidebarProjectSnapshot['preferences']['projects']) => {
    if (kind === 'projects') actions.updateProjectPreferences(prefs)
    else actions.updateConversationPreferences(prefs)
  }
  const normalizedQuery = snapshot.searchQuery.trim().toLowerCase()
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [renameTarget, setRenameTarget] = useState<Session | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [isRenaming, setIsRenaming] = useState(false)

  const pinnedProjects = new Set(railPreferences.projects.pinnedIds)
  const pinnedSessions = new Set(railPreferences.sessions.pinnedIds)
  const projectIds = new Set(projects.map((project) => project.id))
  const projectSortGroup = (id: string) => `projects:${pinnedProjects.has(id)}`
  // 所有已置顶会话归入同一排序组，允许在顶部置顶区内跨项目/智能体调整顺序。
  const sessionSortGroup = (session: Session) => pinnedSessions.has(session.id)
    ? PINNED_SESSIONS_SORT_GROUP
    : JSON.stringify([
      'sessions',
      projectIds.has(session.projectId ?? '') ? session.projectId : `agent:${session.agentId}`,
      false,
    ])
  const sorting = useRailSorting((sourceId, targetId, placement, group) => {
    // 搜索结果不是完整列表，禁止在筛选视图中改写隐藏条目的相对顺序。
    if (normalizedQuery) return
    const kind = group.startsWith('projects:') ? 'projects' : 'sessions'
    const items = kind === 'projects'
      ? projects.filter((project) => projectSortGroup(project.id) === group)
      : sessions.filter((session) => sessionSortGroup(session) === group)
    const next = moveRailItem(items, railPreferences[kind], sourceId, targetId, placement)
    if (next !== railPreferences[kind]) onRailPreferencesChange(kind, next)
  })

  const renderSortHandle = (id: string, group: string, title: string) => (
    <IconButton
      aria-label={`拖动排序：${title}`}
      tooltip={normalizedQuery ? '清除搜索后可拖动排序' : '拖动排序，或聚焦后按 ↑ / ↓；仅限同组及同置顶状态'}
      size="icon-sm"
      disabled={Boolean(normalizedQuery)}
      className="h-5 w-4 touch-none cursor-grab active:cursor-grabbing text-muted-foreground/60 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
      {...sorting.getHandleProps(id, group)}
    >
      <GripVertical className="h-3 w-3" />
    </IconButton>
  )

  const renderPinButton = (kind: 'projects' | 'sessions', id: string) => {
    const pinned = railPreferences[kind].pinnedIds.includes(id)
    const label = `${pinned ? '取消置顶' : '置顶'}${kind === 'projects' ? '项目' : '会话'}`
    return <IconButton
      aria-label={label}
      aria-pressed={pinned}
      size="icon-sm"
      className="h-5 w-5 text-muted-foreground hover:text-foreground"
      onClick={(event) => {
        event.stopPropagation()
        onRailPreferencesChange(kind, toggleRailPin(kind === 'projects' ? projects : sessions, railPreferences[kind], id))
      }}
    >
      {pinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
    </IconButton>
  }

  const handleDeleteSession = async () => {
    if (!deleteTarget || isDeleting) return
    setIsDeleting(true)
    try {
      await onDeleteSession(deleteTarget.id)
      toast.success('会话已删除')
      setDeleteTarget(null)
    } catch (error) {
      const code = (error as Error & { code?: string }).code
      toast.error(
        code === 'SESSION_BUSY'
          ? '当前会话仍有未结束的任务，请先等待任务结束或取消任务。'
          : code === 'AUTOMATION_STATE_CONFLICT'
            ? (error as Error).message
            : `删除会话失败: ${(error as Error).message}`,
      )
    } finally {
      setIsDeleting(false)
    }
  }

  const handleOpenRename = (sess: Session, event: MouseEvent) => {
    event.stopPropagation()
    setRenameTarget(sess)
    setRenameValue(sess.title ?? '')
  }

  const handleRenameSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!renameTarget || isRenaming) return
    setIsRenaming(true)
    try {
      await onRenameSession(renameTarget.id, renameValue.trim() || null)
      toast.success('会话标题已更新')
      setRenameTarget(null)
    } catch (error) {
      toast.error(`重命名失败: ${(error as Error).message}`)
    } finally {
      setIsRenaming(false)
    }
  }

  type SessionIndicatorKind =
    | 'waiting_approval'
    | 'waiting_input'
    | 'interrupted'
    | 'running'
    | 'unread_failed'
    | 'unread_completed'
    | null

  const resolveSessionIndicator = (
    sessId: string,
    runStatus: RunStatus | null | undefined,
    unreadKind: UnreadTerminalKind | undefined,
  ): SessionIndicatorKind => {
    const attention = attentionBySession[sessId]
    if (runStatus === 'waiting_approval' || attention?.kind === 'waiting_approval') return 'waiting_approval'
    if (runStatus === 'waiting_input' || attention?.kind === 'waiting_input') return 'waiting_input'
    if (runStatus === 'interrupted' || attention?.kind === 'interrupted') return 'interrupted'
    if (runStatus === 'pending' || runStatus === 'running' || runStatus === 'cancelling') return 'running'
    if (unreadKind === 'run_failed') return 'unread_failed'
    if (unreadKind === 'run_completed') return 'unread_completed'
    return null
  }

  const renderSessionStatusIndicator = (indicator: SessionIndicatorKind) => {
    if (!indicator) return null
    const baseClass =
      'pointer-events-none absolute inset-y-0 right-0 my-auto flex h-5 w-5 items-center justify-center opacity-100 transition-opacity group-hover:opacity-0 [@media(hover:hover)]:group-focus-within/actions:opacity-0 [@media(hover:none)]:static'

    if (indicator === 'waiting_approval') {
      return (
        <span role="status" title="等待工具审批" className={`${baseClass} text-amber-500`}>
          <ShieldAlert aria-hidden="true" className="h-3.5 w-3.5" />
          <span className="sr-only">等待工具审批</span>
        </span>
      )
    }
    if (indicator === 'waiting_input') {
      return (
        <span role="status" title="等待回答问题" className={`${baseClass} text-primary`}>
          <HelpCircle aria-hidden="true" className="h-3.5 w-3.5" />
          <span className="sr-only">等待回答问题</span>
        </span>
      )
    }
    if (indicator === 'interrupted') {
      return (
        <span role="status" title="任务已中断" className={`${baseClass} text-amber-600 dark:text-amber-400`}>
          <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5" />
          <span className="sr-only">任务已中断</span>
        </span>
      )
    }
    if (indicator === 'running') {
      return (
        <span role="status" className={`${baseClass} text-muted-foreground`}>
          <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          <span className="sr-only">会话运行中</span>
        </span>
      )
    }
    if (indicator === 'unread_failed') {
      return (
        <span role="status" title="任务执行失败（未读）" className={baseClass}>
          <span aria-hidden="true" className="h-2 w-2 rounded-full bg-destructive" />
          <span className="sr-only">任务执行失败，未读</span>
        </span>
      )
    }
    return (
      <span role="status" title="任务已完成（未读）" className={baseClass}>
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-emerald-500" />
        <span className="sr-only">任务已完成，未读</span>
      </span>
    )
  }

  const renderSessionActions = (sess: Session, indicator: SessionIndicatorKind) => {
    const isAutomation = getSessionSource(sess.sessionKey).isAutomation
    return (
      <div className="group/actions relative flex shrink-0 items-center [@media(hover:none)]:gap-0.5">
        {renderSessionStatusIndicator(indicator)}
        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
          {renderPinButton('sessions', sess.id)}
          {!isAutomation && (
            <IconButton
              aria-label="重命名会话"
              size="icon-sm"
              className="h-5 w-5 text-muted-foreground hover:text-foreground"
              onClick={(event) => handleOpenRename(sess, event)}
            >
              <Pencil className="h-3 w-3" />
            </IconButton>
          )}
          <IconButton
            aria-label="删除会话"
            size="icon-sm"
            className="h-5 w-5 text-muted-foreground hover:text-destructive"
            onClick={(event) => {
              event.stopPropagation()
              setDeleteTarget(sess)
            }}
          >
            <Trash2 className="h-3 w-3" />
          </IconButton>
        </div>
      </div>
    )
  }

  const getSessionRowMeta = (sess: Session) => ({
    isSelected: currentSessionId === sess.id,
    title: getSessionDisplayTitle(sess),
    channelLabel: getSessionChannelLabel(sess),
    indicator: resolveSessionIndicator(sess.id, runStatuses[sess.id], unreadBySession[sess.id]),
    expired: Boolean(sess.expiresAt && Date.parse(sess.expiresAt) <= Date.now()),
  })

  const renderSessionItem = (sess: Session, indented = false) => {
    const { isSelected, title, channelLabel, indicator, expired } = getSessionRowMeta(sess)

    return (
      <div
        key={sess.id}
        {...sorting.getItemProps(sess.id, sessionSortGroup(sess))}
        onClick={() => onSelectSession(sess.id)}
        className={`group relative flex items-center justify-between gap-1.5 rounded-xl py-1.5 text-[13px] transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.985] motion-reduce:active:scale-100 cursor-pointer ${
          indented ? 'pl-5 pr-2' : 'px-2.5'
        } ${
          isSelected
            ? 'bg-card text-foreground font-medium shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70 dark:bg-accent dark:ring-border'
            : 'text-foreground/75 hover:bg-accent/60 hover:text-foreground'
        } ${expired ? 'opacity-50' : ''}`}
      >
        <span
          className="flex min-w-0 flex-1 items-center gap-1.5"
          title={channelLabel ? `${title} · ${channelLabel}` : title}
        >
          {renderSortHandle(sess.id, sessionSortGroup(sess), title)}
          <span className="min-w-0 truncate leading-snug">{title}</span>
          {channelLabel && (
            <Badge
              variant="outline"
              className="shrink-0 rounded-md px-1.5 py-0 h-[18px] text-[10px] leading-none font-normal text-muted-foreground bg-muted/50 border-border/70"
            >
              {channelLabel}
            </Badge>
          )}
        </span>

        {renderSessionActions(sess, indicator)}
      </div>
    )
  }

  /** 渲染独立「置顶会话」区域的双行条目（首行标题与状态，次行所属项目或智能体）。 */
  const renderPinnedSessionItem = ({ session: sess, ownerKind, ownerLabel }: SidebarPinnedSession) => {
    const { isSelected, title, channelLabel, indicator, expired } = getSessionRowMeta(sess)

    return (
      <div
        key={sess.id}
        {...sorting.getItemProps(sess.id, sessionSortGroup(sess))}
        onClick={() => onSelectSession(sess.id)}
        className={`group relative flex items-start gap-1.5 rounded-xl px-2.5 py-2 text-[13px] transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.985] motion-reduce:active:scale-100 cursor-pointer ${
          isSelected
            ? 'bg-card text-foreground font-medium shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70 dark:bg-accent dark:ring-border'
            : 'text-foreground/75 hover:bg-accent/60 hover:text-foreground'
        } ${expired ? 'opacity-50' : ''}`}
      >
        <span className="mt-0.5 shrink-0">{renderSortHandle(sess.id, sessionSortGroup(sess), title)}</span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between gap-1.5">
            <span
              className="flex min-w-0 flex-1 items-center gap-1.5"
              title={channelLabel ? `${title} · ${channelLabel}` : title}
            >
              <span className="min-w-0 truncate leading-snug">{title}</span>
              {channelLabel && (
                <Badge
                  variant="outline"
                  className="shrink-0 rounded-md px-1.5 py-0 h-[18px] text-[10px] leading-none font-normal text-muted-foreground bg-muted/50 border-border/70"
                >
                  {channelLabel}
                </Badge>
              )}
            </span>
            {renderSessionActions(sess, indicator)}
          </div>
          <div
            className="flex min-w-0 items-center gap-1 text-[12px] font-normal text-muted-foreground"
            title={ownerLabel}
          >
            {ownerKind === 'project'
              ? <Folder aria-hidden="true" className="h-3 w-3 shrink-0" />
              : <Bot aria-hidden="true" className="h-3 w-3 shrink-0" />}
            <span className="min-w-0 truncate leading-snug">{ownerLabel}</span>
          </div>
        </div>
      </div>
    )
  }

  return { projectSortGroup, sorting, renderPinButton, renderSortHandle, renderSessionItem, renderPinnedSessionItem, pinnedProjects,
    dialogs: { renameTarget, setRenameTarget, isRenaming, handleRenameSubmit, renameValue, setRenameValue,
      deleteTarget, setDeleteTarget, isDeleting, handleDeleteSession } }
}
