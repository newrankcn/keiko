import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import type { AutomationSessionMode, Project } from '@keiko/protocol/domain'
import type {
  AgentSummary,
  AutomationView,
  ModelProviderView,
  PreviewAutomationScheduleResponse,
} from '@keiko/protocol/gateway'
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  Folder,
  HelpCircle,
  Loader2,
  Lock,
  ShieldAlert,
  Sparkles,
  X,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  createAutomation,
  getAutomation,
  isGatewayAuthenticationError,
  listAgents,
  listAutomations,
  listModelProviders,
  listProjects,
  optimizeAutomationDraft,
  previewAutomationSchedule,
  updateAutomation,
} from '../../models/gateway/api.js'
import {
  COMMON_IANA_TIMEZONES,
  WEEKDAY_OPTIONS,
  createDefaultScheduleFormState,
  formatDateTimeInTimeZone,
  formStateToScheduleInput,
  scheduleConfigToFormState,
  type AutomationScheduleFormState,
  type AutomationSchedulePreset,
} from '../../models/automations/format.js'
import { isVersionConflictError, notifyVersionConflict } from '../../models/gateway/version-conflict.js'
import { usePermission } from '../auth/usePermission.js'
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip.js'
import { AutomationsShell } from './AutomationsShell.js'

const PRESET_OPTIONS: ReadonlyArray<{ value: AutomationSchedulePreset; label: string }> = [
  { value: 'once', label: '不重复' },
  { value: 'interval', label: '间隔' },
  { value: 'hourly', label: '每小时' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'custom_cron', label: '自定义' },
]

const NO_PROJECT_VALUE = '__none__'

const DESCRIPTION_PLACEHOLDER = [
  '# 目标',
  '你希望智能体定期完成什么？',
  '',
  '# 上下文',
  '这项工作面向谁？有哪些约束？（请勿填写明文密钥）',
  '',
  '# 步骤',
  '1. ...',
  '2. ...',
].join('\n')

const SELECT_CLASS_NAME =
  'h-[38px] w-full appearance-none rounded-xl border border-border/80 bg-card pl-3.5 pr-9 text-[13px] text-foreground shadow-[var(--shadow-keiko-sm)] transition-[border-color,box-shadow] duration-150 hover:border-border-strong focus:border-border-strong focus:outline-none focus:ring-2 focus:ring-ring/15 disabled:cursor-not-allowed disabled:opacity-60'

const CONTROL_INPUT_CLASS_NAME =
  'h-[38px] w-full rounded-xl border border-border/80 bg-card px-3 text-[13px] text-foreground shadow-[var(--shadow-keiko-sm)] transition-[border-color,box-shadow] duration-150 hover:border-border-strong focus:border-border-strong focus:outline-none focus:ring-2 focus:ring-ring/15 [color-scheme:light] dark:[color-scheme:dark]'

interface DraftOptimizationSuggestion {
  baseDescription: string
  suggestedDescription: string
  modelId: string
  durationMs: number
}

/** 自动化新建与编辑双栏表单页：左侧聚焦标题与任务指令编辑，右侧集中配置智能体、计划时间、输出模式与权限提示。 */
export function AutomationFormPage({
  mode,
  onAuthenticationRequired,
}: {
  mode: 'create' | 'edit'
  onAuthenticationRequired?: () => void | Promise<unknown>
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const { automationId } = useParams<{ automationId: string }>()
  const canFullAccess = usePermission('chat:full_access')

  const routeState = (location.state ?? {}) as { agentId?: string; projectId?: string }

  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [existing, setExisting] = useState<AutomationView | null>(null)
  const [agents, setAgents] = useState<AgentSummary[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [providers, setProviders] = useState<ModelProviderView[]>([])

  // 表单核心字段
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [agentId, setAgentId] = useState('')
  const [projectId, setProjectId] = useState<string>('')
  const [sessionMode, setSessionMode] = useState<AutomationSessionMode>('reuse')
  const [timeZone, setTimeZone] = useState('Asia/Shanghai')
  const [schedule, setSchedule] = useState<AutomationScheduleFormState>(() => createDefaultScheduleFormState())

  // 计划预览状态
  const [preview, setPreview] = useState<PreviewAutomationScheduleResponse | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewExpanded, setPreviewExpanded] = useState(false)

  // AI 草稿优化状态
  const [optimizing, setOptimizing] = useState(false)
  const [suggestion, setSuggestion] = useState<DraftOptimizationSuggestion | null>(null)
  const optimizeAbortRef = useRef<AbortController | null>(null)

  // 高频二次确认弹窗
  const [pendingSubmitAction, setPendingSubmitAction] = useState<'paused' | 'enabled' | 'save' | null>(null)
  const submitKeyRef = useRef<string>(crypto.randomUUID())

  const loadFormContext = useCallback(async () => {
    setLoading(true)
    try {
      const [agentsRes, projectsRes, providersRes, listRes, existingAuto] = await Promise.all([
        listAgents(),
        listProjects(),
        listModelProviders().catch(() => [] as ModelProviderView[]),
        listAutomations().catch(() => ({ automations: [], defaultTimeZone: 'Asia/Shanghai' })),
        mode === 'edit' && automationId ? getAutomation(automationId) : Promise.resolve(null),
      ])
      setAgents(agentsRes.agents)
      setProjects(projectsRes)
      setProviders(providersRes)

      if (mode === 'edit' && existingAuto) {
        setExisting(existingAuto)
        setTitle(existingAuto.title)
        setDescription(existingAuto.description)
        setAgentId(existingAuto.agentId)
        setProjectId(existingAuto.projectId ?? '')
        setSessionMode(existingAuto.sessionMode)
        setTimeZone(existingAuto.timeZone)
        setSchedule(scheduleConfigToFormState(
          existingAuto.scheduleKind,
          existingAuto.scheduleConfig,
          existingAuto.timeZone,
        ))
      } else {
        const defaultAgent = routeState.agentId && agentsRes.agents.some((a) => a.id === routeState.agentId)
          ? routeState.agentId
          : agentsRes.defaultAgentId || agentsRes.agents[0]?.id || ''
        setAgentId(defaultAgent)
        if (routeState.projectId) {
          const matchedProject = projectsRes.find((p) => p.id === routeState.projectId)
          if (matchedProject && (!matchedProject.agentId || matchedProject.agentId === defaultAgent)) {
            setProjectId(matchedProject.id)
          }
        }
        setTimeZone(listRes.defaultTimeZone || 'Asia/Shanghai')
      }
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) {
        void onAuthenticationRequired?.()
        return
      }
      toast.error((cause as Error).message || '加载自动化表单数据失败')
    } finally {
      setLoading(false)
    }
  }, [automationId, mode, onAuthenticationRequired, routeState.agentId, routeState.projectId])

  useEffect(() => {
    void loadFormContext()
    return () => { optimizeAbortRef.current?.abort() }
  }, [loadFormContext])

  const selectedAgent = useMemo(
    () => agents.find((item) => item.id === agentId) ?? null,
    [agents, agentId],
  )
  const availableProjects = useMemo(
    () => projects.filter((project) => !project.agentId || project.agentId === agentId),
    [projects, agentId],
  )
  const selectedProject = useMemo(
    () => (projectId ? projects.find((item) => item.id === projectId) ?? null : null),
    [projects, projectId],
  )
  const selectedModel = useMemo(() => {
    if (!selectedAgent?.modelId) return null
    for (const provider of providers) {
      const matched = provider.models.find((m) => `${provider.id}/${m.id}` === selectedAgent.modelId)
      if (matched) return matched
    }
    return null
  }, [providers, selectedAgent?.modelId])

  // reuse 模式已创建绑定会话后，不可切换 Agent、项目或输出模式。
  const scopeLocked = Boolean(mode === 'edit' && existing?.sessionMode === 'reuse' && existing.sessionId)
  const missingFullAccess = selectedAgent?.accessMode === 'full' && !canFullAccess
  const missingContextWindow = Boolean(selectedAgent?.modelId && selectedModel && !selectedModel.contextWindow)

  const handleAgentChange = (nextAgentId: string) => {
    setAgentId(nextAgentId)
    if (projectId) {
      const proj = projects.find((item) => item.id === projectId)
      if (proj?.agentId && proj.agentId !== nextAgentId) {
        setProjectId('')
        toast.info(`已清空不适用于新智能体的专属项目「${proj.name}」`)
      }
    }
  }

  // 防抖调用服务端预览计算未来触发时间与高频标识
  useEffect(() => {
    if (loading) return
    const scheduleInput = formStateToScheduleInput(schedule)
    if (!scheduleInput) {
      setPreview(null)
      setPreviewError('请完整填写计划时间配置')
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setPreviewLoading(true)
      void previewAutomationSchedule({
        schedule: scheduleInput,
        timeZone,
        count: 5,
      }, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return
          setPreview(result)
          setPreviewError(null)
        })
        .catch((cause) => {
          if (controller.signal.aborted) return
          setPreview(null)
          setPreviewError((cause as Error).message || '计划表达式无效')
        })
        .finally(() => {
          if (!controller.signal.aborted) setPreviewLoading(false)
        })
    }, 260)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [loading, schedule, timeZone])

  const handleOptimizeDraft = async () => {
    if (optimizing) {
      optimizeAbortRef.current?.abort()
      setOptimizing(false)
      return
    }
    if (!agentId) {
      toast.error('请先选择执行智能体')
      return
    }
    if (!description.trim()) {
      toast.error('请先填写需要优化的任务描述')
      return
    }
    const controller = new AbortController()
    optimizeAbortRef.current = controller
    const baseDescription = description
    setOptimizing(true)
    setSuggestion(null)
    const startedAt = Date.now()
    try {
      const result = await optimizeAutomationDraft({
        agentId,
        title: title.trim(),
        description: baseDescription,
      }, controller.signal)
      if (controller.signal.aborted) return
      setSuggestion({
        baseDescription,
        suggestedDescription: result.optimizedDescription,
        modelId: result.modelId,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    } catch (cause) {
      if (controller.signal.aborted) return
      toast.error(`AI 优化失败：${(cause as Error).message}`)
    } finally {
      if (optimizeAbortRef.current === controller) {
        optimizeAbortRef.current = null
        setOptimizing(false)
      }
    }
  }

  const executeSubmit = async (
    action: 'paused' | 'enabled' | 'save',
    confirmHighFrequency = false,
  ) => {
    if (submitting) return
    const trimmedTitle = title.trim()
    const trimmedDesc = description.trim()
    if (!trimmedTitle) {
      toast.error('请填写自动化标题')
      return
    }
    if (!trimmedDesc) {
      toast.error('请填写任务描述')
      return
    }
    if (!agentId) {
      toast.error('请选择执行智能体')
      return
    }
    if (missingFullAccess) {
      toast.error('目标智能体当前为免审批 Full 模式，当前账号缺少 chat:full_access 权限')
      return
    }
    const scheduleInput = formStateToScheduleInput(schedule)
    if (!scheduleInput) {
      toast.error('请完整填写触发计划')
      return
    }

    const willBeEnabled = mode === 'create' ? action === 'enabled' : existing?.status === 'enabled'
    if (willBeEnabled && preview?.highFrequency && !confirmHighFrequency) {
      setPendingSubmitAction(action)
      return
    }

    setSubmitting(true)
    try {
      if (mode === 'create') {
        const created = await createAutomation({
          title: trimmedTitle,
          description: trimmedDesc,
          agentId,
          projectId: projectId || null,
          sessionMode,
          schedule: scheduleInput,
          timeZone,
          initialStatus: action === 'enabled' ? 'enabled' : 'paused',
          ...(confirmHighFrequency ? { confirmHighFrequency: true } : {}),
        }, submitKeyRef.current)
        toast.success(action === 'enabled' ? `已创建并启用「${created.title}」` : `已保存为暂停「${created.title}」`)
        navigate(`/automations/${encodeURIComponent(created.id)}`, { replace: true })
      } else if (existing) {
        const updated = await updateAutomation(
          existing.id,
          {
            title: trimmedTitle,
            description: trimmedDesc,
            ...(!scopeLocked ? {
              agentId,
              projectId: projectId || null,
              sessionMode,
            } : {}),
            schedule: scheduleInput,
            timeZone,
            ...(confirmHighFrequency ? { confirmHighFrequency: true } : {}),
          },
          existing.revision,
        )
        toast.success(`已保存「${updated.title}」`)
        navigate(`/automations/${encodeURIComponent(updated.id)}`, { replace: true })
      }
      setPendingSubmitAction(null)
    } catch (cause) {
      const code = (cause as Error & { code?: string }).code
      if (code === 'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED') {
        setPendingSubmitAction(action)
      } else if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '自动化规则', onRefresh: () => void loadFormContext() })
      } else {
        toast.error((cause as Error).message || '保存自动化失败')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const timeZoneOptions = useMemo(() => {
    const set = new Set<string>(COMMON_IANA_TIMEZONES)
    if (timeZone) set.add(timeZone)
    return [...set]
  }, [timeZone])

  const backPath = mode === 'edit' && automationId
    ? `/automations/${encodeURIComponent(automationId)}`
    : '/automations'
  const backLabel = mode === 'edit' ? '返回详情' : '返回列表'
  const draftModifiedSinceOptimize = Boolean(suggestion && description !== suggestion.baseDescription)
  const effectiveDirectory = selectedProject?.directory ?? selectedAgent?.workspace ?? '默认工作区'
  const isFullAccessAgent = selectedAgent?.accessMode === 'full'
  const visiblePreviewTimes = preview
    ? (previewExpanded ? preview.nextRunTimes : preview.nextRunTimes.slice(0, 3))
    : []

  return (
    <AutomationsShell
      title={mode === 'create' ? '新建自动化' : `编辑自动化${existing ? ` · ${existing.title}` : ''}`}
      subtitle="设置执行时间、工作内容和任务组织方式。"
      layout="fill"
      surface="subtle"
      actions={
        <IconButton
          type="button"
          aria-label={backLabel}
          tooltip={backLabel}
          size="icon-sm"
          disabled={submitting}
          className="text-muted-foreground hover:text-foreground"
          onClick={() => navigate(backPath)}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </IconButton>
      }
      footer={
        <div className="mx-auto flex w-full max-w-6xl items-center justify-end gap-2.5">
          <Button
            type="button"
            variant="ghost"
            disabled={submitting}
            onClick={() => navigate(backPath)}
          >
            取消
          </Button>
          {mode === 'create' ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={loading || submitting || missingFullAccess}
                onClick={() => void executeSubmit('paused')}
              >
                保存为暂停
              </Button>
              <Button
                type="button"
                disabled={loading || submitting || missingFullAccess || Boolean(previewError)}
                onClick={() => void executeSubmit('enabled')}
                className="min-w-[96px] gap-1.5"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                <span>创建并启用</span>
              </Button>
            </>
          ) : (
            <Button
              type="button"
              disabled={loading || submitting || missingFullAccess || (existing?.status === 'enabled' && Boolean(previewError))}
              onClick={() => void executeSubmit('save')}
              className="min-w-[96px] gap-1.5"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              <span>保存修改</span>
            </Button>
          )}
        </div>
      }
    >
      {loading ? (
        <div role="status" className="flex flex-1 min-h-[280px] items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>正在加载配置…</span>
        </div>
      ) : (
        <div className="mx-auto flex w-full max-w-6xl flex-1 min-h-0 flex-col gap-5 pb-2 lg:flex-row lg:gap-7">
          {/* 左栏：白色文档式编辑画布（标题 + 任务描述 + AI 优化对比 + 底部工具条） */}
          <section
            aria-label="自动化任务内容"
            className="flex min-h-[420px] flex-1 min-w-0 flex-col rounded-2xl border border-border/70 bg-card shadow-[var(--shadow-keiko-sm)] lg:min-h-0"
          >
            <div className="flex flex-1 min-h-0 flex-col overflow-y-auto px-6 pt-6 pb-4 scrollbar-thin">
              <input
                id="automation-title"
                type="text"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="自动化任务名称"
                aria-label="自动化任务名称"
                maxLength={120}
                className="w-full shrink-0 border-0 bg-transparent p-0 text-[20px] font-semibold tracking-tight text-foreground placeholder:text-muted-foreground/55 focus:outline-none focus:ring-0"
              />

              <textarea
                id="automation-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder={DESCRIPTION_PLACEHOLDER}
                aria-label="任务描述"
                className="mt-4 min-h-[240px] w-full flex-1 resize-none border-0 bg-transparent p-0 text-[14px] leading-7 text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-0"
              />

              {/* AI 优化对比面板（只替换描述，绝不自动覆盖用户新编辑稿） */}
              {suggestion && (
                <div className="mt-4 shrink-0 rounded-xl border border-primary/25 bg-primary-muted/35 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
                      <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
                      <span>AI 优化建议</span>
                      <span className="text-[11px] font-normal text-muted-foreground">
                        ({suggestion.modelId} · {(suggestion.durationMs / 1000).toFixed(1)}s，无工具调用)
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setSuggestion(null)}
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>放弃</span>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          setDescription(suggestion.suggestedDescription)
                          setSuggestion(null)
                          toast.success('已应用优化后的描述（未自动保存）')
                        }}
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>应用到描述</span>
                      </Button>
                    </div>
                  </div>

                  {draftModifiedSinceOptimize && (
                    <div role="status" className="flex items-center gap-1.5 rounded-lg bg-warning-muted px-3 py-2 text-[12px] text-warning">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>优化生成期间你修改了原稿，系统不会自动覆盖；请对比确认后再决定是否应用。</span>
                    </div>
                  )}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border border-border/70 bg-card p-3">
                      <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">当前草稿</div>
                      <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[12px] leading-relaxed text-foreground scrollbar-thin">
                        {description}
                      </pre>
                    </div>
                    <div className="rounded-lg border border-primary/30 bg-card p-3">
                      <div className="mb-1.5 text-[11px] font-medium text-primary">优化建议</div>
                      <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[12px] leading-relaxed text-foreground scrollbar-thin">
                        {suggestion.suggestedDescription}
                      </pre>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 编辑器底栏：所属项目选择 + 权限指示 + AI 优化 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <DropdownMenu>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          disabled={scopeLocked}
                          aria-label="选择所属项目"
                          className="inline-flex h-8 max-w-[260px] items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-foreground/85 transition-colors hover:bg-accent/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
                        >
                          <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate">
                            {selectedProject ? selectedProject.name : '不指定项目'}
                          </span>
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        </button>
                      </DropdownMenuTrigger>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                      {scopeLocked
                        ? '已绑定专属会话，所属项目不可修改'
                        : `默认工作目录：${effectiveDirectory}`}
                    </TooltipContent>
                  </Tooltip>
                  <DropdownMenuContent align="start" side="top" className="w-72">
                    <DropdownMenuLabel className="px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                      所属项目（选填）
                    </DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    <DropdownMenuRadioGroup
                      value={projectId || NO_PROJECT_VALUE}
                      onValueChange={(next) => setProjectId(next === NO_PROJECT_VALUE ? '' : next)}
                    >
                      <DropdownMenuRadioItem value={NO_PROJECT_VALUE}>
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium">不指定项目</div>
                          <div className="truncate text-[11px] text-muted-foreground">
                            跟随智能体默认工作区
                          </div>
                        </div>
                      </DropdownMenuRadioItem>
                      {availableProjects.map((project) => (
                        <DropdownMenuRadioItem key={project.id} value={project.id}>
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium">{project.name}</div>
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              {project.directory}
                            </div>
                          </div>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {selectedAgent && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-[12px] font-medium text-muted-foreground select-none">
                        <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{isFullAccessAgent ? 'Full' : 'Auto'}</span>
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            missingFullAccess
                              ? 'bg-destructive'
                              : isFullAccessAgent
                                ? 'bg-warning'
                                : 'bg-success'
                          }`}
                        />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="top" className="max-w-xs leading-relaxed">
                      {isFullAccessAgent
                        ? '跟随智能体的 Full 权限；仍需逐次审批的操作不会执行。'
                        : '跟随智能体的 Auto 权限；需要审批的操作不会执行。'}
                    </TooltipContent>
                  </Tooltip>
                )}

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant={optimizing ? 'secondary' : 'ghost'}
                      size="sm"
                      disabled={!agentId || (!optimizing && !description.trim())}
                      onClick={() => void handleOptimizeDraft()}
                      className="h-8 gap-1.5 rounded-lg px-2.5 text-[12px] text-muted-foreground hover:text-foreground"
                    >
                      {optimizing ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          <span>取消优化</span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>AI 优化</span>
                        </>
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    使用当前智能体模型优化任务描述（仅生成建议，不会自动覆盖）
                  </TooltipContent>
                </Tooltip>
              </div>
            </div>
          </section>

          {/* 右栏：侧边配置项（智能体 / 计划时间 / 任务输出 / 执行权限） */}
          <aside
            aria-label="自动化规则配置"
            className="w-full shrink-0 space-y-6 pb-4 lg:w-[340px] lg:overflow-y-auto lg:pr-1 lg:pt-1 xl:w-[368px] scrollbar-thin"
          >
            {scopeLocked && (
              <div className="flex items-start gap-2 rounded-xl border border-border/70 bg-card/80 px-3 py-2.5 text-[12px] text-muted-foreground">
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  该规则已绑定专属会话，智能体、项目与输出模式已锁定；如需切换范围请新建规则。
                </span>
              </div>
            )}

            {/* 1. 执行智能体 */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="automation-agent" className="text-[13px] font-semibold text-foreground">
                  执行智能体
                </label>
                <span className="text-[11px] text-muted-foreground">本地 Gateway 运行</span>
              </div>
              <div className="relative">
                <select
                  id="automation-agent"
                  value={agentId}
                  disabled={scopeLocked}
                  onChange={(event) => handleAgentChange(event.target.value)}
                  className={SELECT_CLASS_NAME}
                >
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name || agent.id} ({agent.accessMode === 'full' ? 'Full' : 'Auto'})
                    </option>
                  ))}
                </select>
                <ChevronDown
                  aria-hidden="true"
                  className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                />
              </div>
              {selectedAgent && (
                <div className="space-y-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  <div className="flex items-center gap-1.5 truncate" title={selectedAgent.modelId || '未配置模型'}>
                    <Bot className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                    <span className="truncate">模型：{selectedAgent.modelId || '未配置模型'}</span>
                  </div>
                  <div className="truncate" title={effectiveDirectory}>
                    目录：{effectiveDirectory}
                  </div>
                </div>
              )}
            </div>

            {/* 2. 计划时间 */}
            <div className="space-y-2.5">
              <span className="block text-[13px] font-semibold text-foreground">计划时间</span>

              {/* 频率类型与时刻同行排版（匹配参考图） */}
              <div
                className={
                  schedule.preset === 'daily' || schedule.preset === 'weekly' || schedule.preset === 'hourly'
                    ? 'grid grid-cols-2 gap-2'
                    : schedule.preset === 'interval'
                      ? 'grid grid-cols-[minmax(0,0.88fr)_minmax(0,1.32fr)] gap-2'
                      : 'space-y-2'
                }
              >
                <div className="relative">
                  <select
                    aria-label="计划频率类型"
                    value={schedule.preset}
                    onChange={(event) => setSchedule((cur) => ({
                      ...cur,
                      preset: event.target.value as AutomationSchedulePreset,
                    }))}
                    className={SELECT_CLASS_NAME}
                  >
                    {PRESET_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <ChevronDown
                    aria-hidden="true"
                    className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  />
                </div>

                {(schedule.preset === 'daily' || schedule.preset === 'weekly') && (
                  <input
                    id={schedule.preset === 'daily' ? 'schedule-daily-time' : 'schedule-weekly-time'}
                    aria-label={schedule.preset === 'daily' ? '每天触发时刻' : '每周触发时刻'}
                    type="time"
                    value={schedule.timeOfDay}
                    onChange={(event) => setSchedule((cur) => ({ ...cur, timeOfDay: event.target.value }))}
                    className={`${CONTROL_INPUT_CLASS_NAME} tabular-nums`}
                  />
                )}

                {schedule.preset === 'hourly' && (
                  <div className="flex h-[38px] items-center justify-between gap-1.5 rounded-xl border border-border/80 bg-card px-3 text-[13px] shadow-[var(--shadow-keiko-sm)] focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/15">
                    <span className="shrink-0 text-muted-foreground">第</span>
                    <input
                      id="schedule-hourly-minute"
                      aria-label="每小时触发分钟（00–59）"
                      type="number"
                      min={0}
                      max={59}
                      value={schedule.hourlyMinute}
                      onChange={(event) => setSchedule((cur) => ({
                        ...cur,
                        hourlyMinute: Math.min(59, Math.max(0, Number(event.target.value) || 0)),
                      }))}
                      className="w-full min-w-0 bg-transparent text-center font-medium tabular-nums text-foreground focus:outline-none"
                    />
                    <span className="shrink-0 text-muted-foreground">分</span>
                  </div>
                )}

                {schedule.preset === 'interval' && (
                  <div className="flex h-[38px] items-center gap-1 rounded-xl border border-border/80 bg-card pl-2.5 pr-1.5 text-[13px] shadow-[var(--shadow-keiko-sm)] focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/15">
                    <span className="shrink-0 text-muted-foreground">每</span>
                    <input
                      id="schedule-interval-every"
                      aria-label="间隔数值"
                      type="number"
                      min={1}
                      max={schedule.intervalUnit === 'hour' ? 168 : 10080}
                      value={schedule.intervalEvery}
                      onChange={(event) => setSchedule((cur) => ({
                        ...cur,
                        intervalEvery: Number(event.target.value) || 1,
                      }))}
                      className="w-12 min-w-0 bg-transparent text-center font-medium tabular-nums text-foreground focus:outline-none"
                    />
                    <div className="relative shrink-0">
                      <select
                        aria-label="间隔单位"
                        value={schedule.intervalUnit}
                        onChange={(event) => setSchedule((cur) => ({
                          ...cur,
                          intervalUnit: event.target.value === 'hour' ? 'hour' : 'minute',
                        }))}
                        className="h-7 appearance-none rounded-lg bg-secondary/70 pl-2 pr-6 text-[12px] font-medium text-foreground focus:outline-none cursor-pointer"
                      >
                        <option value="minute">分钟</option>
                        <option value="hour">小时</option>
                      </select>
                      <ChevronDown
                        aria-hidden="true"
                        className="pointer-events-none absolute right-1.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                      />
                    </div>
                  </div>
                )}

                {schedule.preset === 'once' && (
                  <input
                    id="schedule-once"
                    aria-label="执行日期与时间"
                    type="datetime-local"
                    value={schedule.runAtLocal}
                    onChange={(event) => setSchedule((cur) => ({ ...cur, runAtLocal: event.target.value }))}
                    className={`${CONTROL_INPUT_CLASS_NAME} tabular-nums`}
                  />
                )}

                {schedule.preset === 'custom_cron' && (
                  <div className="space-y-1">
                    <Input
                      id="schedule-custom-cron"
                      aria-label="标准 5 段 Cron 表达式"
                      value={schedule.customCron}
                      onChange={(event) => setSchedule((cur) => ({ ...cur, customCron: event.target.value }))}
                      placeholder="例如：0 9 * * 1-5"
                      className="h-[38px] font-mono text-[13px] shadow-[var(--shadow-keiko-sm)]"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      标准 5 段分钟级 Cron（分 时 日 月 周）。
                    </p>
                  </div>
                )}
              </div>

              {/* 每周星期选择条 */}
              {schedule.preset === 'weekly' && (
                <div className="grid grid-cols-7 gap-1.5" role="group" aria-label="每周触发星期">
                  {WEEKDAY_OPTIONS.map((day) => {
                    const selected = schedule.weekdays.includes(day.value)
                    return (
                      <button
                        key={day.value}
                        type="button"
                        aria-pressed={selected}
                        aria-label={day.label}
                        onClick={() => setSchedule((cur) => {
                          const next = cur.weekdays.includes(day.value)
                            ? cur.weekdays.filter((item) => item !== day.value)
                            : [...cur.weekdays, day.value]
                          return { ...cur, weekdays: next }
                        })}
                        className={`h-8 rounded-lg border text-[12px] font-medium transition-colors cursor-pointer ${
                          selected
                            ? 'border-primary bg-primary text-primary-foreground shadow-[var(--shadow-keiko-sm)]'
                            : 'border-border/80 bg-card text-muted-foreground hover:border-border-strong hover:text-foreground'
                        }`}
                      >
                        {day.shortLabel}
                      </button>
                    )
                  })}
                </div>
              )}

              {/* 时区选择 */}
              <div className="relative">
                <select
                  id="schedule-timezone"
                  aria-label="时区（IANA）"
                  value={timeZone}
                  onChange={(event) => setTimeZone(event.target.value)}
                  className={SELECT_CLASS_NAME}
                >
                  {timeZoneOptions.map((tz) => (
                    <option key={tz} value={tz}>{tz}</option>
                  ))}
                </select>
                <ChevronDown
                  aria-hidden="true"
                  className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                />
              </div>

              {/* 服务端计算的触发时间预览 */}
              {previewError ? (
                <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive-muted px-3 py-2 text-[12px] text-destructive">
                  {previewError}
                </p>
              ) : preview ? (
                <div className="rounded-xl border border-border/60 bg-card/70 px-3 py-2.5 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>预计触发时间</span>
                    {previewLoading ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    ) : preview.nextRunTimes.length > 3 ? (
                      <button
                        type="button"
                        onClick={() => setPreviewExpanded((value) => !value)}
                        className="text-foreground/75 hover:text-foreground transition-colors cursor-pointer"
                      >
                        {previewExpanded ? '收起' : `查看全部 ${preview.nextRunTimes.length} 次`}
                      </button>
                    ) : null}
                  </div>
                  <ul className="space-y-1 text-[12px] tabular-nums text-muted-foreground">
                    {visiblePreviewTimes.map((iso, idx) => (
                      <li key={iso} className="flex items-center justify-between gap-2">
                        <span className="text-[11px] opacity-70">第 {idx + 1} 次</span>
                        <span className="text-foreground">{formatDateTimeInTimeZone(iso, preview.timeZone)}</span>
                      </li>
                    ))}
                  </ul>
                  {preview.highFrequency && (
                    <div className="mt-1.5 flex items-start gap-1.5 rounded-lg border border-warning/30 bg-warning-muted px-2.5 py-2 text-[11px] leading-relaxed text-warning">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>触发间隔小于 5 分钟，启用前需二次确认模型用量与磁盘增长。</span>
                    </div>
                  )}
                </div>
              ) : null}
            </div>

            {/* 3. 任务输出（单选样式参考设计图） */}
            <div className="space-y-2.5">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-semibold text-foreground">任务输出</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="了解任务输出模式"
                      className="inline-flex text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-xs space-y-1 leading-relaxed">
                    <p><strong>独立任务输出</strong>：每次执行创建独立会话，安全结束后可在原会话追问。</p>
                    <p><strong>合并任务输出</strong>：所有轮次共用一个专属会话，历史结论可作为下轮背景，不支持追问。</p>
                  </TooltipContent>
                </Tooltip>
              </div>

              <div className="space-y-2.5" role="radiogroup" aria-label="任务输出模式">
                {([
                  { value: 'isolated' as const, label: '独立任务输出' },
                  { value: 'reuse' as const, label: '合并任务输出' },
                ]).map((opt) => {
                  const checked = sessionMode === opt.value
                  return (
                    <label
                      key={opt.value}
                      className={`group flex items-center gap-2.5 select-none ${
                        scopeLocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                      }`}
                    >
                      <input
                        type="radio"
                        name="sessionMode"
                        value={opt.value}
                        checked={checked}
                        disabled={scopeLocked}
                        onChange={() => setSessionMode(opt.value)}
                        className="peer sr-only"
                      />
                      <span
                        aria-hidden="true"
                        className={`h-[18px] w-[18px] shrink-0 rounded-full transition-all peer-focus-visible:ring-2 peer-focus-visible:ring-ring/35 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background ${
                          checked
                            ? 'border-[5px] border-primary bg-card'
                            : 'border-[1.5px] border-border-strong bg-card group-hover:border-foreground/50'
                        }`}
                      />
                      <span className="text-[13.5px] text-foreground">{opt.label}</span>
                    </label>
                  )
                })}
              </div>

              <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                {sessionMode === 'reuse'
                  ? '所有轮次共用一个会话，历史可作为下轮背景；不支持追问。'
                  : '每轮在独立会话中运行，安全结束后可追问；追问不会带入下一轮。'}
              </p>
            </div>

            {/* 4. 执行授权说明（跟随所选智能体的实时权限模式） */}
            <div className="space-y-2 border-t border-border/60 pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-foreground">执行授权</span>
                {selectedAgent && (
                  <Badge variant={missingFullAccess ? 'destructive' : isFullAccessAgent ? 'warning' : 'secondary'}>
                    {isFullAccessAgent ? '免审批 · Full' : '自动访问 · Auto'}
                  </Badge>
                )}
              </div>
              <p className="text-[12px] leading-relaxed text-muted-foreground">
                {isFullAccessAgent
                  ? '沿用智能体的 Full 权限；必须逐次审批的操作仍不会执行。请审慎限定任务边界。'
                  : '沿用智能体的 Auto 权限；模型可尝试已授权的替代方式，不会等待审批或答复。'}
                定时与立即运行均为无人值守，每轮最多工作 30 分钟。
              </p>

              {missingFullAccess && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive-muted p-2.5 text-[12px] leading-relaxed text-destructive">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    该智能体处于免审批 Full 模式，但当前账号缺少 chat:full_access 权限，无法保存使用该智能体的自动化。
                  </span>
                </div>
              )}

              {missingContextWindow && (
                <div className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning-muted p-2.5 text-[12px] leading-relaxed text-warning">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    所选智能体模型未配置上下文窗口（contextWindow），长会话不会自动压缩上下文，高频规则建议切换模型。
                  </span>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* 高频确认弹窗 */}
      <Dialog
        open={Boolean(pendingSubmitAction)}
        onOpenChange={(open) => { if (!open) setPendingSubmitAction(null) }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认高频自动化计划</DialogTitle>
            <DialogDescription>
              该计划触发间隔小于 5 分钟（例如每分钟计划每天最多执行 1,440 次，30 天最多约 43,200 轮）。高频运行将显著增加模型费用、上下文体积及磁盘占用，请确认是否继续启用？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setPendingSubmitAction(null)}>
              取消
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (pendingSubmitAction) void executeSubmit(pendingSubmitAction, true)
              }}
            >
              确认并继续
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AutomationsShell>
  )
}
