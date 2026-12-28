import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import type { AutomationStatus, Project } from '@keiko/protocol/domain'
import type { AgentSummary, AutomationView } from '@keiko/protocol/gateway'
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  Folder,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  enableAutomation,
  isGatewayAuthenticationError,
  listAgents,
  listAutomations,
  listProjects,
  pauseAutomation,
  runAutomationNow,
  subscribeAutomations,
} from '../../models/gateway/api.js'
import {
  AUTOMATION_STATUS_META,
  AUTOMATION_STATUS_REASON_LABELS,
  formatAutomationScheduleSummary,
  formatDateTimeInTimeZone,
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

type StatusFilter = 'all' | AutomationStatus

const FILTER_TABS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'enabled', label: '已启用' },
  { value: 'paused', label: '已暂停' },
  { value: 'completed', label: '已结束' },
  { value: 'archived', label: '已归档' },
]

/** 自动化规则列表页：展示规则状态、下次触发、上次执行结果并提供快捷启停与立即运行。 */
export function AutomationsListPage({
  onAuthenticationRequired,
}: {
  onAuthenticationRequired?: () => void | Promise<unknown>
}) {
  const navigate = useNavigate()
  const { principal } = useAuth()
  const canWriteChat = usePermission('chat:write')

  const [automations, setAutomations] = useState<AutomationView[]>([])
  const [agents, setAgents] = useState<AgentSummary[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [highFreqConfirmTarget, setHighFreqConfirmTarget] = useState<AutomationView | null>(null)

  const agentMap = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents])
  const projectMap = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects])

  const loadData = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true)
    else setLoading(true)
    try {
      const [listRes, agentsRes, projectsRes] = await Promise.all([
        listAutomations(),
        listAgents(),
        listProjects(),
      ])
      setAutomations([...listRes.automations])
      setAgents(agentsRes.agents)
      setProjects(projectsRes)
      setError(null)
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) {
        void onAuthenticationRequired?.()
        return
      }
      setError((cause as Error).message || '加载自动化列表失败')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [onAuthenticationRequired])

  useEffect(() => {
    void loadData(false)
  }, [loadData])

  // WS 轻量变更唤醒 + 回前台主动核对快照
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleRefresh = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        void loadData(true)
      }, 150)
    }
    const unsubscribe = subscribeAutomations({
      onChanged: () => scheduleRefresh(),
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
  }, [loadData, onAuthenticationRequired])

  const filtered = useMemo(() => {
    if (filter === 'all') return automations
    return automations.filter((item) => item.status === filter)
  }, [automations, filter])

  const handleToggleEnable = async (item: AutomationView, confirmHighFrequency = false) => {
    if (busyId) return
    setBusyId(item.id)
    try {
      if (item.status === 'enabled') {
        const updated = await pauseAutomation(item.id, item.revision)
        setAutomations((current) => current.map((row) => (row.id === updated.id ? updated : row)))
        toast.success(`已暂停「${updated.title}」`)
      } else {
        const updated = await enableAutomation(item.id, { confirmHighFrequency }, item.revision)
        setAutomations((current) => current.map((row) => (row.id === updated.id ? updated : row)))
        toast.success(`已启用「${updated.title}」`)
        setHighFreqConfirmTarget(null)
      }
    } catch (cause) {
      const code = (cause as Error & { code?: string }).code
      if (code === 'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED') {
        setHighFreqConfirmTarget(item)
      } else if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '自动化规则', onRefresh: () => void loadData(true) })
      } else {
        toast.error((cause as Error).message || '操作失败')
      }
    } finally {
      setBusyId(null)
    }
  }

  const handleRunNow = async (item: AutomationView) => {
    if (busyId) return
    setBusyId(item.id)
    try {
      const result = await runAutomationNow(item.id, `run_now_${crypto.randomUUID()}`)
      setAutomations((current) => current.map((row) => (row.id === result.automation.id ? result.automation : row)))
      if (result.alreadyRunning) {
        toast.info(`「${item.title}」已有正在进行的执行，已为你保留当前运行位`)
      } else {
        toast.success(`已触发「${item.title}」立即执行`)
      }
    } catch (cause) {
      toast.error((cause as Error).message || '立即运行失败')
    } finally {
      setBusyId(null)
    }
  }

  const isCreator = (item: AutomationView) =>
    principal?.kind === 'user' && principal.userId === item.createdBy

  return (
    <AutomationsShell
      title="自动化"
      subtitle="按计划由在线 Gateway 自动触发智能体执行，离线不补跑，每轮单独记录"
      actions={
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={refreshing}
            onClick={() => void loadData(true)}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>刷新</span>
          </Button>
          {canWriteChat && (
            <Button type="button" size="sm" onClick={() => navigate('/automations/new')}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>新建自动化</span>
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {/* 状态筛选条 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="按规则状态筛选">
            {FILTER_TABS.map((tab) => {
              const count = tab.value === 'all'
                ? automations.length
                : automations.filter((item) => item.status === tab.value).length
              const active = filter === tab.value
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(tab.value)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium transition-colors cursor-pointer ${
                    active
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-secondary/70 text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className="text-[11px] opacity-80 tabular-nums">{count}</span>
                </button>
              )
            })}
          </div>
        </div>

        {error && (
          <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-destructive/30 bg-destructive-muted p-4 text-[13px] text-destructive">
            <span>{error}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadData(false)}>
              重试
            </Button>
          </div>
        )}

        {loading ? (
          <div role="status" className="flex min-h-[240px] items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>正在加载自动化规则…</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/50 px-6 py-16 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-secondary text-muted-foreground">
              <CalendarClock className="h-6 w-6" aria-hidden="true" />
            </div>
            <h2 className="mt-4 text-[15px] font-semibold text-foreground">
              {filter === 'all' ? '还没有自动化规则' : '当前状态下没有自动化规则'}
            </h2>
            <p className="mt-1.5 max-w-md text-[13px] text-muted-foreground">
              创建自动化规则后，关闭页面或客户端，在线 Gateway 仍会按计划触发智能体执行并保留完整执行台账。
            </p>
            {filter === 'all' && canWriteChat && (
              <Button type="button" className="mt-5" onClick={() => navigate('/automations/new')}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>新建自动化</span>
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {filtered.map((item) => {
              const statusMeta = AUTOMATION_STATUS_META[item.status]
              const agent = agentMap.get(item.agentId)
              const project = item.projectId ? projectMap.get(item.projectId) : null
              const lastStatus = item.lastLog
                ? resolveAutomationLogDisplayStatus(item.lastLog.status, item.activeRunStatus)
                : null
              const hasWarningReason = Boolean(
                item.statusReason &&
                item.statusReason !== 'MANUAL_PAUSE' &&
                item.statusReason !== 'ONE_SHOT_COMPLETED',
              )
              const owner = isCreator(item)
              const isBusy = busyId === item.id

              return (
                <article
                  key={item.id}
                  onClick={() => navigate(`/automations/${encodeURIComponent(item.id)}`)}
                  className="group rounded-2xl border border-border/80 bg-card p-4 transition-[border-color,box-shadow] duration-150 hover:border-border-strong hover:shadow-[var(--shadow-keiko-sm)] cursor-pointer"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="truncate text-[15px] font-semibold text-foreground">{item.title}</h2>
                        <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                        {item.effectiveAccessMode === 'full' && (
                          <Badge variant="warning" title="该规则关联的智能体当前处于免审批 Full 模式">
                            Full 模式
                          </Badge>
                        )}
                        <Badge variant="outline" className="text-[11px]">
                          {item.sessionMode === 'isolated' ? '独立输出' : '合并输出'}
                        </Badge>
                      </div>

                      {hasWarningReason && (
                        <div className="flex items-center gap-1.5 text-[12px] text-warning">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {item.statusMessage || AUTOMATION_STATUS_REASON_LABELS[item.statusReason!]}
                          </span>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <Bot className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{agent?.name || item.agentId}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Folder className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{project ? project.name : '—'}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{formatAutomationScheduleSummary(item.scheduleKind, item.scheduleConfig, item.timeZone)}</span>
                          <span className="opacity-70">({item.timeZone})</span>
                        </span>
                      </div>
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-1.5"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {owner && canWriteChat && item.canManualRun && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleRunNow(item)}
                        >
                          {isBusy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          <span>立即运行</span>
                        </Button>
                      )}
                      {item.status === 'enabled' && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleToggleEnable(item)}
                        >
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>暂停</span>
                        </Button>
                      )}
                      {item.status === 'paused' && owner && canWriteChat && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleToggleEnable(item)}
                        >
                          <Play className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>启用</span>
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-[12px] text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                      <span>
                        下次触发：
                        <strong className="font-medium text-foreground">
                          {item.status === 'enabled' && item.nextRunAt
                            ? formatDateTimeInTimeZone(item.nextRunAt, item.timeZone)
                            : '—'}
                        </strong>
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        上次执行：
                        {lastStatus ? (
                          <Badge variant={lastStatus.variant} className="h-5 px-2 text-[11px]">
                            {lastStatus.label}
                          </Badge>
                        ) : (
                          <span>—</span>
                        )}
                      </span>
                    </div>
                    <span className="text-[11px] text-primary opacity-80 group-hover:opacity-100">
                      查看详情与记录 →
                    </span>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>

      {/* 高频启用二次确认弹窗 */}
      <Dialog
        open={Boolean(highFreqConfirmTarget)}
        onOpenChange={(open) => { if (!open) setHighFreqConfirmTarget(null) }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认启用高频自动化</DialogTitle>
            <DialogDescription>
              「{highFreqConfirmTarget?.title}」的触发间隔小于 5 分钟（例如每分钟计划每 24 小时最多触发 1,440 次）。高频执行会显著增加模型 Token 消耗、上下文长度与本地磁盘增长，请确认是否继续启用？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setHighFreqConfirmTarget(null)}>
              取消
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (highFreqConfirmTarget) void handleToggleEnable(highFreqConfirmTarget, true)
              }}
            >
              确认并启用
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AutomationsShell>
  )
}
