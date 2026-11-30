import React, { useState } from 'react'
import type { Session, Run, AgentSummary } from '../../models/types.js'
import {
  Square,
  Play,
  RefreshCw,
  Loader2,
  Terminal,
  Bot,
  FolderOpen,
  Copy,
  Check,
  Brain,
} from 'lucide-react'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip.js'
import { RUN_STATUS_MAP } from '../../models/conversation/status-mapping.js'
import { cancelRun, resumeRun } from '../../models/gateway/api.js'
import { toast } from 'sonner'
import { appStore, selectSessionWorkingDirectory } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'

interface RunToolbarProps {
  session: Session | null
  agent?: AgentSummary | null
  activeRun: Run | null
  onRefresh: () => void
  isRefreshing?: boolean
}

/**
 * 运行工具栏（Run Toolbar）
 *
 * 遵循多 Agent 与会话优先设计：
 * - 展示当前会话 ID 与状态；
 * - 紧凑表达当前绑定的 Agent 与会话当前目录；
 * - 提供中止/恢复/刷新控制。
 */
export function RunToolbar({
  session,
  agent,
  activeRun,
  onRefresh,
  isRefreshing = false,
}: RunToolbarProps) {
  const [acting, setActing] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)

  const currentStatus = activeRun?.status || 'idle'
  const statusMeta = RUN_STATUS_MAP[currentStatus]
  const sessionExpired = Boolean(session?.expiresAt && Date.parse(session.expiresAt) <= Date.now())
  const accessMode = activeRun?.effectiveAccessPolicy?.mode ?? session?.permissionMode ?? agent?.accessMode ?? 'auto'
  const runDirectory = useStore(appStore, (state) => selectSessionWorkingDirectory(state, session?.id))
  const runDirectoryName =
    runDirectory?.split(/[\\/]/).filter(Boolean).at(-1) ??
    '工作目录'

  const handleCopyPath = async () => {
    if (!runDirectory) return
    try {
      await navigator.clipboard.writeText(runDirectory)
      setCopiedPath(true)
      toast.success('已复制工作目录')
      setTimeout(() => setCopiedPath(false), 1500)
    } catch {
      toast.error('复制失败')
    }
  }

  const handleCancel = async () => {
    if (!activeRun || acting) return
    setActing(true)
    try {
      await cancelRun(activeRun.id)
      toast.info('已请求中止任务')
      onRefresh()
    } catch (err) {
      toast.error(`中止任务失败: ${(err as Error).message}`)
    } finally {
      setActing(false)
    }
  }

  const handleResume = async () => {
    if (!activeRun || acting) return
    setActing(true)
    try {
      await resumeRun(activeRun.id)
      toast.success('已请求恢复任务执行')
      onRefresh()
    } catch (err) {
      toast.error(`恢复执行失败: ${(err as Error).message}`)
    } finally {
      setActing(false)
    }
  }

  return (
    <div className="h-[44px] border-b border-border bg-card px-4 flex items-center justify-between select-none shrink-0 z-10 gap-3">
      {/* 左侧：当前会话、绑定的 Agent 与关联工作区 */}
      <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
        <div className="flex items-center gap-1 shrink-0 text-muted-foreground">
          <Terminal className="h-3.5 w-3.5 text-primary" />
          <span className="text-[12px] font-medium text-foreground">会话:</span>
        </div>

        <span className="font-mono text-[12px] text-foreground bg-secondary px-2 py-0.5 rounded-[4px] truncate max-w-[150px]">
          {session ? session.id : '未选择会话'}
        </span>
        {session && <span title="Agent 记忆始终启用；本轮沿用创建时的上下文快照"
          className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
          <Brain className="h-3 w-3" />Agent 记忆
        </span>}

        {/* 绑定的 Agent */}
        {session && (
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="flex items-center gap-1 bg-primary/10 text-primary border border-primary/20 px-2 py-0.5 rounded text-[11px] font-medium shrink-0 cursor-help max-w-[140px] truncate">
                <Bot className="h-3 w-3 shrink-0" />
                <span className="truncate">
                  {agent?.name ? `${agent.name}` : `agent:${session.agentId}`}
                </span>
              </div>
            </TooltipTrigger>
            <TooltipContent className="text-xs space-y-0.5 font-sans">
              <div><strong>智能体:</strong> {agent?.name || session.agentId}</div>
              <div className="text-muted-foreground font-mono text-[11px]">ID: agent:{session.agentId}</div>
              {agent?.modelId && (
                <div className="text-muted-foreground font-mono text-[11px]">模型: {agent.modelId}</div>
              )}
              <div className="text-muted-foreground text-[11px]">访问模式: {accessMode === 'full' ? 'Full access' : 'Auto access'}</div>
            </TooltipContent>
          </Tooltip>
        )}

        {/* 当前会话配置的工作目录 */}
        {runDirectory && (
          <div className="hidden md:flex items-center gap-1 bg-secondary border border-border/40 px-2 py-0.5 rounded text-[11px] text-muted-foreground shrink-0 max-w-[200px] truncate">
            <FolderOpen className="h-3 w-3 shrink-0" />
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="truncate cursor-help font-medium text-foreground/80">
                  {runDirectoryName}
                </span>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-[11px] max-w-sm break-all">
                {runDirectory}
              </TooltipContent>
            </Tooltip>

            <IconButton
              aria-label="复制工作目录"
              size="icon-sm"
              className="h-4 w-4 p-0 text-muted-foreground hover:text-foreground"
              onClick={handleCopyPath}
            >
              {copiedPath ? (
                <Check className="h-2.5 w-2.5 text-success" />
              ) : (
                <Copy className="h-2.5 w-2.5" />
              )}
            </IconButton>
          </div>
        )}

        {session && (
          <Badge variant={statusMeta.variant} className="shrink-0">
            {statusMeta.label}
          </Badge>
        )}
      </div>

      {/* 右侧：状态敏感动作与刷新 */}
      <div className="flex items-center gap-2 shrink-0">
        {/* 中止任务：仅在 running 或 waiting_approval 时允许 */}
        {statusMeta.canCancel && (
          <Button
            variant="outline"
            size="sm"
            disabled={acting}
            onClick={handleCancel}
            className="h-[28px] text-[12px] text-destructive hover:text-destructive border-destructive/30 hover:bg-destructive-muted gap-1"
          >
            {acting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Square className="h-3 w-3 fill-current" />
            )}
            中止任务
          </Button>
        )}

        {/* 恢复执行：仅在 interrupted 时允许 */}
        {statusMeta.canResume && (
          <Button
            variant="default"
            size="sm"
            disabled={acting || sessionExpired}
            onClick={handleResume}
            className="h-[28px] text-[12px] gap-1"
          >
            {acting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Play className="h-3 w-3 fill-current" />
            )}
            恢复执行
          </Button>
        )}

        {/* 刷新状态按钮 */}
        <IconButton
          aria-label="刷新状态与消息"
          tooltip="刷新状态与消息"
          size="icon-sm"
          onClick={onRefresh}
          disabled={isRefreshing}
          className="text-muted-foreground hover:text-foreground"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
          />
        </IconButton>
      </div>
    </div>
  )
}
