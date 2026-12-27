import { useEffect, useState } from 'react'
import type { Project, RunStatus, Session } from '@keiko/protocol/domain'
import { Activity, Check, FileText, FolderGit2, FolderTree, Globe, PanelLeft, PanelRight, Pencil, Play, RefreshCw, SquareTerminal, WifiOff, Wrench, X, type LucideIcon } from 'lucide-react'
import type { BuiltinSidebarPageId } from '../../models/layout/right-sidebar.js'
import { getSessionDisplayTitle } from '../../models/workspace/sidebar.js'
import { getSessionChannelLabel } from '../../models/workspace/session-source.js'
import { RUN_STATUS_MAP } from '../../models/conversation/status-mapping.js'
import { Input } from '../../ui/input.js'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import { Badge } from '../../ui/badge.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../ui/dropdown-menu.js'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip.js'
import { ContextUsageIndicator } from './ContextUsageIndicator.js'
import { SessionActionsMenu } from './SessionActionsMenu.js'

/** 连接与执行状态共用一个定宽槽，普通状态变化不挤占标题或其他按钮。 */
function ConversationHeaderStatus({ runStatus, isGatewayHealthy, onReconnect, onResume }: {
  runStatus?: RunStatus; isGatewayHealthy: boolean; onReconnect: () => void; onResume: () => void
}) {
  const status = runStatus ? RUN_STATUS_MAP[runStatus] : undefined
  const action = !isGatewayHealthy
    ? { label: '重试连接', tooltip: '网关未连接 · 重试连接', Icon: WifiOff, onClick: onReconnect, tone: 'text-destructive hover:bg-destructive-muted' }
    : status?.canResume
      ? { label: '恢复执行', tooltip: '任务已中断 · 恢复执行', Icon: Play, onClick: onResume, tone: 'text-warning hover:bg-warning-muted' }
      : null

  return <div data-slot="conversation-header-status" className="size-7 shrink-0 @min-[24rem]/conversation-header:w-20">
    {action ? <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" aria-label={action.tooltip} variant="ghost" size="sm" onClick={action.onClick}
          className={`h-full w-full gap-1 rounded-full px-0 text-[11px] ${action.tone}`}>
          <action.Icon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="hidden @min-[24rem]/conversation-header:inline">{action.label}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{action.tooltip}</TooltipContent>
    </Tooltip> : <div role="status">
      {status && <Badge data-desktop-no-drag variant={status.variant} title={status.label} className="h-7 w-full justify-center whitespace-nowrap px-0 text-[11px]">
        <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-current" />
        <span className="sr-only @min-[24rem]/conversation-header:not-sr-only">{status.label}</span>
      </Badge>}
    </div>}
  </div>
}

/** 会话与工作区快捷入口；仅对创建会话时才启用的入口预留宽位。 */
interface HeaderTool {
  label: string
  tooltip?: string
  Icon: LucideIcon
  onClick?: () => void
  expanded?: boolean
  reserveSpace?: boolean
}

/** 按主对话区可用宽度收纳快捷入口，窄栏位仍保留标题和常用按钮。 */
function ConversationHeaderTools({ tools }: { tools: readonly HeaderTool[] }) {
  const available = tools.filter(({ onClick }) => onClick !== undefined)
  return <>
    <div className="hidden items-center gap-1.5 @min-[36rem]/conversation-header:flex">
      {tools.map(({ label, tooltip, Icon, onClick, expanded, reserveSpace }) => onClick ? (
        <IconButton key={label} aria-label={label} tooltip={tooltip} size="icon-sm" aria-expanded={expanded} onClick={onClick}
          className={expanded ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}>
          <Icon aria-hidden="true" className="size-4" />
        </IconButton>
      ) : reserveSpace && <div key={label} data-slot="conversation-header-tool-placeholder" aria-hidden="true" className="size-7 shrink-0" />)}
    </div>
    <div data-slot="conversation-header-tool-menu" className="size-7 shrink-0 @min-[36rem]/conversation-header:hidden">
      {available.length > 0 && <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton type="button" aria-label="会话工具" size="icon-sm" className="text-muted-foreground hover:text-foreground">
            <Wrench aria-hidden="true" className="size-4" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {available.map(({ label, Icon, onClick }) => <DropdownMenuItem key={label} onSelect={onClick}>
            <Icon aria-hidden="true" className="size-4 shrink-0" />{label}
          </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>}
    </div>
  </>
}

/** 会话标题、运行状态和详情导航由宿主固定装配。 */
export function ConversationHeader({ isNarrow, onOpenSidebar, currentSession, runStatus, effectiveProject, onRename,
  handleResumeRun, isGatewayHealthy, prepareGatewayAndInitialize, contextWindow, handleRefreshGateway,
  isRefreshing, onOpenPlans, fileManagerAvailable, gitAvailable, browserAvailable, terminalOpen, onToggleTerminal,
  rightSidebarOpen, rightSidebarDocked = false, activeBuiltinPage, onToggleBuiltinTab, onToggleDetails }: {
  isNarrow: boolean; onOpenSidebar: () => void; currentSession: Session | null; runStatus?: RunStatus; effectiveProject?: Project
  onRename: (id: string, title: string | null) => Promise<void>; handleResumeRun: () => void
  isGatewayHealthy: boolean; prepareGatewayAndInitialize: () => void; contextWindow?: number
  handleRefreshGateway: () => void; isRefreshing: boolean; onOpenPlans: () => void; fileManagerAvailable: boolean; gitAvailable: boolean
  browserAvailable: boolean
  terminalOpen: boolean; onToggleTerminal?: () => void
  rightSidebarOpen: boolean; rightSidebarDocked?: boolean; activeBuiltinPage: BuiltinSidebarPageId | null
  onToggleBuiltinTab: (pageId: BuiltinSidebarPageId) => void; onToggleDetails: () => void
}) {
  const [isEditingTitle, setIsEditingTitle] = useState(false)
  const [editedTitle, setEditedTitle] = useState('')
  useEffect(() => { setIsEditingTitle(false) }, [currentSession?.id])
  const tools: readonly HeaderTool[] = [
    { label: '计划文档', Icon: FileText, onClick: currentSession ? onOpenPlans : undefined, reserveSpace: true },
    { label: '工作区终端', tooltip: '工作区终端 (Ctrl+`) · 在 Gateway 主机执行', Icon: SquareTerminal, onClick: onToggleTerminal, expanded: terminalOpen },
    { label: '文件管理器', Icon: FolderTree, onClick: fileManagerAvailable ? () => onToggleBuiltinTab('file-manager') : undefined, expanded: activeBuiltinPage === 'file-manager' },
    { label: '文件变更', tooltip: '文件变更与 Git 提交', Icon: FolderGit2, onClick: gitAvailable ? () => onToggleBuiltinTab('git') : undefined, expanded: activeBuiltinPage === 'git' },
    { label: '浏览器', Icon: Globe, onClick: browserAvailable ? () => onToggleBuiltinTab('browser') : undefined, expanded: activeBuiltinPage === 'browser' },
  ]
  return (
  <header
    className={`@container/conversation-header desktop-drag-region relative h-[48px] border-b border-border/60 bg-background/85 backdrop-blur-md px-2 sm:px-4 flex items-center gap-2 select-none shrink-0 z-10 ${
      isNarrow ? 'desktop-mac-left-inset' : ''
    } ${rightSidebarDocked ? '' : 'desktop-win-right-inset'}`}
  >
    {/* 左侧仅展示会话身份与重命名，标题过长时在本区内截断。 */}
    <div className="flex items-center gap-2 min-w-0 flex-1">
      {isNarrow && (
        <IconButton
          aria-label="打开侧栏导航"
          tooltip="打开侧栏导航"
          size="icon-sm"
          onClick={onOpenSidebar}
        >
          <PanelLeft className="h-4 w-4" />
        </IconButton>
      )}

      {currentSession ? (
        <div data-desktop-no-drag className="flex items-center gap-2 min-w-0 group/title">
          {isEditingTitle ? (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void onRename(currentSession.id, editedTitle.trim() || null)
                setIsEditingTitle(false)
              }}
              className="flex min-w-0 items-center gap-1.5"
            >
              <Input
                value={editedTitle}
                onChange={(e) => setEditedTitle(e.target.value)}
                placeholder="会话标题"
                autoFocus
                className="h-7 w-[200px] min-w-0 text-xs font-medium bg-card px-2"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setIsEditingTitle(false)
                  }
                }}
              />
              <IconButton
                type="submit"
                size="icon-sm"
                aria-label="保存标题"
                tooltip="保存标题"
                className="h-7 w-7 text-primary"
              >
                <Check className="h-3.5 w-3.5" />
              </IconButton>
              <IconButton
                type="button"
                size="icon-sm"
                aria-label="取消重命名"
                tooltip="取消"
                onClick={() => setIsEditingTitle(false)}
                className="h-7 w-7 text-muted-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </IconButton>
            </form>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className="text-[14px] font-semibold text-foreground truncate cursor-pointer hover:text-foreground/80 transition-colors"
                title="点击重命名会话"
                onClick={() => {
                  setEditedTitle(currentSession.title || '')
                  setIsEditingTitle(true)
                }}
              >
                {getSessionDisplayTitle(currentSession)}
              </span>
              {(() => {
                const channelLabel = getSessionChannelLabel(currentSession)
                return channelLabel ? (
                  <Badge
                    variant="outline"
                    className="shrink-0 rounded-md px-1.5 py-0 h-5 text-[11px] font-normal text-muted-foreground bg-muted/50 border-border/70"
                  >
                    {channelLabel}
                  </Badge>
                ) : null
              })()}
              <IconButton
                aria-label="重命名会话"
                tooltip="重命名会话"
                size="icon-sm"
                className="h-6 w-6 opacity-0 group-hover/title:opacity-100 transition-opacity text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setEditedTitle(currentSession.title || '')
                  setIsEditingTitle(true)
                }}
              >
                <Pencil className="h-3 w-3" />
              </IconButton>
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[14px] font-semibold text-foreground">
            新对话
          </span>
          {effectiveProject && (
            <span title={effectiveProject.name} className="max-w-40 truncate rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              📁 {effectiveProject.name}
            </span>
          )}
        </div>
      )}
    </div>

    {/* 右侧固定状态槽和操作入口，异步更新只替换内容。 */}
    <div className="flex shrink-0 items-center gap-1 @min-[36rem]/conversation-header:gap-1.5">
      <ConversationHeaderStatus runStatus={runStatus} isGatewayHealthy={isGatewayHealthy}
        onReconnect={prepareGatewayAndInitialize} onResume={handleResumeRun} />
      <ContextUsageIndicator contextWindow={contextWindow} />

      {/* 刷新状态与消息按钮 */}
      <IconButton
        aria-label="刷新状态与消息"
        tooltip="刷新状态与消息"
        size="icon-sm"
        onClick={handleRefreshGateway}
        disabled={isRefreshing}
        className="text-muted-foreground hover:text-foreground"
      >
        <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
      </IconButton>

      <ConversationHeaderTools tools={tools} />
      <IconButton aria-label="执行链路" tooltip="执行链路" size="icon-sm"
        aria-expanded={activeBuiltinPage === 'trace'} onClick={() => onToggleBuiltinTab('trace')}
        className={activeBuiltinPage === 'trace' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}>
        <Activity className="h-4 w-4" />
      </IconButton>
      <IconButton aria-label={rightSidebarOpen ? '收起右侧栏' : '打开右侧栏'} tooltip={rightSidebarOpen ? '收起右侧栏' : '打开右侧栏'} size="icon-sm"
        aria-expanded={rightSidebarOpen} onClick={onToggleDetails}
        className={rightSidebarOpen ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}>
        <PanelRight className="h-4 w-4" />
      </IconButton>
      <div data-slot="conversation-header-session-actions" className="size-7 shrink-0">
        {currentSession && <SessionActionsMenu key={currentSession.id} sessionId={currentSession.id} isGatewayHealthy={isGatewayHealthy} />}
      </div>
    </div>
  </header>
  )
}
