import { useEffect, useState } from 'react'
import type { Project, Run, Session } from '@keiko/protocol/domain'
import { FileText, PanelLeft, PanelRight, RefreshCw, Play, Pencil, Check, X, Activity, FolderGit2, FolderTree, Globe, SquareTerminal } from 'lucide-react'
import type { BuiltinSidebarPageId } from '../../models/layout/right-sidebar.js'
import { getSessionDisplayTitle } from '../../models/workspace/sidebar.js'
import { getSessionChannelLabel } from '../../models/workspace/session-source.js'
import { RUN_STATUS_MAP } from '../../models/conversation/status-mapping.js'
import { Input } from '../../ui/input.js'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import { Badge } from '../../ui/badge.js'
import { ContextUsageIndicator } from './ContextUsageIndicator.js'
import { SessionActionsMenu } from './SessionActionsMenu.js'

/** 会话标题、运行状态和详情导航由宿主固定装配。 */
export function ConversationHeader({ isNarrow, onOpenSidebar, currentSession, activeRun, effectiveProject, onRename,
  handleResumeRun, isGatewayHealthy, prepareGatewayAndInitialize, isRunActive, contextWindow, handleRefreshGateway,
  isRefreshing, onOpenPlans, fileManagerAvailable, gitAvailable, browserAvailable, terminalOpen, onToggleTerminal,
  rightSidebarOpen, rightSidebarDocked = false, activeBuiltinPage, onToggleBuiltinTab, onToggleDetails }: {
  isNarrow: boolean; onOpenSidebar: () => void; currentSession: Session | null; activeRun: Run | null; effectiveProject?: Project
  onRename: (id: string, title: string | null) => Promise<void>; handleResumeRun: () => void
  isGatewayHealthy: boolean; prepareGatewayAndInitialize: () => void; isRunActive: boolean; contextWindow?: number
  handleRefreshGateway: () => void; isRefreshing: boolean; onOpenPlans: () => void; fileManagerAvailable: boolean; gitAvailable: boolean
  browserAvailable: boolean
  terminalOpen: boolean; onToggleTerminal?: () => void
  rightSidebarOpen: boolean; rightSidebarDocked?: boolean; activeBuiltinPage: BuiltinSidebarPageId | null
  onToggleBuiltinTab: (pageId: BuiltinSidebarPageId) => void; onToggleDetails: () => void
}) {
  const [isEditingTitle, setIsEditingTitle] = useState(false)
  const [editedTitle, setEditedTitle] = useState('')
  useEffect(() => { setIsEditingTitle(false) }, [currentSession?.id])
  return (
  <header
    className={`desktop-drag-region h-[48px] border-b border-border/60 bg-background/85 backdrop-blur-md px-4 flex items-center justify-between select-none shrink-0 z-10 ${
      isNarrow ? 'desktop-mac-left-inset' : ''
    } ${rightSidebarDocked ? '' : 'desktop-win-right-inset'}`}
  >
    {/* 左侧：移动端侧栏抽屉开关 + 会话标题 (支持行内重命名) + 活跃任务状态与快捷中止/恢复 */}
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
              className="flex items-center gap-1.5"
            >
              <Input
                value={editedTitle}
                onChange={(e) => setEditedTitle(e.target.value)}
                placeholder="会话标题"
                autoFocus
                className="h-7 w-[200px] text-xs font-medium bg-card px-2"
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

          {/* 运行态与恢复按钮 */}
          {activeRun && activeRun.status !== 'running' && activeRun.status !== 'cancelling' && (
            <div className="flex items-center gap-2 ml-2">
              <Badge variant={RUN_STATUS_MAP[activeRun.status].variant} className="text-[11px] h-5 px-1.5">
                {RUN_STATUS_MAP[activeRun.status].label}
              </Badge>
              {RUN_STATUS_MAP[activeRun.status].canResume && (
                <Button
                  variant="default"
                  size="sm"
                  onClick={handleResumeRun}
                  className="h-6 text-[11px] px-2 gap-1"
                >
                  <Play className="h-2.5 w-2.5 fill-current" />
                  恢复执行
                </Button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <span className="text-[14px] font-semibold text-foreground">
            新对话
          </span>
          {effectiveProject && (
            <span className="text-[11px] text-muted-foreground bg-secondary px-2.5 py-0.5 rounded-full font-medium">
              📁 {effectiveProject.name}
            </span>
          )}
        </div>
      )}
    </div>

    {/* 会话上下文统计、连接状态与审查入口。 */}
    <div className="flex items-center gap-1.5 shrink-0">
      {!isGatewayHealthy ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={prepareGatewayAndInitialize}
          className="h-7 rounded-full text-xs text-destructive gap-1.5 px-2.5 hover:bg-destructive-muted"
        >
          <span className="h-2 w-2 rounded-full bg-destructive animate-pulse" />
          网关未连接 · 重试
        </Button>
      ) : isRunActive ? (
        <div className="flex items-center gap-1.5 text-xs text-primary bg-primary/10 px-2.5 py-0.5 rounded-full font-medium">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full rounded-full bg-primary opacity-60 animate-ping motion-reduce:animate-none" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
          </span>
          <span>运行中</span>
        </div>
      ) : null}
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

      {currentSession && <IconButton
        aria-label="计划文档" tooltip="计划文档" size="icon-sm"
        onClick={onOpenPlans}
        className="text-muted-foreground hover:text-foreground">
        <FileText className="h-4 w-4" />
      </IconButton>}

      {onToggleTerminal && <IconButton aria-label="工作区终端" tooltip="工作区终端 (Ctrl+&#96;) · 在 Gateway 主机执行" size="icon-sm"
        aria-expanded={terminalOpen} onClick={onToggleTerminal}
        className={terminalOpen ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}>
        <SquareTerminal className="h-4 w-4" />
      </IconButton>}
      {fileManagerAvailable && <IconButton aria-label="文件管理器" tooltip="文件管理器" size="icon-sm"
        aria-expanded={activeBuiltinPage === 'file-manager'} onClick={() => onToggleBuiltinTab('file-manager')}
        className={activeBuiltinPage === 'file-manager' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}>
        <FolderTree className="h-4 w-4" />
      </IconButton>}
      {gitAvailable && <IconButton aria-label="文件变更" tooltip="文件变更与 Git 提交" size="icon-sm"
        aria-expanded={activeBuiltinPage === 'git'} onClick={() => onToggleBuiltinTab('git')}
        className={activeBuiltinPage === 'git' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}>
        <FolderGit2 className="h-4 w-4" />
      </IconButton>}
      {browserAvailable && <IconButton aria-label="浏览器" size="icon-sm"
        aria-expanded={activeBuiltinPage === 'browser'} onClick={() => onToggleBuiltinTab('browser')}
        className={activeBuiltinPage === 'browser' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}>
        <Globe className="h-4 w-4" />
      </IconButton>}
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
      {currentSession && <SessionActionsMenu key={currentSession.id} sessionId={currentSession.id} isGatewayHealthy={isGatewayHealthy} />}
    </div>
  </header>
  )
}
