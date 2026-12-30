import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import type { Project } from '@keiko/protocol/domain'
import type { AgentSummary, AutomationLogView, AutomationView } from '@keiko/protocol/gateway'
import {
  AlertTriangle,
  Archive,
  Bot,
  CalendarClock,
  ExternalLink,
  Folder,
  Loader2,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Square,
  Trash2,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  archiveAutomation,
  deleteAutomation,
  enableAutomation,
  getAutomation,
  isGatewayAuthenticationError,
  listAgents,
  listAutomationLogs,
  listProjects,
  pauseAutomation,
  runAutomationNow,
  stopAutomationLog,
  subscribeAutomations,
} from '../../models/gateway/api.js'
import {
  AUTOMATION_SESSION_MODE_LABELS,
  AUTOMATION_STATUS_META,
  AUTOMATION_STATUS_REASON_LABELS,
  formatAutomationReasonCode,
  formatAutomationScheduleSummary,
  formatDateTimeInTimeZone,
  formatDateTimeWithSeconds,
  resolveAutomationLogDisplayStatus,
} from '../../models/automations/format.js'
import { isVersionConflictError, notifyVersionConflict } from '../../models/gateway/version-conflict.js'
import { useAuth, usePermission } from '../auth/usePermission.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog.js'
import { AutomationsShell } from './AutomationsShell.js'

/** 自动化规则详情与独立执行历史分页页：支持启停、立即运行、打开专属会话、定位单轮 Run 及删除闭环。 */
export function AutomationDetailPage({
  onAuthenticationRequired,
}: {
  onAuthenticationRequired?: () => void | Promise<unknown>
}) {
  const navigate = useNavigate()
  const { automationId } = useParams<{ automationId: string }>()
  const { principal } = useAuth()
  const canWriteChat = usePermission('chat:write')

  const [automation, setAutomation] = useState<AutomationView | null>(null)
  const [logs, setLogs] = useState<AutomationLogView[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [agents, setAgents] = useState<AgentSummary[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [highFreqDialogOpen, setHighFreqDialogOpen] = useState(false)

  const loadDetail = useCallback(async (silent = false) => {
    if (!automationId) return
    if (!silent) setLoading(true)
    try {
      const [detail, logsPage, agentsRes, projectsRes] = await Promise.all([
        getAutomation(automationId),
        listAutomationLogs(automationId, { limit: 20 }),
        listAgents(),
        listProjects(),
      ])
      setAutomation(detail)
      setLogs([...logsPage.logs])
      setNextCursor(logsPage.nextCursor)
      setAgents(agentsRes.agents)
      setProjects(projectsRes)
      setError(null)
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) {
        void onAuthenticationRequired?.()
        return
      }
      setError((cause as Error).message || '加载自动化详情失败')
    } finally {
      setLoading(false)
    }
  }, [automationId, onAuthenticationRequired])

  useEffect(() => {
    void loadDetail(false)
  }, [loadDetail])

  // WS 唤醒与回前台核对快照
  useEffect(() => {
    if (!automationId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleRefresh = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        void loadDetail(true)
      }, 150)
    }
    const unsubscribe = subscribeAutomations({
      onChanged: (event) => {
        if (!event.automationId || event.automationId === automationId) {
          scheduleRefresh()
        }
      },
      onReconnected: () => scheduleRefresh(),
      onAuthError: () => { void onAuthenticationRequired?.() },
    })
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') scheduleRefresh()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      if (timer) clearTimeout(timer)
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [automationId, loadDetail, onAuthenticationRequired])

  const loadMoreLogs = async () => {
    if (!automationId || !nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const page = await listAutomationLogs(automationId, { cursor: nextCursor, limit: 20 })
      setLogs((current) => {
        const seen = new Set(current.map((item) => item.id))
        return [...current, ...page.logs.filter((item) => !seen.has(item.id))]
      })
      setNextCursor(page.nextCursor)
    } catch (cause) {
      toast.error((cause as Error).message || '加载更多日志失败')
    } finally {
      setLoadingMore(false)
    }
  }

  const agent = useMemo(
    () => agents.find((item) => item.id === automation?.agentId) ?? null,
    [agents, automation?.agentId],
  )
  const project = useMemo(
    () => (automation?.projectId ? projects.find((item) => item.id === automation.projectId) ?? null : null),
    [projects, automation?.projectId],
  )
  const isCreator = Boolean(principal?.kind === 'user' && automation && principal.userId === automation.createdBy)
  const isAdmin = Boolean(principal?.isAdmin)
  const hasActiveLog = logs.some((log) => log.status === 'queued' || log.status === 'running')

  const handleEnable = async (confirmHighFrequency = false) => {
    if (!automation || busyAction) return
    setBusyAction('enable')
    try {
      const updated = await enableAutomation(automation.id, { confirmHighFrequency }, automation.revision)
      setAutomation(updated)
      setHighFreqDialogOpen(false)
      toast.success('已启用自动化规则')
    } catch (cause) {
      const code = (cause as Error & { code?: string }).code
      if (code === 'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED') {
        setHighFreqDialogOpen(true)
      } else if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '自动化规则', onRefresh: () => void loadDetail(true) })
      } else {
        toast.error((cause as Error).message || '启用失败')
      }
    } finally {
      setBusyAction(null)
    }
  }

  const handlePause = async () => {
    if (!automation || busyAction) return
    setBusyAction('pause')
    try {
      const updated = await pauseAutomation(automation.id, automation.revision)
      setAutomation(updated)
      toast.success('已暂停自动化规则（不影响已在途执行）')
    } catch (cause) {
      if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '自动化规则', onRefresh: () => void loadDetail(true) })
      } else {
        toast.error((cause as Error).message || '暂停失败')
      }
    } finally {
      setBusyAction(null)
    }
  }

  const handleRunNow = async () => {
    if (!automation || busyAction) return
    setBusyAction('run')
    try {
      const result = await runAutomationNow(automation.id, `run_now_${crypto.randomUUID()}`)
      setAutomation(result.automation)
      await loadDetail(true)
      if (result.alreadyRunning) {
        toast.info('当前已有在途执行，未重复追加新轮次')
      } else {
        toast.success('已发起立即执行')
      }
    } catch (cause) {
      toast.error((cause as Error).message || '立即运行失败')
    } finally {
      setBusyAction(null)
    }
  }

  const handleArchive = async () => {
    if (!automation || busyAction) return
    setBusyAction('archive')
    try {
      const updated = await archiveAutomation(automation.id, automation.revision)
      setAutomation(updated)
      setArchiveDialogOpen(false)
      toast.success('已归档自动化规则，历史日志与会话已保留')
    } catch (cause) {
      if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '自动化规则', onRefresh: () => void loadDetail(true) })
      } else {
        toast.error((cause as Error).message || '归档失败')
      }
    } finally {
      setBusyAction(null)
    }
  }

  const handleDelete = async () => {
    if (!automation || busyAction) return
    setBusyAction('delete')
    try {
      await deleteAutomation(automation.id, automation.revision)
      toast.success(`已删除自动化「${automation.title}」及其关联会话与日志`)
      navigate('/automations', { replace: true })
    } catch (cause) {
      if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '自动化规则', onRefresh: () => void loadDetail(true) })
      } else {
        toast.error((cause as Error).message || '删除失败')
      }
    } finally {
      setBusyAction(null)
    }
  }

  const handleStopLog = async (log: AutomationLogView) => {
    if (!automation || busyAction) return
    setBusyAction(`stop:${log.id}`)
    try {
      await stopAutomationLog(automation.id, log.id)
      toast.success('已提交停止请求')
      await loadDetail(true)
    } catch (cause) {
      toast.error((cause as Error).message || '停止失败')
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <AutomationsShell
      title={automation?.title || '自动化详情'}
      subtitle={automation ? formatAutomationScheduleSummary(automation.scheduleKind, automation.scheduleConfig, automation.timeZone) : undefined}
      backTo="/automations"
      backLabel="返回列表"
      actions={automation && (
        <>
          <Button type="button" variant="ghost" size="sm" onClick={() => void loadDetail(true)}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>刷新</span>
          </Button>
          {isCreator && canWriteChat && automation.canManualRun && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busyAction !== null}
              title="立即触发一次真实执行，权限和 30 分钟时限与定时执行相同"
              onClick={() => void handleRunNow()}
            >
              <Zap className="h-3.5 w-3.5" aria-hidden="true" />
              <span>立即运行</span>
            </Button>
          )}
          {automation.status === 'enabled' && (isCreator || isAdmin) && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => void handlePause()}
            >
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
              <span>暂停</span>
            </Button>
          )}
          {automation.status === 'paused' && isCreator && canWriteChat && (
            <Button
              type="button"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => void handleEnable(false)}
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>启用</span>
            </Button>
          )}
          {isCreator && canWriteChat && automation.status !== 'archived' && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => navigate(`/automations/${encodeURIComponent(automation.id)}/edit`)}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              <span>编辑</span>
            </Button>
          )}
        </>
      )}
    >
      {loading ? (
        <div role="status" className="flex min-h-[240px] items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>正在加载自动化详情…</span>
        </div>
      ) : error || !automation ? (
        <div role="alert" className="rounded-2xl border border-destructive/30 bg-destructive-muted p-6 text-center text-[13px] text-destructive">
          <p>{error || '自动化规则不存在'}</p>
          <Button type="button" variant="outline" size="sm" className="mt-4" onClick={() => navigate('/automations')}>
            返回列表
          </Button>
        </div>
      ) : (
        <div className="space-y-6 pb-12">
          {/* 规则摘要与状态卡片 */}
          <section className="rounded-2xl border border-border/80 bg-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={AUTOMATION_STATUS_META[automation.status].variant}>
                  {AUTOMATION_STATUS_META[automation.status].label}
                </Badge>
                {automation.effectiveAccessMode === 'full' && (
                  <Badge variant="warning">智能体当前权限：Full</Badge>
                )}
                {automation.effectiveAccessMode === 'auto' && (
                  <Badge variant="outline">智能体当前权限：Auto</Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {automation.sessionMode === 'reuse' && (
                  automation.sessionAvailability === 'available' && automation.sessionId ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => navigate(`/sessions/${encodeURIComponent(automation.sessionId!)}`)}
                    >
                      <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>打开专属会话</span>
                    </Button>
                  ) : automation.sessionAvailability === 'deleted' ? (
                    <Badge variant="warning">专属会话已删除（正文不可打开）</Badge>
                  ) : (
                    <span className="text-[12px] text-muted-foreground">首次派发后生成专属会话</span>
                  )
                )}

                {isCreator && automation.status !== 'archived' && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={hasActiveLog || busyAction !== null}
                    title={hasActiveLog ? '仍有未结束执行，请等待结束或先停止后再归档' : '归档规则并保留历史'}
                    onClick={() => setArchiveDialogOpen(true)}
                  >
                    <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>归档</span>
                  </Button>
                )}

                {(isCreator || isAdmin) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    disabled={automation.status === 'enabled' || hasActiveLog || busyAction !== null}
                    title={
                      automation.status === 'enabled'
                        ? '请先暂停规则后再删除'
                        : hasActiveLog
                          ? '仍有未结束执行，请先停止后再删除'
                          : '删除规则及所有关联会话与日志'
                    }
                    onClick={() => setDeleteDialogOpen(true)}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>删除</span>
                  </Button>
                )}
              </div>
            </div>

            {automation.statusReason &&
              automation.statusReason !== 'MANUAL_PAUSE' &&
              automation.statusReason !== 'ONE_SHOT_COMPLETED' && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning-muted p-3 text-[12px] text-warning">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <div>
                    <div className="font-semibold">
                      {AUTOMATION_STATUS_REASON_LABELS[automation.statusReason]}
                    </div>
                    {automation.statusMessage && <div className="mt-0.5">{automation.statusMessage}</div>}
                  </div>
                </div>
              )}

            <dl className="grid gap-3 text-[12px] sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl bg-secondary/40 p-3">
                <dt className="flex items-center gap-1 text-muted-foreground">
                  <Bot className="h-3.5 w-3.5" aria-hidden="true" />
                  执行智能体
                </dt>
                <dd className="mt-1 font-medium text-foreground">{agent?.name || automation.agentId}</dd>
              </div>
              <div className="rounded-xl bg-secondary/40 p-3">
                <dt className="flex items-center gap-1 text-muted-foreground">
                  <Folder className="h-3.5 w-3.5" aria-hidden="true" />
                  所属项目
                </dt>
                <dd className="mt-1 font-medium text-foreground">{project ? project.name : '不指定项目'}</dd>
              </div>
              <div className="rounded-xl bg-secondary/40 p-3">
                <dt className="flex items-center gap-1 text-muted-foreground">
                  <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                  下次触发
                </dt>
                <dd className="mt-1 font-medium text-foreground tabular-nums">
                  {automation.status === 'enabled' && automation.nextRunAt
                    ? formatDateTimeInTimeZone(automation.nextRunAt, automation.timeZone)
                    : '—'}
                </dd>
              </div>
              <div className="rounded-xl bg-secondary/40 p-3">
                <dt className="text-muted-foreground">任务输出模式</dt>
                <dd className="mt-1 font-medium text-foreground">
                  {AUTOMATION_SESSION_MODE_LABELS[automation.sessionMode]}
                </dd>
              </div>
            </dl>

            <div className="rounded-xl border border-border/70 bg-background/70 p-3.5">
              <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">任务描述</div>
              <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed text-foreground">
                {automation.description}
              </pre>
            </div>
          </section>

          {/* 独立执行历史分页表 */}
          <section className="rounded-2xl border border-border/80 bg-card p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-[14px] font-semibold text-foreground">执行历史</h2>
              <span className="text-[12px] text-muted-foreground">每条执行、跳过或错过均为独立记录</span>
            </div>

            {logs.length === 0 ? (
              <p className="py-10 text-center text-[13px] text-muted-foreground">
                暂无执行记录。可等待下次计划触发，或点击「立即运行」触发一次真实执行。
              </p>
            ) : (
              <div className="divide-y divide-border/60 rounded-xl border border-border/70">
                {logs.map((log) => {
                  const statusMeta = resolveAutomationLogDisplayStatus(log.status, log.liveRunStatus)
                  const reasonText = formatAutomationReasonCode(log.reasonCode)
                  const isActive = log.status === 'queued' || log.status === 'running'
                  const canOpenRun = Boolean(log.sessionId && log.runId && log.sessionAvailable)
                  return (
                    <div key={log.id} className="flex flex-wrap items-center justify-between gap-3 p-3.5 text-[12px]">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                          <Badge variant="outline" className="text-[11px]">
                            {log.source === 'manual' ? '手动触发' : '定时触发'}
                          </Badge>
                          {log.scheduledAt && (
                            <span className="text-muted-foreground tabular-nums">
                              计划：{formatDateTimeWithSeconds(log.scheduledAt, automation.timeZone)}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                          <span>受理：{formatDateTimeWithSeconds(log.createdAt, automation.timeZone)}</span>
                          {log.startedAt && <span>开始：{formatDateTimeWithSeconds(log.startedAt, automation.timeZone)}</span>}
                          {log.finishedAt && <span>结束：{formatDateTimeWithSeconds(log.finishedAt, automation.timeZone)}</span>}
                        </div>
                        {reasonText && (
                          <div className="text-[11px] text-warning">{reasonText}</div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {isActive && (isCreator || isAdmin) && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyAction === `stop:${log.id}`}
                            onClick={() => void handleStopLog(log)}
                          >
                            <Square className="h-3 w-3" aria-hidden="true" />
                            <span>停止本次</span>
                          </Button>
                        )}
                        {canOpenRun ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => navigate(`/sessions/${encodeURIComponent(log.sessionId!)}?runId=${encodeURIComponent(log.runId!)}`)}
                          >
                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>查看本次执行</span>
                          </Button>
                        ) : log.sessionId && !log.sessionAvailable ? (
                          <span className="text-[11px] text-muted-foreground">会话已删除</span>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {nextCursor && (
              <div className="flex justify-center pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loadingMore}
                  onClick={() => void loadMoreLogs()}
                >
                  {loadingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : '加载更多记录'}
                </Button>
              </div>
            )}
          </section>
        </div>
      )}

      {/* 归档确认弹窗 */}
      <Dialog open={archiveDialogOpen} onOpenChange={setArchiveDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>归档自动化规则</DialogTitle>
            <DialogDescription>
              归档后该规则不再定时或手动触发；已生成的专属会话与历史执行日志将继续保留供随时查阅。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setArchiveDialogOpen(false)}>取消</Button>
            <Button type="button" disabled={busyAction === 'archive'} onClick={() => void handleArchive()}>
              确认归档
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认弹窗 */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>永久删除自动化规则</DialogTitle>
            <DialogDescription>
              删除「{automation?.title}」将永久删除全部执行日志、关联会话和其中的人工追问，且不可恢复。确定删除吗？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setDeleteDialogOpen(false)}>取消</Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busyAction === 'delete'}
              onClick={() => void handleDelete()}
            >
              {busyAction === 'delete' && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              <span>永久删除</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 高频启用确认弹窗 */}
      <Dialog open={highFreqDialogOpen} onOpenChange={setHighFreqDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认启用高频自动化</DialogTitle>
            <DialogDescription>
              该计划触发间隔小于 5 分钟，高频执行会显著增加模型用量与本地存储消耗，请确认是否继续启用？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setHighFreqDialogOpen(false)}>取消</Button>
            <Button type="button" onClick={() => void handleEnable(true)}>确认并启用</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AutomationsShell>
  )
}
