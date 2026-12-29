import { useEffect, useRef, useState } from 'react'
import type { AgentExecutionMode, ResolvedAgentToolCapabilities } from '@keiko/protocol/domain'
import type { AgentSummary, ModelProviderView } from '@keiko/protocol/gateway'
import { Bot, Box, FileText, FolderOpen, Loader2, Pencil, Plus, RefreshCw, Save, Search, Trash2, Wrench } from 'lucide-react'
import { toast } from 'sonner'
import { usePermission } from '../../features/auth/usePermission.js'
import { listModelProviders, probeSandboxCapabilities, updateAgentAccessMode, updateAgentConfiguration, updateAgentModel } from '../../models/gateway/api.js'
import { resolveSandboxSelectionState, useGatewayCapabilities } from '../../models/gateway/capabilities-store.js'
import { getVersionConflictMessage, isVersionConflictError, notifyVersionConflict } from '../../models/gateway/version-conflict.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import { AgentConfigurationDialog } from './AgentConfigurationDialog.js'
import { AgentInstructionsDialog } from './AgentInstructionsDialog.js'
import { AgentDeletionJobs } from './AgentDeletionJobs.js'
import { AgentDeletionDialog } from './AgentDeletionDialog.js'
import {
  AgentToolCapabilitiesChecklist,
  ExecutionModeRadioGroup,
  areToolCapabilitiesEqual,
  toResolvedToolCapabilities,
} from './AgentExecutionModeControls.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { EmptyState } from '../../ui/empty-state.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'

/** 列表和增删改结果由设置页统一同步，避免迟到的查询覆盖写入结果。 */
export interface AgentSettingsViewProps {
  agents: readonly AgentSummary[]
  defaultAgentId: string
  loading: boolean
  error: string
  onRefresh: () => void
  onAgentUpdated: (agent: AgentSummary) => void
  onAgentDeleted: (agentId: string) => void
}

type AgentDraft = Partial<Pick<AgentSummary, 'modelId' | 'accessMode' | 'executionMode'>> & {
  toolCapabilities?: ResolvedAgentToolCapabilities
}

/** 在线管理智能体资料、名单、模型及访问模式，刷新和切换选择均保留未保存草稿。 */
export function AgentSettingsView({
  agents, defaultAgentId, loading, error, onRefresh, onAgentUpdated, onAgentDeleted,
}: AgentSettingsViewProps) {
  const [query, setQuery] = useState('')
  const [selectedAgentId, setSelectedAgentId] = useState('')
  const [drafts, setDrafts] = useState<Record<string, AgentDraft>>({})
  const [providers, setProviders] = useState<ModelProviderView[]>([])
  const [modelsLoading, setModelsLoading] = useState(true)
  const [modelsError, setModelsError] = useState('')
  const [modelsReload, setModelsReload] = useState(0)
  const [pending, setPending] = useState<'model' | 'access' | 'executionMode' | 'toolCapabilities' | null>(null)
  const [reprobingSandbox, setReprobingSandbox] = useState(false)
  const canManageSystem = usePermission('system:manage')
  const gatewayCapabilities = useGatewayCapabilities()
  const sandboxState = resolveSandboxSelectionState(gatewayCapabilities)
  const canReprobeSandbox = Boolean(
    canManageSystem &&
    gatewayCapabilities.sandboxDeclared &&
    gatewayCapabilities.sandbox?.platform === 'linux' &&
    gatewayCapabilities.sandbox?.status === 'probe_failed',
  )
  const [editor, setEditor] = useState<{ mode: 'create' } | { mode: 'edit'; agentId: string } | null>(null)
  const [instructionsTarget, setInstructionsTarget] = useState<AgentSummary | null>(null)
  const [deletionRevision, setDeletionRevision] = useState(0)
  const [deleteTarget, setDeleteTarget] = useState<AgentSummary | null>(null)
  const [saveError, setSaveError] = useState<{ agentId: string; message: string; conflict?: boolean } | null>(null)
  const mounted = useRef(false)
  const saving = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    let disposed = false
    setModelsLoading(true)
    setModelsError('')
    listModelProviders()
      .then((result) => { if (!disposed) setProviders(result) })
      .catch((failure: Error) => { if (!disposed) setModelsError(failure.message) })
      .finally(() => { if (!disposed) setModelsLoading(false) })
    return () => { disposed = true }
  }, [modelsReload])

  useEffect(() => {
    const ids = new Set(agents.map((item) => item.id))
    setDrafts((current) => Object.keys(current).some((id) => !ids.has(id))
      ? Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))) : current)
    setSelectedAgentId((current) => current && !ids.has(current) ? '' : current)
  }, [agents])

  const normalizedQuery = query.trim().toLowerCase()
  const filteredAgents = agents.filter((agent) =>
    [agent.id, agent.name, agent.modelId, agent.workspace]
      .some((value) => value?.toLowerCase().includes(normalizedQuery)),
  )
  const agent = filteredAgents.find((item) => item.id === selectedAgentId)
    ?? filteredAgents.find((item) => item.id === defaultAgentId)
    ?? filteredAgents[0]
  const modelId = agent ? drafts[agent.id]?.modelId ?? agent.modelId : ''
  const accessMode = agent ? drafts[agent.id]?.accessMode ?? agent.accessMode : 'auto'
  const persistedExecutionMode: AgentExecutionMode = agent?.executionMode ?? 'host'
  const executionMode: AgentExecutionMode = agent ? drafts[agent.id]?.executionMode ?? persistedExecutionMode : 'host'
  const persistedTools = toResolvedToolCapabilities(persistedExecutionMode, agent?.toolCapabilities)
  const toolCapabilities = agent ? drafts[agent.id]?.toolCapabilities ?? persistedTools : persistedTools
  const enabledProviders = providers.filter((provider) => provider.enabled && provider.models.some((model) => model.enabled))
  const modelAvailable = enabledProviders.some((provider) =>
    provider.models.some((model) => model.enabled && `${provider.id}/${model.id}` === modelId),
  )
  const modelDirty = !!agent && modelId !== agent.modelId
  const accessDirty = !!agent && accessMode !== agent.accessMode
  const executionModeDirty = !!agent && executionMode !== persistedExecutionMode
  const executionModeBlocked = executionMode === 'sandbox' && !sandboxState.selectable
  const toolsDirty = !!agent && !areToolCapabilitiesEqual(toolCapabilities, persistedTools)

  const handleReprobeSandbox = async () => {
    if (reprobingSandbox) return
    setReprobingSandbox(true)
    try {
      const next = await probeSandboxCapabilities()
      onRefresh()
      if (next.available) {
        toast.success('本地沙盒隔离自检已通过，现可切换或使用沙盒模式')
      } else {
        toast.warning(next.message || '本地沙盒隔离自检仍未通过，请按提示排查环境')
      }
    } catch (failure) {
      toast.error(`重新自检失败：${failure instanceof Error ? failure.message : String(failure)}`)
    } finally {
      if (mounted.current) setReprobingSandbox(false)
    }
  }

  /** 成功后才回填共享摘要；保存失败保留草稿，不自动重试可能已提交的修改。 */
  const save = async (field: 'model' | 'access' | 'executionMode' | 'toolCapabilities') => {
    if (!agent || saving.current) return
    if (field === 'model' && (!modelDirty || !modelAvailable || modelsLoading || !!modelsError)) return
    if (field === 'access' && !accessDirty) return
    if (field === 'executionMode' && (!executionModeDirty || executionModeBlocked)) return
    if (field === 'toolCapabilities' && !toolsDirty) return
    const targetId = agent.id
    saving.current = true
    setPending(field)
    setSaveError(null)
    try {
      const updated = field === 'model'
        ? await updateAgentModel(targetId, modelId, agent.revision)
        : field === 'access'
          ? await updateAgentAccessMode(targetId, accessMode, agent.revision)
          : field === 'executionMode'
            ? await updateAgentConfiguration(targetId, { executionMode }, agent.revision)
            : await updateAgentConfiguration(targetId, { toolCapabilities }, agent.revision)
      onAgentUpdated(updated)
      if (!mounted.current) return
      setDrafts((current) => {
        const draft = { ...current[targetId] }
        delete draft[
          field === 'model' ? 'modelId'
            : field === 'access' ? 'accessMode'
              : field === 'executionMode' ? 'executionMode'
                : 'toolCapabilities'
        ]
        return { ...current, [targetId]: draft }
      })
      toast.success(
        field === 'model' ? '默认模型已保存，后续新任务生效'
          : field === 'access' ? '访问模式已保存，该智能体后续新任务生效'
            : field === 'executionMode' ? '执行模式已保存，后续新会话将按新模式创建'
              : '可用工具配置已保存，后续新任务生效',
      )
    } catch (failure) {
      if (!mounted.current) return
      const detail = failure as Error & { code?: string }
      if (isVersionConflictError(detail)) {
        const message = getVersionConflictMessage('智能体配置')
        setSaveError({ agentId: targetId, message, conflict: true })
        notifyVersionConflict({
          resourceLabel: '智能体配置',
          onRefresh: () => {
            setSaveError(null)
            setDrafts((current) => {
              const next = { ...current }
              delete next[targetId]
              return next
            })
            onRefresh()
          },
        })
      } else {
        const message = detail.code === 'MODEL_BINDING_MANAGED_EXTERNALLY'
          ? '该智能体的模型由宿主管理，请在宿主配置中修改。'
          : detail.code === 'AGENT_ACCESS_MODE_MANAGED_EXTERNALLY'
            ? '该智能体的访问模式由宿主管理，请在宿主配置中修改。'
            : detail.code === 'AGENT_CONFIGURATION_MANAGED_EXTERNALLY'
              ? '该智能体的配置由宿主管理，请在宿主配置中修改。'
              : detail.message
        setSaveError({ agentId: targetId, message })
        toast.error(`保存失败：${message}`)
      }
    } finally {
      saving.current = false
      if (mounted.current) setPending(null)
    }
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
      <aside className="flex w-[280px] shrink-0 flex-col border-r border-border bg-card/60">
        <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border px-4">
          <h2 className="text-sm font-semibold">智能体 <span className="ml-1 text-xs font-normal text-muted-foreground">{agents.length}</span></h2>
          <div className="flex items-center gap-1">
            <IconButton aria-label="刷新智能体" tooltip="刷新智能体" size="icon-sm" disabled={loading || !!pending} onClick={onRefresh}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </IconButton>
            <IconButton aria-label="新增智能体" tooltip="新增智能体" size="icon-sm" disabled={loading || !!pending || !!error} onClick={() => setEditor({ mode: 'create' })}>
              <Plus className="h-4 w-4" />
            </IconButton>
          </div>
        </div>
        <div className="p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <Input type="search" aria-label="搜索智能体" placeholder="搜索名称、ID、模型或目录" value={query}
              disabled={!!pending} onChange={(event) => setQuery(event.target.value)} className="h-8 pl-8 text-xs" />
          </div>
        </div>
        <nav aria-label="智能体列表" className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2 pb-3">
          {loading && !agents.length ? (
            <div role="status" className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />正在加载智能体…
            </div>
          ) : filteredAgents.map((item) => (
            <button key={item.id} type="button" disabled={!!pending}
              aria-current={item.id === agent?.id ? 'page' : undefined}
              onClick={() => setSelectedAgentId(item.id)}
              className={`w-full rounded-lg px-3 py-3 text-left transition-colors disabled:opacity-60 ${item.id === agent?.id ? 'bg-primary/10 text-primary' : 'hover:bg-secondary'}`}>
              <span className="flex items-center gap-2">
                <Bot className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{item.name ?? item.id}</span>
                {item.executionMode === 'sandbox' && (
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                    item.executionModeAvailable === false || !sandboxState.selectable
                      ? 'bg-warning-muted text-warning'
                      : 'bg-primary/10 text-primary'
                  }`}>
                    {item.executionModeAvailable === false || !sandboxState.selectable ? '沙盒（不可用）' : '沙盒'}
                  </span>
                )}
                {item.id === defaultAgentId && <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">默认</span>}
              </span>
              <span className="mt-1 block truncate pl-6 font-mono text-[11px] text-muted-foreground">{item.id}</span>
              <span className="mt-1 block truncate pl-6 text-[11px] text-muted-foreground" title={item.modelId}>{item.modelId}</span>
            </button>
          ))}
          {!loading && !filteredAgents.length && <p className="px-3 py-8 text-center text-xs text-muted-foreground">{agents.length ? '没有匹配的智能体' : '暂无可管理的智能体'}</p>}
        </nav>
        <p className="border-t border-border p-4 text-xs leading-5 text-muted-foreground">新增与修改保存后无需重启。删除会永久清理专属数据、系统默认工作目录及其内容；正在使用的智能体和默认智能体不能删除，外部目录、项目文件夹及工作树保留。</p>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <AgentDeletionJobs revision={deletionRevision} onChanged={onRefresh} />
        {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/5 px-6 py-3 text-xs text-destructive">
          <span>加载智能体失败：{error}</span>
          <Button type="button" variant="outline" size="sm" disabled={loading || !!pending} onClick={onRefresh}>重新加载</Button>
        </div>}
        {agent ? <>
          <div className="flex min-h-[72px] shrink-0 items-center gap-3 border-b border-border px-6 py-4">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Bot className="h-5 w-5" /></div>
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-base font-semibold">{agent.name ?? agent.id}</h2>
              <p className="mt-1 font-mono text-xs text-muted-foreground">{agent.id}</p>
            </div>
            {persistedExecutionMode === 'sandbox' && (
              <Badge variant={agent.executionModeAvailable === false || !sandboxState.selectable ? 'warning' : 'secondary'}>
                {agent.executionModeAvailable === false || !sandboxState.selectable ? '沙盒（不可用）' : '沙盒执行'}
              </Badge>
            )}
            {agent.id === defaultAgentId && <Badge variant="secondary">默认智能体</Badge>}
            <Button type="button" variant="outline" size="sm" disabled={!!pending} onClick={() => setEditor({ mode: 'edit', agentId: agent.id })} className="shrink-0 gap-1.5">
              <Pencil className="h-3.5 w-3.5" />编辑资料
            </Button>
            <IconButton aria-label="删除智能体" tooltip={agent.id === defaultAgentId ? '默认智能体不能删除' : '删除智能体'} size="icon-sm"
              disabled={!!pending || agent.id === defaultAgentId} onClick={() => setDeleteTarget(agent)}>
              <Trash2 className="h-4 w-4 text-destructive" />
            </IconButton>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
            <div className="max-w-3xl space-y-6">
              {saveError?.agentId === agent.id && (saveError.conflict
                ? <VersionConflictBanner message={saveError.message} disabled={loading || !!pending} onRefresh={() => {
                  setSaveError(null)
                  setDrafts((current) => { const next = { ...current }; delete next[agent.id]; return next })
                  onRefresh()
                }} />
                : <p role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 px-4 py-3 text-xs leading-5 text-destructive">保存失败：{saveError.message}</p>)}
              <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-labelledby="agent-execution-mode-title">
                <h3 id="agent-execution-mode-title" className="flex items-center gap-2 text-sm font-semibold">
                  <Box className="h-4 w-4 text-muted-foreground" />执行模式
                </h3>
                <ExecutionModeRadioGroup
                  name={`agent-execution-mode-${agent.id}`}
                  value={executionMode}
                  persistedMode={persistedExecutionMode}
                  sandboxState={sandboxState}
                  disabled={!!pending}
                  onChange={(nextMode) =>
                    setDrafts((current) => ({ ...current, [agent.id]: { ...current[agent.id], executionMode: nextMode } }))
                  }
                  onReprobe={canReprobeSandbox ? () => { void handleReprobeSandbox() } : undefined}
                  reprobing={reprobingSandbox}
                />
                <p className="text-xs leading-5 text-muted-foreground">
                  切换执行模式仅决定后续新会话的运行环境。存在运行中任务、已绑定渠道或关联自动化时禁止切换；历史会话保留原环境，不会自动降级为本机。
                </p>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-muted-foreground">
                    {executionModeDirty
                      ? '有未保存的执行模式修改'
                      : `当前模式：${persistedExecutionMode === 'sandbox' ? (sandboxState.selectable ? '沙盒' : '沙盒（不可用）') : '本机'}`}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!executionModeDirty || executionModeBlocked || !!pending}
                    onClick={() => { void save('executionMode') }}
                    className="shrink-0 gap-1.5"
                  >
                    {pending === 'executionMode' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    保存执行模式
                  </Button>
                </div>
              </section>

              {persistedExecutionMode !== 'sandbox' && (
                <section className="space-y-3 rounded-lg border border-border bg-card p-5" aria-labelledby="agent-directory-title">
                  <h3 id="agent-directory-title" className="flex items-center gap-2 text-sm font-semibold"><FolderOpen className="h-4 w-4 text-muted-foreground" />默认工作目录</h3>
                  <p className="break-all rounded-md bg-secondary/60 px-3 py-2 font-mono text-xs leading-5">{agent.workspace ?? '未配置默认工作目录'}</p>
                  <p className="text-xs leading-5 text-muted-foreground">新任务默认使用此目录，项目或任务中选择的目录可覆盖它。</p>
                </section>
              )}

              <section className="space-y-3 rounded-lg border border-border bg-card p-5" aria-labelledby="agent-instructions-title">
                <div className="flex items-center justify-between gap-3">
                  <h3 id="agent-instructions-title" className="flex items-center gap-2 text-sm font-semibold"><FileText className="h-4 w-4 text-muted-foreground" />默认工作约定</h3>
                  <Button type="button" variant="outline" size="sm" disabled={!!pending} onClick={() => setInstructionsTarget(agent)} className="shrink-0 gap-1.5">
                    <Pencil className="h-3.5 w-3.5" />编辑 AGENTS.md
                  </Button>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">设置此智能体处理任务时应遵守的默认规则，所有会话共享。保存后在后续新建或恢复的任务中生效。</p>
              </section>

              <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-labelledby="agent-model-title">
                <div className="flex items-center justify-between gap-2">
                  <h3 id="agent-model-title" className="text-sm font-semibold">默认模型</h3>
                  <IconButton aria-label="刷新可用模型" tooltip="刷新可用模型" size="icon-sm" disabled={modelsLoading || !!pending} onClick={() => setModelsReload((value) => value + 1)}>
                    <RefreshCw className={`h-3.5 w-3.5 ${modelsLoading ? 'animate-spin' : ''}`} />
                  </IconButton>
                </div>
                <label htmlFor="agent-default-model" className="block text-xs text-muted-foreground">分配模型</label>
                <select id="agent-default-model" value={modelId} disabled={modelsLoading || !!modelsError || !!pending}
                  onChange={(event) => setDrafts((current) => ({ ...current, [agent.id]: { ...current[agent.id], modelId: event.target.value } }))}
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm disabled:opacity-60">
                  {!modelId && <option value="">未分配模型</option>}
                  {!!modelId && !modelAvailable && <option value={modelId}>{modelId}{modelsLoading ? '（正在加载）' : modelsError ? '（尚未确认可用性）' : '（不在启用的模型列表中）'}</option>}
                  {enabledProviders.map((provider) => <optgroup key={provider.id} label={provider.name}>
                    {provider.models.filter((model) => model.enabled).map((model) => <option key={model.id} value={`${provider.id}/${model.id}`}>{model.name} · {provider.id}/{model.id}</option>)}
                  </optgroup>)}
                </select>
                {modelsLoading && <p role="status" className="text-xs text-muted-foreground">正在加载可用模型…</p>}
                {modelsError && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive">
                  <span>加载模型失败：{modelsError}</span>
                  <Button type="button" variant="outline" size="sm" disabled={modelsLoading || !!pending} onClick={() => setModelsReload((value) => value + 1)}>重试</Button>
                </div>}
                {!modelsLoading && !modelsError && !enabledProviders.length && <p className="text-xs text-muted-foreground">请先在“提供商管理”中配置并启用模型。</p>}
                <p className="text-xs leading-5 text-muted-foreground">保存后，使用默认模型的后续新任务会采用此设置；会话中单独选择的模型仍优先。</p>
                <p className="text-xs leading-5 text-muted-foreground">记忆整理依赖智能体的默认模型，请确保已配置并保存可用模型。会话中单独选择的模型不会用于后台自动整理。</p>
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 truncate text-xs text-muted-foreground" title={agent.modelId}>{modelDirty ? '有未保存的模型修改' : `当前模型：${agent.modelId || '未分配'}`}</span>
                  <Button type="button" variant="outline" size="sm" disabled={!modelDirty || !modelAvailable || modelsLoading || !!modelsError || !!pending}
                    onClick={() => { void save('model') }} className="shrink-0 gap-1.5">
                    {pending === 'model' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}保存模型
                  </Button>
                </div>
              </section>

              <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-labelledby="agent-access-title">
                <h3 id="agent-access-title" className="text-sm font-semibold">访问模式</h3>
                <fieldset disabled={!!pending} className="space-y-2">
                  <legend className="sr-only">选择智能体的访问模式</legend>
                  {([
                    ['auto', '自动访问', '按访问范围和工具策略执行，需要授权时请求审批。'],
                    ['full', '完全访问', '扩大本地访问权限，通常跳过审批；显式禁止的工具仍不可用。'],
                  ] as const).map(([value, label, description]) => <label key={value}
                    className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${accessMode === value ? 'border-primary/40 bg-primary/5' : 'border-border'}`}>
                    <input type="radio" name="agent-access-mode" value={value} checked={accessMode === value}
                      onChange={() => setDrafts((current) => ({ ...current, [agent.id]: { ...current[agent.id], accessMode: value } }))}
                      className="mt-0.5 accent-primary" />
                    <span><span className="block text-[13px] font-medium">{label}</span><span className="mt-1 block text-xs leading-5 text-muted-foreground">{description}</span></span>
                  </label>)}
                </fieldset>
                <p className="text-xs leading-5 text-muted-foreground">此设置由该智能体的全部会话共享，保存后用于后续新任务；中断任务恢复时也会按最新模式重新判定权限。</p>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-muted-foreground">{accessDirty ? '有未保存的访问模式修改' : `当前模式：${agent.accessMode === 'full' ? '完全访问' : '自动访问'}`}</span>
                  <Button type="button" variant="outline" size="sm" disabled={!accessDirty || !!pending} onClick={() => { void save('access') }} className="shrink-0 gap-1.5">
                    {pending === 'access' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}保存访问模式
                  </Button>
                </div>
              </section>

              <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-labelledby="agent-tools-title">
                <h3 id="agent-tools-title" className="flex items-center gap-2 text-sm font-semibold">
                  <Wrench className="h-4 w-4 text-muted-foreground" />可用工具
                </h3>
                <AgentToolCapabilitiesChecklist
                  executionMode={persistedExecutionMode}
                  value={toolCapabilities}
                  disabled={!!pending}
                  onChange={(next) =>
                    setDrafts((current) => ({ ...current, [agent.id]: { ...current[agent.id], toolCapabilities: next } }))
                  }
                />
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-muted-foreground">
                    {toolsDirty ? '有未保存的工具能力修改' : '当前已同步至服务端配置'}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!toolsDirty || !!pending}
                    onClick={() => { void save('toolCapabilities') }}
                    className="shrink-0 gap-1.5"
                  >
                    {pending === 'toolCapabilities' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    保存工具配置
                  </Button>
                </div>
              </section>
            </div>
          </div>
        </> : <EmptyState icon={Bot} title={loading ? '正在加载智能体' : error ? '暂时无法加载智能体' : agents.length ? '没有匹配的智能体' : '暂无可管理的智能体'}
          description={normalizedQuery ? '请调整搜索关键词。' : '新增智能体，或选择已有智能体管理资料、默认模型和访问模式。'}
          action={!normalizedQuery && <Button type="button" disabled={loading || !!pending || !!error} onClick={() => setEditor({ mode: 'create' })}><Plus className="mr-1.5 h-4 w-4" />新增智能体</Button>} className="flex-1" />}
      </section>
      {editor && <AgentConfigurationDialog editor={editor} agents={agents} providers={providers} modelsLoading={modelsLoading} modelsError={modelsError}
        onReloadModels={() => setModelsReload((value) => value + 1)} onClose={() => setEditor(null)}
        onSandboxProbed={onRefresh}
        onSaved={(updated) => {
          onAgentUpdated(updated)
          if (!mounted.current) return
          setSelectedAgentId(updated.id)
          setQuery('')
          setEditor(null)
        }} />}
      {instructionsTarget && <AgentInstructionsDialog key={instructionsTarget.id} agent={instructionsTarget} onClose={() => setInstructionsTarget(null)} />}
      {deleteTarget && <AgentDeletionDialog agent={deleteTarget} onClose={() => setDeleteTarget(null)} onChanged={() => { onRefresh(); setDeletionRevision((value) => value + 1) }}
        onDeleted={(id) => {
          onAgentDeleted(id)
          setDrafts((current) => { const next = { ...current }; delete next[id]; return next })
          setSelectedAgentId((current) => current === id ? '' : current)
        }} />}
    </div>
  )
}
