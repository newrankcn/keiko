import React, { useState } from 'react'
import type { Session, Run, AgentSummary } from '../../models/types.js'
import {
  Activity,
  FolderOpen,
  ShieldCheck,
  Fingerprint,
  Copy,
  Check,
  Clock,
  Bot,
} from 'lucide-react'
import { Badge } from '../../ui/badge.js'
import { IconButton } from '../../ui/icon-button.js'
import { Separator } from '../../ui/separator.js'
import { ScrollArea } from '../../ui/scroll-area.js'
import { RUN_STATUS_MAP } from '../../models/conversation/status-mapping.js'
import { toast } from 'sonner'
import { appStore, selectSessionWorkingDirectory } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'

interface ContextInspectorProps {
  session: Session | null
  agent?: AgentSummary | null
  activeRun: Run | null
}

/**
 * 上下文审查侧栏（Context Inspector）
 *
 * 自适应右侧多标签栏宽度，展示智能体信息、工作目录、工具策略与运行元标识。
 */
export function ContextInspector({
  session,
  agent,
  activeRun,
}: ContextInspectorProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const handleCopy = async (key: string, text?: string | null) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      toast.success('已复制到剪贴板')
      setTimeout(() => setCopiedKey(null), 1500)
    } catch {
      toast.error('复制失败')
    }
  }

  const runStatusMeta = RUN_STATUS_MAP[activeRun?.status || 'idle']
  const workingDirectory = useStore(appStore, (state) => selectSessionWorkingDirectory(state, session?.id))
  const accessPolicy = activeRun?.effectiveAccessPolicy

  return (
    <aside
      aria-label="执行上下文审计"
      className="flex h-full min-h-0 w-full flex-col bg-card select-none"
    >
      {/* 顶部标题 */}
      <div className="h-[44px] px-4 border-b border-border/80 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
          <Activity className="h-3.5 w-3.5 text-primary" />
          <span>执行上下文审查</span>
        </div>
        <Badge variant={runStatusMeta.variant}>{runStatusMeta.label}</Badge>
      </div>

      <ScrollArea className="min-h-0 flex-1 p-4">
        <div className="space-y-4 text-[12px]">
          {/* 1. 负责智能体 */}
          <div>
            <h4 className="text-[12px] font-semibold text-foreground mb-2 flex items-center gap-1.5">
              <Bot className="h-3.5 w-3.5 text-primary" />
              负责智能体 (Agent)
            </h4>
            {session ? (
              <div className="space-y-1.5 bg-secondary p-2.5 rounded-[6px] text-muted-foreground">
                <div className="flex justify-between items-center">
                  <span>名称:</span>
                  <span className="font-semibold text-foreground">
                    {agent?.name || session.agentId}
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span>路由标识:</span>
                  <span className="font-mono text-[11px] text-foreground">
                    agent:{session.agentId}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0">模型适配:</span>
                  <span className="min-w-0 truncate font-mono text-[11px] text-foreground" title={agent?.modelId || 'default'}>
                    {agent?.modelId || 'default'}
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span>访问模式:</span>
                  <span className="font-medium text-foreground">
                    {accessPolicy?.mode === 'full' ? 'Full access' : accessPolicy?.mode === 'auto' ? 'Auto access' : '历史权限策略'}
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-muted-foreground text-[11px]">未选择会话</div>
            )}
          </div>

          <Separator />
          {/* 1. 运行状态 */}
          <div>
            <h4 className="text-[12px] font-semibold text-foreground mb-2 flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
              运行事实
            </h4>
            <div className="space-y-1.5 bg-secondary p-2.5 rounded-[6px] text-muted-foreground">
              <div className="flex justify-between items-center">
                <span>当前状态:</span>
                <span className="font-medium text-foreground">
                  {runStatusMeta.label}
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span>创建时间:</span>
                <span className="font-mono text-[11px] text-foreground">
                  {activeRun?.createdAt
                    ? new Date(activeRun.createdAt).toLocaleTimeString()
                    : '—'}
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span>更新时间:</span>
                <span className="font-mono text-[11px] text-foreground">
                  {activeRun?.updatedAt
                    ? new Date(activeRun.updatedAt).toLocaleTimeString()
                    : '—'}
                </span>
              </div>
            </div>
          </div>

          <Separator />

          {/* 2. 当前会话工作目录 */}
          <div>
            <h4 className="text-[12px] font-semibold text-foreground mb-2 flex items-center gap-1.5">
              <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" />
              当前会话目录
            </h4>
            {workingDirectory ? (
              <div className="space-y-2 bg-secondary p-2.5 rounded-[6px]">
                <div>
                  <div className="flex items-center justify-between text-muted-foreground mb-0.5">
                    <span>根目录路径:</span>
                    <IconButton
                      aria-label="复制根目录路径"
                      size="icon-sm"
                      className="h-4 w-4 text-muted-foreground hover:text-foreground"
                      onClick={() => handleCopy('rootDir', workingDirectory)}
                    >
                      {copiedKey === 'rootDir' ? (
                        <Check className="h-3 w-3 text-success" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </IconButton>
                  </div>
                  <div className="font-mono text-[11px] text-foreground break-all p-1.5 rounded-[4px] bg-card border border-border/40 select-all">
                    {workingDirectory}
                  </div>
                </div>
              </div>
            ) : (
              <div className="text-muted-foreground text-[11px]">当前会话未指定工作目录</div>
            )}
          </div>

          <Separator />

          {/* 3. 工具策略 */}
          <div>
            <h4 className="text-[12px] font-semibold text-foreground mb-2 flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
              工具权限与策略
            </h4>
            <div className="text-muted-foreground text-[11px]">
              工具访问按当前 Agent 配置与本次审批决定。
            </div>
          </div>

          <Separator />

          {/* 4. 运行标识 */}
          <div>
            <h4 className="text-[12px] font-semibold text-foreground mb-2 flex items-center gap-1.5">
              <Fingerprint className="h-3.5 w-3.5 text-muted-foreground" />
              运行与会话标识
            </h4>
            <div className="space-y-2 bg-secondary p-2.5 rounded-[6px] text-muted-foreground font-mono text-[11px]">
              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <span className="font-sans text-[11px]">Run ID:</span>
                  {activeRun && (
                    <IconButton
                      aria-label="复制 Run ID"
                      size="icon-sm"
                      className="h-4 w-4"
                      onClick={() => handleCopy('runId', activeRun.id)}
                    >
                      {copiedKey === 'runId' ? (
                        <Check className="h-3 w-3 text-success" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </IconButton>
                  )}
                </div>
                <div className="truncate text-foreground select-all">
                  {activeRun?.id || '—'}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <span className="font-sans text-[11px]">Session ID:</span>
                  {session && (
                    <IconButton
                      aria-label="复制 Session ID"
                      size="icon-sm"
                      className="h-4 w-4"
                      onClick={() => handleCopy('sessionId', session.id)}
                    >
                      {copiedKey === 'sessionId' ? (
                        <Check className="h-3 w-3 text-success" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </IconButton>
                  )}
                </div>
                <div className="truncate text-foreground select-all">
                  {session?.id || '—'}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <span className="font-sans text-[11px]">环境引用:</span>
                </div>
                <div className="truncate text-foreground select-all">
                  local-host
                </div>
              </div>
            </div>
          </div>
        </div>
      </ScrollArea>
    </aside>
  )
}
