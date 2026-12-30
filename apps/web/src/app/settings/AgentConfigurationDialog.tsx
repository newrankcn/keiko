import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { isValidAgentId, type AgentExecutionMode, type ResolvedAgentToolCapabilities } from '@keiko/protocol'
import type { AgentConfigurationView, AgentSummary, ModelProviderView, UpdateAgentConfigurationInput } from '@keiko/protocol/gateway'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { usePermission } from '../../features/auth/usePermission.js'
import { createAgent, getAgentConfiguration, probeSandboxCapabilities, updateAgentConfiguration } from '../../models/gateway/api.js'
import { resolveSandboxSelectionState, useGatewayCapabilities } from '../../models/gateway/capabilities-store.js'
import { getVersionConflictMessage, isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { Input } from '../../ui/input.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import {
  AgentToolCapabilitiesChecklist,
  ExecutionModeRadioGroup,
  areToolCapabilitiesEqual,
  summarizeToolCapabilities,
  toResolvedToolCapabilities,
} from './AgentExecutionModeControls.js'

type AgentEditor = { mode: 'create' } | { mode: 'edit'; agentId: string }

interface AgentConfigurationDialogProps {
  editor: AgentEditor
  agents: readonly AgentSummary[]
  providers: readonly ModelProviderView[]
  modelsLoading: boolean
  modelsError: string
  onReloadModels: () => void
  onClose: () => void
  onSaved: (agent: AgentConfigurationView) => void
  onSandboxProbed?: () => void
}

/** 编辑仅提交变动字段，避免覆盖未修改的智能体资料。 */
export function AgentConfigurationDialog({ editor, agents, providers, modelsLoading, modelsError, onReloadModels, onClose, onSaved, onSandboxProbed }: AgentConfigurationDialogProps) {
  const agentId = editor.mode === 'edit' ? editor.agentId : null
  const [initial, setInitial] = useState<AgentConfigurationView | null>(null)
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [modelId, setModelId] = useState('')
  const [accessMode, setAccessMode] = useState<'auto' | 'full'>('auto')
  const [executionMode, setExecutionMode] = useState<AgentExecutionMode>('host')
  const [toolCapabilities, setToolCapabilities] = useState<ResolvedAgentToolCapabilities>(() =>
    toResolvedToolCapabilities('host'),
  )
  const [toolsCustomized, setToolsCustomized] = useState(false)
  const [toolsExpanded, setToolsExpanded] = useState(false)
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
  const [loading, setLoading] = useState(agentId !== null)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [retry, setRetry] = useState(0)
  const [pending, setPending] = useState(false)
  const mounted = useRef(false)
  const saving = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (agentId === null) return
    let disposed = false
    setLoading(true)
    setLoadError('')
    getAgentConfiguration(agentId).then((agent) => {
      if (disposed) return
      setInitial(agent)
      setName(agent.name ?? '')
      setWorkspace(agent.workspace ?? '')
    }).catch((failure: Error) => {
      if (!disposed) setLoadError(failure.message)
    }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [agentId, retry])

  const enabledProviders = providers.filter((provider) => provider.enabled && provider.models.some((model) => model.enabled))
  const modelAvailable = !modelId || enabledProviders.some((provider) =>
    provider.models.some((model) => model.enabled && `${provider.id}/${model.id}` === modelId),
  )
  const isEditingSandbox = agentId !== null && initial?.executionMode === 'sandbox'
  const createSandboxInvalid = agentId === null && executionMode === 'sandbox' && !sandboxState.selectable
  const dirty = !initial || name.trim() !== (initial.name ?? '') || (!isEditingSandbox && workspace.trim() !== (initial.workspace ?? ''))

  const handleCreateModeChange = (nextMode: AgentExecutionMode) => {
    setExecutionMode(nextMode)
    if (!toolsCustomized) {
      setToolCapabilities(toResolvedToolCapabilities(nextMode))
    }
  }

  const handleReprobeSandbox = async () => {
    if (reprobingSandbox) return
    setReprobingSandbox(true)
    try {
      const next = await probeSandboxCapabilities()
      onSandboxProbed?.()
      if (next.available) {
        toast.success('本地沙盒隔离自检已通过，现可选择沙盒模式')
      } else {
        toast.warning(next.message || '本地沙盒隔离自检仍未通过，请按提示排查环境')
      }
    } catch (failure) {
      toast.error(`重新自检失败：${failure instanceof Error ? failure.message : String(failure)}`)
    } finally {
      if (mounted.current) setReprobingSandbox(false)
    }
  }

  /** 写入失败保留输入；不自动重放结果未知的请求，也不覆盖未编辑的配置。 */
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving.current || loading || loadError || !dirty || createSandboxInvalid) return
    setSaveError('')
    const input: UpdateAgentConfigurationInput = {}
    if (agentId !== null) {
      if (!initial) return
      if (name.trim() !== (initial.name ?? '')) {
        if (!name.trim()) { setSaveError('显示名称不能为空。'); return }
        input.name = name.trim()
      }
      if (!isEditingSandbox && workspace.trim() !== (initial.workspace ?? '')) {
        if (!workspace.trim()) { setSaveError('默认工作目录不能为空，请填写绝对路径或 ~/路径。'); return }
        input.workspace = workspace.trim()
      }
    } else {
      const normalizedId = id.trim().toLowerCase()
      if (!isValidAgentId(normalizedId)) {
        setSaveError('ID 须以英文字母或数字开头，仅可包含英文字母、数字、下划线和连字符。')
        return
      }
      if (agents.some((agent) => agent.id.toLowerCase() === normalizedId)) {
        setSaveError('该智能体 ID 已存在，请使用其他 ID。')
        return
      }
      if (executionMode === 'sandbox' && !sandboxState.selectable) {
        setSaveError(sandboxState.reason)
        return
      }
      if (!modelAvailable || (modelId && (modelsLoading || modelsError))) return
      if (name.trim()) input.name = name.trim()
      if (executionMode === 'host' && workspace.trim()) input.workspace = workspace.trim()
      if (modelId) input.modelId = modelId
      input.accessMode = accessMode
      input.executionMode = executionMode
      if (toolsCustomized || !areToolCapabilitiesEqual(toolCapabilities, toResolvedToolCapabilities(executionMode))) {
        input.toolCapabilities = { ...toolCapabilities }
      }
    }
    saving.current = true
    setPending(true)
    try {
      const updated = agentId !== null
        ? await updateAgentConfiguration(agentId, input, initial?.revision)
        : await createAgent({ id: id.trim().toLowerCase(), ...input })
      onSaved(updated)
      toast.success(agentId !== null ? '智能体资料已保存，后续任务生效' : '智能体已创建，可立即新建会话')
    } catch (failure) {
      if (!mounted.current) return
      const detail = failure as Error & { code?: string }
      const message = isVersionConflictError(detail)
        ? getVersionConflictMessage('智能体资料')
        : detail.code === 'AGENT_CONFIGURATION_MANAGED_EXTERNALLY'
          ? '智能体配置由宿主管理，请在宿主配置中修改。'
          : detail.code === 'AGENT_ID_CONFLICT'
            ? '该智能体 ID 已存在，请刷新列表后核对。'
            : detail.code === 'MODEL_NOT_FOUND'
              ? '模型不存在或未启用，请重新选择可用模型。'
              : detail.message
      setSaveError(isVersionConflictError(detail) ? '__CONFLICT__' : message)
      toast.error(isVersionConflictError(detail) ? message : `保存失败：${message}`)
    } finally {
      saving.current = false
      if (mounted.current) setPending(false)
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !saving.current) onClose() }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{agentId !== null ? '编辑智能体资料' : '新增智能体'}</DialogTitle>
        <DialogDescription>{agentId !== null
          ? '修改显示名称与默认目录。模型与访问模式可在详情页分别保存。'
          : '设置唯一 ID，其余配置可先留空或使用默认值。创建后即可选择该智能体开始会话。'}</DialogDescription>
      </DialogHeader>
      {loading ? <div role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在加载智能体配置…</div>
        : loadError ? <div role="alert" className="space-y-3 text-sm text-destructive">
          <p>加载配置失败：{loadError}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setRetry((value) => value + 1)}>重新加载</Button>
        </div> : <form onSubmit={(event) => { void save(event) }} className="space-y-4">
          <fieldset disabled={pending} className="space-y-4">
            <label className="block space-y-2 text-xs">智能体 ID
              <Input value={agentId ?? id} disabled={agentId !== null} required autoFocus={agentId === null}
                placeholder="例如 code-helper" onChange={(event) => setId(event.target.value)} />
              <span className="block text-muted-foreground">ID 不区分大小写，保存为小写，创建后不可修改。</span>
            </label>
            <label className="block space-y-2 text-xs">显示名称
              <Input value={name} required={!!initial?.name} autoFocus={agentId !== null} placeholder={agentId ?? '留空使用 ID'} onChange={(event) => setName(event.target.value)} />
            </label>
            {agentId === null && (
              <div className="space-y-2 text-xs">
                <span className="block font-medium text-foreground">执行模式</span>
                <ExecutionModeRadioGroup
                  name="create-agent-execution-mode"
                  value={executionMode}
                  sandboxState={sandboxState}
                  disabled={pending}
                  onChange={handleCreateModeChange}
                  onReprobe={canReprobeSandbox ? () => { void handleReprobeSandbox() } : undefined}
                  reprobing={reprobingSandbox}
                />
              </div>
            )}
            {((agentId === null && executionMode === 'host') || (agentId !== null && !isEditingSandbox)) && (
              <label className="block space-y-2 text-xs">默认工作目录
                <Input value={workspace} required={!!initial?.workspace} placeholder="留空自动创建专属目录，或填写绝对路径 / ~/路径" onChange={(event) => setWorkspace(event.target.value)} />
                <span className="block leading-5 text-muted-foreground">填写 Gateway 所在机器的目录。自定义目录须已存在；项目或任务选择的目录可覆盖此默认值。</span>
              </label>
            )}
            {agentId === null && <>
              <label className="block space-y-2 text-xs">默认模型
                <select value={modelId} onChange={(event) => setModelId(event.target.value)}
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm">
                  <option value="">未分配模型</option>
                  {!modelAvailable && <option value={modelId}>{modelId}（不可用）</option>}
                  {enabledProviders.map((provider) => <optgroup key={provider.id} label={provider.name}>
                    {provider.models.filter((model) => model.enabled).map((model) => <option key={model.id} value={`${provider.id}/${model.id}`}>{model.name} · {provider.id}/{model.id}</option>)}
                  </optgroup>)}
                </select>
                <span className="block leading-5 text-muted-foreground">可先不分配模型，创建后再配置或在会话中单独选择。记忆整理依赖智能体的默认模型，会话中单独选择的模型不会用于后台自动整理。</span>
              </label>
              {modelsLoading && <p role="status" className="text-xs text-muted-foreground">正在加载可用模型…</p>}
              {modelsError && <div role="alert" className="flex items-center justify-between gap-2 text-xs text-destructive"><span>加载模型失败：{modelsError}</span><Button type="button" variant="outline" size="sm" onClick={onReloadModels}>重试</Button></div>}
              {!modelsLoading && !modelsError && !enabledProviders.length && <p className="text-xs text-muted-foreground">暂无已启用模型，可先不分配模型创建智能体，之后再到“提供商管理”配置模型。</p>}
              <label className="block space-y-2 text-xs">访问模式
                <select value={accessMode} onChange={(event) => setAccessMode(event.target.value as 'auto' | 'full')}
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm">
                  <option value="auto">自动访问</option><option value="full">完全访问</option>
                </select>
                <span className="block text-muted-foreground">
                  {executionMode === 'sandbox'
                    ? '在沙盒模式下仅控制 MCP 工具的自动执行与审批策略，完全访问不会解锁任何宿主工具。'
                    : '自动访问按策略请求审批；完全访问扩大本地权限，通常跳过审批。'}
                </span>
              </label>
              <div className="space-y-2 rounded-lg border border-border/80 bg-secondary/25 p-3 text-xs">
                <button
                  type="button"
                  aria-expanded={toolsExpanded}
                  onClick={() => setToolsExpanded((value) => !value)}
                  className="flex w-full items-center justify-between gap-2 text-left"
                >
                  <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                    {toolsExpanded
                      ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                    <span>高级：自定义可用工具</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {toolsExpanded ? '收起' : '默认已按模式配置'}
                  </span>
                </button>
                {!toolsExpanded && (
                  <p className="pl-5 text-[11px] leading-5 text-muted-foreground">
                    {summarizeToolCapabilities(toolCapabilities)}
                  </p>
                )}
                {toolsExpanded && (
                  <div className="pt-2">
                    <AgentToolCapabilitiesChecklist
                      executionMode={executionMode}
                      value={toolCapabilities}
                      disabled={pending}
                      onChange={(next) => {
                        setToolsCustomized(true)
                        setToolCapabilities(next)
                      }}
                    />
                  </div>
                )}
              </div>
            </>}
          </fieldset>
          {saveError === '__CONFLICT__'
            ? <VersionConflictBanner message={getVersionConflictMessage('智能体资料')} disabled={pending} onRefresh={() => setRetry((value) => value + 1)} />
            : saveError && <p role="alert" className="text-xs leading-5 text-destructive">保存失败：{saveError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>取消</Button>
            <Button type="submit" disabled={pending || !dirty || createSandboxInvalid || (agentId === null && (!id.trim() || !modelAvailable || (!!modelId && (modelsLoading || !!modelsError))))}>
              {pending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}{agentId !== null ? '保存修改' : '创建智能体'}
            </Button>
          </DialogFooter>
        </form>}
    </DialogContent>
  </Dialog>
}
