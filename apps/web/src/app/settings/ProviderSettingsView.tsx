import { ORCA_PROVIDER, OrcaProviderDetails, useOrcaProvider } from './OrcaProviderDetails.js'
import { useModelThinking } from './useModelThinking.js'
import { ModelThinkingFields } from './ModelThinkingFields.js'
import {
  ModelCompatFields,
  fromPromptCacheKeyOption,
  fromStrictToolsOption,
  supportsPromptCacheKeyOption,
  supportsStrictToolsOption,
  toPromptCacheKeyOption,
  toStrictToolsOption,
  type PromptCacheKeyOption,
  type StrictToolsOption,
} from './ModelCompatFields.js'
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { DEFAULT_MODEL_MAX_OUTPUT_TOKENS, formatModelName, isValidMaxOutputTokens } from '@keiko/protocol'
import {
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  ServerCog,
  Trash2,
} from 'lucide-react'
import type {
  AgentSummary,
  DiscoveredModel,
  ModelCapability,
  ModelConfigView,
  ModelProviderApi,
  ModelProviderView,
} from '@keiko/protocol/gateway'
import {
  createModel,
  createModelProvider,
  deleteModel,
  deleteModelProvider,
  discoverModels,
  listModelProviders,
  updateModel,
  updateAgentModel,
  updateModelProvider,
} from '../../models/gateway/api.js'
import { getVersionConflictMessage, isVersionConflictError, notifyVersionConflict } from '../../models/gateway/version-conflict.js'
import { Button } from '../../ui/button.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { toast } from 'sonner'

export interface ProviderSettingsViewProps {
  agents: readonly AgentSummary[]
  onAgentBindingsChanged: () => void | Promise<void>
  searchQuery?: string
}

type ProviderEditor = { mode: 'create' } | { mode: 'edit'; provider: ModelProviderView }
type ModelEditor =
  | { mode: 'create'; provider: ModelProviderView }
  | { mode: 'edit'; provider: ModelProviderView; model: ModelConfigView }
type DeleteTarget =
  | { kind: 'provider'; provider: ModelProviderView }
  | { kind: 'model'; provider: ModelProviderView; model: ModelConfigView }

/**
 * 提供商管理视图（完全对齐现代三栏设置布局）
 *
 * 中间栏：提供商列表（支持搜索、状态卡片、快捷编辑/删除、新增）
 * 右侧主区域：选中提供商的模型管理（获取模型、新增模型、能力标签、上下文大小与分配）
 */
export function ProviderSettingsView({
  agents,
  onAgentBindingsChanged,
  searchQuery = '',
}: ProviderSettingsViewProps) {
  const orca = useOrcaProvider(searchQuery)
  const [providers, setProviders] = useState<ModelProviderView[]>([])
  const [selectedProviderId, setSelectedProviderId] = useState<string | typeof ORCA_PROVIDER | null>(null)
  const [loading, setLoading] = useState(true)
  const [providerEditor, setProviderEditor] = useState<ProviderEditor | null>(null)
  const [modelEditor, setModelEditor] = useState<ModelEditor | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deletePending, setDeletePending] = useState(false)
  const [discoveryOpen, setDiscoveryOpen] = useState(false)
  const [discoveryLoading, setDiscoveryLoading] = useState(false)
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>([])
  const [selectedDiscoveredIds, setSelectedDiscoveredIds] = useState<Set<string>>(new Set())
  const [importingModels, setImportingModels] = useState(false)
  const [bindingTarget, setBindingTarget] = useState<ModelConfigView | null>(null)
  const [bindingAgentId, setBindingAgentId] = useState('')
  const [bindingPending, setBindingPending] = useState(false)

  const loadProviders = useCallback(async () => {
    setLoading(true)
    try {
      const loaded = await listModelProviders()
      setProviders(loaded)
      setSelectedProviderId((current) =>
        current && (current === ORCA_PROVIDER || loaded.some((provider) => provider.id === current))
          ? current
          : loaded[0]?.id ?? null,
      )
    } catch (error) {
      toast.error(`加载模型配置失败: ${(error as Error).message}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadProviders()
  }, [loadProviders])

  const filteredProviders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return providers
    return providers.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.models.some((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)),
    )
  }, [providers, searchQuery])

  const showOrca = orca.enabled && (selectedProviderId === ORCA_PROVIDER || (!loading && !providers.length))
  const selectedProvider =
    providers.find((provider) => provider.id === selectedProviderId) ?? null
  const activeModelIds = useMemo(() => new Set(agents.map((agent) => agent.modelId)), [agents])

  const replaceProvider = (provider: ModelProviderView) => {
    setProviders((current) => {
      const index = current.findIndex((item) => item.id === provider.id)
      if (index < 0) return [...current, provider]
      const next = [...current]
      next[index] = provider
      return next
    })
    setSelectedProviderId(provider.id)
  }

  const openDiscovery = async () => {
    if (!selectedProvider) return
    setDiscoveryOpen(true)
    setDiscoveryLoading(true)
    setDiscoveredModels([])
    setSelectedDiscoveredIds(new Set())
    try {
      const models = await discoverModels(selectedProvider.id)
      const configuredIds = new Set(selectedProvider.models.map((model) => model.id))
      const available = models.filter((model) => !configuredIds.has(model.id))
      setDiscoveredModels(available)
      setSelectedDiscoveredIds(new Set(available.map((model) => model.id)))
    } catch (error) {
      toast.error(`获取模型失败: ${(error as Error).message}`)
    } finally {
      setDiscoveryLoading(false)
    }
  }

  const importDiscoveredModels = async () => {
    if (!selectedProvider || importingModels || selectedDiscoveredIds.size === 0) return
    setImportingModels(true)
    let imported = 0
    try {
      for (const item of discoveredModels) {
        if (!selectedDiscoveredIds.has(item.id)) continue
        await createModel(selectedProvider.id, {
          id: item.id,
          name: formatModelName(item.id),
          enabled: true,
          capabilities: ['tools'],
          maxOutputTokens: item.maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
        })
        imported += 1
      }
      await loadProviders()
      setDiscoveryOpen(false)
      toast.success(`已新增 ${imported} 个模型`)
    } catch (error) {
      await loadProviders()
      toast.error(`已新增 ${imported} 个模型，后续导入失败: ${(error as Error).message}`)
    } finally {
      setImportingModels(false)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget || deletePending) return
    setDeletePending(true)
    try {
      if (deleteTarget.kind === 'provider') {
        await deleteModelProvider(deleteTarget.provider.id, deleteTarget.provider.revision)
        toast.success(`提供商「${deleteTarget.provider.name}」已删除`)
      } else {
        await deleteModel(deleteTarget.provider.id, deleteTarget.model.id, deleteTarget.model.revision)
        toast.success(`模型「${deleteTarget.model.name}」已删除`)
      }
      setDeleteTarget(null)
      await loadProviders()
    } catch (error) {
      if (isVersionConflictError(error)) {
        const label = deleteTarget.kind === 'provider' ? '提供商配置' : '模型配置'
        notifyVersionConflict({
          resourceLabel: label,
          onRefresh: async () => {
            setDeleteTarget(null)
            await loadProviders()
          },
        })
      } else {
        toast.error(`删除失败: ${(error as Error).message}`)
      }
    } finally {
      setDeletePending(false)
    }
  }

  const openBinding = (model: ModelConfigView) => {
    if (!selectedProvider) return
    setBindingTarget(model)
    const modelId = composeModelId(selectedProvider.id, model.id)
    setBindingAgentId(agents.find((agent) => agent.modelId !== modelId)?.id ?? agents[0]?.id ?? '')
  }

  const bindModel = async () => {
    if (!selectedProvider || !bindingTarget || !bindingAgentId || bindingPending) return
    setBindingPending(true)
    try {
      const targetAgent = agents.find((agent) => agent.id === bindingAgentId)
      await updateAgentModel(bindingAgentId, composeModelId(selectedProvider.id, bindingTarget.id), targetAgent?.revision)
      await onAgentBindingsChanged()
      setBindingTarget(null)
      toast.success(`已将模型「${bindingTarget.name}」分配给 Agent`)
    } catch (error) {
      if (isVersionConflictError(error)) {
        notifyVersionConflict({
          resourceLabel: '智能体配置',
          onRefresh: async () => {
            setBindingTarget(null)
            await onAgentBindingsChanged()
          },
        })
      } else {
        toast.error(`分配失败: ${(error as Error).message}`)
      }
    } finally {
      setBindingPending(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      {/* 中间栏：提供商列表 */}
      <div className="flex w-[310px] shrink-0 flex-col border-r border-border bg-card/60">
        <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border px-4">
          <span className="text-[14px] font-semibold text-foreground">提供商</span>
          <IconButton
            aria-label="新增提供商"
            tooltip="新增提供商"
            size="icon-sm"
            onClick={() => setProviderEditor({ mode: 'create' })}
          >
            <Plus className="h-4 w-4" />
          </IconButton>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1">
          {orca.matches && <button type="button" aria-pressed={showOrca} onClick={() => setSelectedProviderId(ORCA_PROVIDER)}
            className={`flex min-h-[72px] w-full cursor-pointer flex-col justify-center rounded-lg px-3 py-2.5 text-left transition ${
              showOrca ? 'bg-accent text-accent-foreground shadow-xs' : 'hover:bg-secondary/70 text-foreground'
            }`}>
            <span className="text-[13px] font-semibold">Orca Token Plan</span>
            <span className="mt-1 text-[11px] text-muted-foreground">{orca.label}</span>
          </button>}
          {loading ? (
            <div className="flex h-32 items-center justify-center text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : filteredProviders.length === 0 && !orca.matches ? (
            <div className="p-4 text-center">
              <p className="text-[12px] text-muted-foreground">
                {searchQuery ? '未找到匹配的提供商' : '暂无提供商配置'}
              </p>
              {!searchQuery && (
                <button
                  type="button"
                  className="mt-3 flex h-16 w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border text-[12px] text-muted-foreground transition hover:bg-accent/60"
                  onClick={() => setProviderEditor({ mode: 'create' })}
                >
                  <Plus className="h-4 w-4" />
                  新增提供商
                </button>
              )}
            </div>
          ) : (
            filteredProviders.map((provider) => {
              const isSelected = provider.id === selectedProviderId
              const isProviderInUse = provider.models.some((m) =>
                activeModelIds.has(composeModelId(provider.id, m.id)),
              )

              return (
                <div
                  key={provider.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedProviderId(provider.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') setSelectedProviderId(provider.id)
                  }}
                  className={`group relative flex min-h-[72px] cursor-pointer items-center justify-between rounded-lg px-3 py-2.5 transition-all outline-none ${
                    isSelected
                      ? 'bg-accent text-accent-foreground shadow-xs'
                      : 'hover:bg-secondary/70 text-foreground'
                  }`}
                >
                  <div className="min-w-0 flex-1 pr-2">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-semibold">{provider.name}</span>
                      {!provider.enabled && (
                        <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          已停用
                        </span>
                      )}
                    </div>
                    <p className="mt-1 truncate text-[11px] text-muted-foreground">
                      {formatApi(provider.api)} · {provider.enabled ? '已启用' : '已停用'} ·{' '}
                      {provider.models.length} 个模型
                      {provider.hasApiKey ? ' · 已配置密钥' : ''}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5 opacity-90 transition group-hover:opacity-100">
                    <IconButton
                      aria-label={`编辑${provider.name}`}
                      tooltip="编辑提供商"
                      size="icon-sm"
                      onClick={(event) => {
                        event.stopPropagation()
                        setProviderEditor({ mode: 'edit', provider })
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </IconButton>
                    <IconButton
                      aria-label={`删除${provider.name}`}
                      tooltip={isProviderInUse ? '当前 Agent 正在使用该提供商模型' : '删除提供商'}
                      size="icon-sm"
                      className="text-destructive hover:text-destructive"
                      disabled={isProviderInUse}
                      onClick={(event) => {
                        event.stopPropagation()
                        setDeleteTarget({ kind: 'provider', provider })
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* 右侧主区域：选中的提供商模型管理 */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {showOrca ? <OrcaProviderDetails provider={orca} /> : selectedProvider ? (
          <>
            {/* 顶栏：标题与操作栏 */}
            <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border px-6">
              <div className="min-w-0">
                <h2 className="truncate text-[14px] font-semibold text-foreground">
                  {selectedProvider.name} 的模型
                </h2>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs text-foreground hover:text-primary"
                  onClick={openDiscovery}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  获取模型
                </Button>
                <Button
                  size="sm"
                  className="h-8 gap-1.5 text-xs shadow-xs"
                  onClick={() => setModelEditor({ mode: 'create', provider: selectedProvider })}
                >
                  <Plus className="h-3.5 w-3.5" />
                  新增模型
                </Button>
              </div>
            </div>

            {/* 模型列表展示区域 */}
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-2 divide-y divide-border">
              {selectedProvider.models.length === 0 ? (
                <div className="flex h-60 flex-col items-center justify-center text-muted-foreground">
                  <ServerCog className="mb-3 h-8 w-8 stroke-[1.5]" />
                  <p className="text-[13px] font-medium">暂无模型</p>
                  <p className="mt-1 text-[11px]">点击右上角「获取模型」或「新增模型」添加可用模型</p>
                </div>
              ) : (
                selectedProvider.models.map((model) => {
                  const usedBy = agents.filter(
                    (agent) => agent.modelId === composeModelId(selectedProvider.id, model.id),
                  )
                  const isModelInUse = usedBy.length > 0

                  return (
                    <div
                      key={model.id}
                      className="flex min-h-[96px] items-center justify-between gap-4 py-4"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-[14px] font-semibold text-foreground tracking-tight">
                            {model.name}
                          </h3>
                          {!model.enabled && <StatusBadge>已停用</StatusBadge>}
                          {isModelInUse && (
                            <StatusBadge className="bg-primary/10 text-primary border border-primary/20">
                              Agent 使用中
                            </StatusBadge>
                          )}
                        </div>
                        <p className="font-mono text-[11px] text-muted-foreground">{model.id}</p>
                        <p className="text-[11px] text-muted-foreground">
                          {model.capabilities.length
                            ? model.capabilities.map(formatCapability).join('、')
                            : '通用'}
                          {model.contextWindow
                            ? ` · 上下文 ${model.contextWindow.toLocaleString()}`
                            : ''}
                          {` · 输出上限 ${model.maxOutputTokens.toLocaleString()} Token`}
                          {isModelInUse
                            ? ` · ${usedBy.map((agent) => agent.name ?? agent.id).join('、')}`
                            : ''}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 gap-1 text-xs"
                          disabled={!model.enabled || agents.length === 0}
                          onClick={() => openBinding(model)}
                        >
                          <Link2 className="h-3.5 w-3.5" />
                          分配
                        </Button>
                        <IconButton
                          aria-label={`编辑${model.name}`}
                          tooltip="编辑模型"
                          size="icon-sm"
                          onClick={() =>
                            setModelEditor({ mode: 'edit', provider: selectedProvider, model })
                          }
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </IconButton>
                        <IconButton
                          aria-label={`删除${model.name}`}
                          tooltip={isModelInUse ? '当前 Agent 正在使用' : '删除模型'}
                          size="icon-sm"
                          className="text-destructive hover:text-destructive"
                          disabled={isModelInUse}
                          onClick={() =>
                            setDeleteTarget({ kind: 'model', provider: selectedProvider, model })
                          }
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </IconButton>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center text-[13px] text-muted-foreground">
            <ServerCog className="mb-2 h-8 w-8 stroke-[1.5]" />
            <span>请在左侧选择或新增提供商</span>
          </div>
        )}
      </section>

      {/* 弹窗部分 */}
      <ProviderDialog
        editor={providerEditor}
        onOpenChange={(open) => !open && setProviderEditor(null)}
        onSaved={replaceProvider}
        onRefresh={async (providerId) => {
          const latestList = await listModelProviders()
          setProviders(latestList)
          const latest = latestList.find((item) => item.id === providerId)
          if (latest) {
            setProviderEditor({ mode: 'edit', provider: latest })
            toast.success('已刷新最新提供商配置')
          } else {
            setProviderEditor(null)
            toast.info('该提供商已被其他操作删除')
          }
        }}
      />
      <ModelDialog
        editor={modelEditor}
        suggestedModelId={
          selectedProvider
            ? agents.find(
                (agent) =>
                  agent.modelId.startsWith(`${selectedProvider.id}/`) &&
                  !providers.some((provider) =>
                    provider.models.some(
                      (model) => composeModelId(provider.id, model.id) === agent.modelId,
                    ),
                  ),
              )?.modelId
            : undefined
        }
        onOpenChange={(open) => !open && setModelEditor(null)}
        onSaved={loadProviders}
        onRefresh={async (providerId, modelId) => {
          const latestList = await listModelProviders()
          setProviders(latestList)
          const latestProvider = latestList.find((item) => item.id === providerId)
          const latestModel = latestProvider?.models.find((item) => item.id === modelId)
          if (latestProvider && latestModel) {
            setModelEditor({ mode: 'edit', provider: latestProvider, model: latestModel })
            toast.success('已刷新最新模型配置')
          } else {
            setModelEditor(null)
            toast.info('该模型已被其他操作删除')
          }
        }}
      />

      {/* 删除确认弹窗 */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除</DialogTitle>
            <DialogDescription>
              {deleteTarget?.kind === 'provider'
                ? `将删除提供商「${deleteTarget.provider.name}」、其所有模型和保存的密钥。`
                : `将删除模型「${deleteTarget?.model.name}」。`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={deletePending} onClick={confirmDelete}>
              {deletePending ? '删除中...' : '确认删除'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 获取/发现模型弹窗 */}
      <Dialog open={discoveryOpen} onOpenChange={setDiscoveryOpen}>
        <DialogContent className="max-h-[calc(100vh-32px)] max-w-[600px] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>获取模型</DialogTitle>
            <DialogDescription>{selectedProvider?.name ?? ''}</DialogDescription>
          </DialogHeader>
          <div className="max-h-[380px] overflow-y-auto border-y border-border py-1">
            {discoveryLoading ? (
              <div className="flex h-28 items-center justify-center text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
              </div>
            ) : discoveredModels.length === 0 ? (
              <div className="flex h-28 items-center justify-center text-[12px] text-muted-foreground">
                没有可新增的模型
              </div>
            ) : (
              discoveredModels.map((model) => (
                <label
                  key={model.id}
                  className="flex min-h-[40px] cursor-pointer items-center gap-3 px-2 hover:bg-secondary rounded"
                >
                  <input
                    type="checkbox"
                    checked={selectedDiscoveredIds.has(model.id)}
                    onChange={(event) => {
                      setSelectedDiscoveredIds((current) => {
                        const next = new Set(current)
                        if (event.target.checked) next.add(model.id)
                        else next.delete(model.id)
                        return next
                      })
                    }}
                    className="h-4 w-4 accent-primary"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{model.id}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    输出上限 {(model.maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT_TOKENS).toLocaleString()}
                  </span>
                </label>
              ))
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiscoveryOpen(false)}>
              取消
            </Button>
            <Button
              disabled={discoveryLoading || importingModels || selectedDiscoveredIds.size === 0}
              onClick={importDiscoveredModels}
            >
              {importingModels ? '新增中...' : `导入选中的 ${selectedDiscoveredIds.size} 个模型`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 分配模型弹窗 */}
      <Dialog open={Boolean(bindingTarget)} onOpenChange={(open) => !open && setBindingTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>分配模型给 Agent</DialogTitle>
            <DialogDescription>{bindingTarget?.name ?? ''}</DialogDescription>
          </DialogHeader>
          <div className="border-y border-border py-1">
            {agents.map((agent) => (
              <label
                key={agent.id}
                className="flex min-h-[48px] cursor-pointer items-center gap-3 px-2 hover:bg-secondary rounded"
              >
                <input
                  type="radio"
                  name="binding-agent"
                  value={agent.id}
                  checked={bindingAgentId === agent.id}
                  onChange={() => setBindingAgentId(agent.id)}
                  className="h-4 w-4 accent-primary"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">
                    {agent.name ?? agent.id}
                  </span>
                  <span className="block truncate font-mono text-[11px] text-muted-foreground">
                    {agent.modelId}
                  </span>
                </span>
              </label>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBindingTarget(null)}>
              取消
            </Button>
            <Button disabled={!bindingAgentId || bindingPending} onClick={bindModel}>
              {bindingPending ? '分配中...' : '确认分配'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ProviderDialog({
  editor,
  onOpenChange,
  onSaved,
  onRefresh,
}: {
  editor: ProviderEditor | null
  onOpenChange: (open: boolean) => void
  onSaved: (provider: ModelProviderView) => void
  onRefresh?: (providerId: string) => void | Promise<void>
}) {
  const editing = editor?.mode === 'edit' ? editor.provider : null
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [api, setApi] = useState<ModelProviderApi>('openai-responses')
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1')
  const [apiKey, setApiKey] = useState('')
  const [showApiKey, setShowApiKey] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [clearApiKey, setClearApiKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [versionConflict, setVersionConflict] = useState(false)

  useEffect(() => {
    if (!editor) return
    setId(editing?.id ?? '')
    setName(editing?.name ?? '')
    setApi(editing?.api ?? 'openai-responses')
    setBaseUrl(editing?.baseUrl ?? 'https://api.openai.com/v1')
    setApiKey(editing?.apiKey ?? '')
    setShowApiKey(false)
    setEnabled(editing?.enabled ?? true)
    setClearApiKey(false)
    setVersionConflict(false)
  }, [editor, editing])

  // 只替换官方默认地址，保留用户填写的兼容服务或代理地址。
  const changeApi = (nextApi: ModelProviderApi) => {
    setApi(nextApi)
    const defaultUrls: Record<ModelProviderApi, string> = {
      'openai-responses': 'https://api.openai.com/v1',
      'openai-chat-completions': 'https://api.openai.com/v1',
      'anthropic-messages': 'https://api.anthropic.com',
      'google-generative-ai': 'https://generativelanguage.googleapis.com/v1beta',
    }
    if (Object.values(defaultUrls).includes(baseUrl)) {
      setBaseUrl(defaultUrls[nextApi])
    }
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    try {
      const trimmedKey = apiKey.trim()
      const provider = editing
        ? await updateModelProvider(editing.id, {
            name: name.trim(),
            api,
            baseUrl: baseUrl.trim(),
            enabled,
            ...(trimmedKey
              ? { apiKey: trimmedKey }
              : clearApiKey || editing.hasApiKey
                ? { apiKey: null }
                : {}),
          }, editing.revision)
        : await createModelProvider({
            id: id.trim(),
            name: name.trim(),
            api,
            baseUrl: baseUrl.trim(),
            enabled,
            ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          })
      setVersionConflict(false)
      onSaved(provider)
      onOpenChange(false)
      toast.success(editing ? '提供商配置已更新' : '提供商已新增')
    } catch (error) {
      if (isVersionConflictError(error)) {
        setVersionConflict(true)
        toast.error(getVersionConflictMessage('提供商配置'))
      } else {
        toast.error(`保存失败: ${(error as Error).message}`)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={Boolean(editor)} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-32px)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? '编辑提供商' : '新增提供商'}</DialogTitle>
          <DialogDescription>配置 OpenAI 兼容、Anthropic Claude 或 Google Gemini 模型服务</DialogDescription>
        </DialogHeader>
        {versionConflict && editing && onRefresh && (
          <VersionConflictBanner
            message={getVersionConflictMessage('提供商配置')}
            disabled={saving}
            onRefresh={() => onRefresh(editing.id)}
          />
        )}
        <form onSubmit={submit} className="space-y-4">
          <Field label="提供商标识">
            <Input
              value={id}
              onChange={(event) => setId(event.target.value)}
              disabled={Boolean(editing)}
              required
            />
          </Field>
          <Field label="显示名称">
            <Input value={name} onChange={(event) => setName(event.target.value)} required />
          </Field>
          <Field label="调用协议">
            <select
              value={api}
              onChange={(event) => changeApi(event.target.value as ModelProviderApi)}
              className={selectClassName}
            >
              <option value="openai-responses">Responses API</option>
              <option value="openai-chat-completions">Chat Completions</option>
              <option value="anthropic-messages">Anthropic Messages (Claude)</option>
              <option value="google-generative-ai">Google Generative AI (Gemini)</option>
            </select>
          </Field>
          <Field label="Base URL">
            <Input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              type="url"
              required
            />
          </Field>
          <Field label="API Key">
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                value={apiKey}
                onChange={(event) => {
                  setApiKey(event.target.value)
                  if (event.target.value) setClearApiKey(false)
                }}
                type={showApiKey ? 'text' : 'password'}
                autoComplete="new-password"
                className="pl-9 pr-9"
                placeholder={editing?.hasApiKey ? '已配置，留空表示清除密钥' : '可选'}
              />
              <button
                type="button"
                onClick={() => setShowApiKey((visible) => !visible)}
                aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                tabIndex={-1}
                className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground focus-visible:outline-none"
              >
                {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </Field>
          {editing?.hasApiKey && (
            <CheckField
              checked={clearApiKey}
              onChange={(checked) => {
                setClearApiKey(checked)
                if (checked) setApiKey('')
              }}
              label="删除已保存的 API Key"
            />
          )}
          <CheckField checked={enabled} onChange={setEnabled} label="启用提供商" />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              type="submit"
              disabled={saving || !id.trim() || !name.trim() || !baseUrl.trim()}
            >
              {saving ? '保存中...' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function ModelDialog({
  editor,
  suggestedModelId,
  onOpenChange,
  onSaved,
  onRefresh,
}: {
  editor: ModelEditor | null
  suggestedModelId?: string
  onOpenChange: (open: boolean) => void
  onSaved: () => void | Promise<void>
  onRefresh?: (providerId: string, modelId: string) => void | Promise<void>
}) {
  const editing = editor?.mode === 'edit' ? editor.model : null
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [contextWindow, setContextWindow] = useState('')
  const thinking = useModelThinking(editor?.provider, id, editing)
  const isOpenAIResponses = editor?.provider.api === 'openai-responses'
  const displayName = name || formatModelName(id)
  const parsedMaxOutputTokens = parsePositiveInteger(thinking.maxOutputTokens)
  const [capabilities, setCapabilities] = useState<Set<ModelCapability>>(new Set(['tools']))
  const [strictTools, setStrictTools] = useState<StrictToolsOption>('default')
  const [promptCacheKeyMode, setPromptCacheKeyMode] = useState<PromptCacheKeyOption>('default')
  const [saving, setSaving] = useState(false)
  const [versionConflict, setVersionConflict] = useState(false)

  useEffect(() => {
    if (!editor) return
    setId(editing?.id ?? (suggestedModelId ? localModelId(suggestedModelId) : ''))
    setName(editing?.name ?? '')
    setEnabled(editing?.enabled ?? true)
    setContextWindow(editing?.contextWindow ? String(editing.contextWindow) : '')
    setCapabilities(new Set((editing?.capabilities ?? ['tools']).filter((capability) => capability !== 'reasoning')))
    setStrictTools(toStrictToolsOption(editing?.strictTools))
    setPromptCacheKeyMode(toPromptCacheKeyOption(editing?.promptCacheKeyMode))
    setVersionConflict(false)
  }, [editor, editing, suggestedModelId])

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!editor || saving || thinking.loading || !parsedMaxOutputTokens ||
        (editor.provider.api === 'anthropic-messages' && thinking.levels.some((level) => level !== 'off') && !thinking.mode)) return
    setSaving(true)
    const parsedContextWindow = contextWindow ? Number(contextWindow) : undefined
    const nextStrictTools = fromStrictToolsOption(strictTools)
    const nextPromptCacheKeyMode = fromPromptCacheKeyOption(promptCacheKeyMode)
    const allowStrictTools = supportsStrictToolsOption(editor.provider.api)
    const allowPromptCacheKey = supportsPromptCacheKeyOption(editor.provider.api)
    try {
      if (editing) {
        await updateModel(editor.provider.id, editing.id, {
          name: displayName.trim(),
          enabled,
          capabilities: [...capabilities],
          maxOutputTokens: parsedMaxOutputTokens,
          thinkingLevels: thinking.levels,
          defaultThinkingLevel: thinking.defaultLevel,
          ...(thinking.mode ? { thinkingMode: thinking.mode } : {}),
          // 仅在偏离已保存值时提交，未改动时保持配置与指纹稳定。
          ...(isOpenAIResponses && thinking.reasoningSummary !== (editing.reasoningSummary ?? 'off')
            ? { reasoningSummary: thinking.reasoningSummary === 'off' ? null : thinking.reasoningSummary }
            : {}),
          ...(allowStrictTools && nextStrictTools !== editing.strictTools
            ? { strictTools: nextStrictTools ?? null }
            : {}),
          ...(allowPromptCacheKey && nextPromptCacheKeyMode !== editing.promptCacheKeyMode
            ? { promptCacheKeyMode: nextPromptCacheKeyMode ?? null }
            : {}),
          contextWindow: parsedContextWindow ?? null,
        }, editing.revision)
      } else {
        await createModel(editor.provider.id, {
          id: id.trim(),
          name: displayName.trim(),
          enabled,
          capabilities: [...capabilities],
          maxOutputTokens: parsedMaxOutputTokens,
          thinkingLevels: thinking.levels,
          defaultThinkingLevel: thinking.defaultLevel,
          ...(thinking.mode ? { thinkingMode: thinking.mode } : {}),
          ...(isOpenAIResponses && thinking.reasoningSummary === 'auto' ? { reasoningSummary: 'auto' as const } : {}),
          ...(allowStrictTools && nextStrictTools !== undefined ? { strictTools: nextStrictTools } : {}),
          ...(allowPromptCacheKey && nextPromptCacheKeyMode !== undefined ? { promptCacheKeyMode: nextPromptCacheKeyMode } : {}),
          ...(parsedContextWindow !== undefined ? { contextWindow: parsedContextWindow } : {}),
        })
      }
      setVersionConflict(false)
      await onSaved()
      onOpenChange(false)
      toast.success(editing ? '模型配置已更新' : '模型已新增')
    } catch (error) {
      if (isVersionConflictError(error)) {
        setVersionConflict(true)
        toast.error(getVersionConflictMessage('模型配置'))
      } else {
        toast.error(`保存失败: ${(error as Error).message}`)
      }
    } finally {
      setSaving(false)
    }
  }

  const toggleCapability = (capability: ModelCapability, checked: boolean) => {
    setCapabilities((current) => {
      const next = new Set(current)
      if (checked) next.add(capability)
      else next.delete(capability)
      return next
    })
  }

  return (
    <Dialog open={Boolean(editor)} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-32px)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? '编辑模型' : '新增模型'}</DialogTitle>
          <DialogDescription>{editor?.provider.name ?? ''}</DialogDescription>
        </DialogHeader>
        {versionConflict && editor && editing && onRefresh && (
          <VersionConflictBanner
            message={getVersionConflictMessage('模型配置')}
            disabled={saving}
            onRefresh={() => onRefresh(editor.provider.id, editing.id)}
          />
        )}
        <form onSubmit={submit} className="space-y-4">
          <Field label="模型 ID">
            <Input
              name="model_id"
              value={id}
              onChange={(event) => setId(event.target.value)}
              disabled={Boolean(editing)}
              required
            />
          </Field>
          <Field label="显示名称">
            <Input value={displayName} onChange={(event) => setName(event.target.value)} required />
          </Field>
          <Field label="上下文窗口 (Tokens)">
            <Input
              value={contextWindow}
              onChange={(event) => setContextWindow(event.target.value)}
              type="number"
              min="1"
              step="1"
              placeholder="不限制"
            />
            <span className="mt-1 block text-[11px] leading-relaxed text-muted-foreground">
              留空时不限制上下文，也不自动压缩；填写后按该窗口的 90% 自动压缩。
            </span>
          </Field>
          <Field label="最大输出 (Tokens)">
            <Input
              name="max_output_tokens"
              value={thinking.maxOutputTokens}
              onChange={(event) => thinking.onMaxOutputTokensChange(event.target.value)}
              type="number"
              min="1"
              step="1"
              placeholder={String(DEFAULT_MODEL_MAX_OUTPUT_TOKENS)}
              required
            />
            <span className="mt-1 block text-[11px] leading-relaxed text-muted-foreground">
              必填，正整数。控制单次响应的最大输出 Token 上限；可识别模型会自动预填目录值，请按供应商实际支持上限填写。
            </span>
          </Field>
          <div>
            <span className="mb-2 block text-[12px] font-medium">能力支持</span>
            <div className="grid grid-cols-2 gap-2">
              {(['vision', 'tools'] as const).map((capability) => (
                <CheckField
                  key={capability}
                  checked={capabilities.has(capability)}
                  onChange={(checked) => toggleCapability(capability, checked)}
                  label={formatCapability(capability)}
                />
              ))}
            </div>
          </div>
          <ModelThinkingFields levels={thinking.levels} defaultLevel={thinking.defaultLevel}
            mode={thinking.mode} isClaude={editor?.provider.api === 'anthropic-messages'}
            reasoningSummary={thinking.reasoningSummary} isOpenAIResponses={isOpenAIResponses}
            loading={thinking.loading} error={thinking.error} onChange={thinking.onChange} onModeChange={thinking.onModeChange}
            onReasoningSummaryChange={thinking.onReasoningSummaryChange} />
          <ModelCompatFields
            api={editor?.provider.api}
            strictTools={strictTools}
            promptCacheKeyMode={promptCacheKeyMode}
            disabled={saving || thinking.loading}
            defaultOpen={Boolean(editing && (editing.strictTools !== undefined || editing.promptCacheKeyMode !== undefined))}
            onStrictToolsChange={setStrictTools}
            onPromptCacheKeyModeChange={setPromptCacheKeyMode}
          />
          <CheckField checked={enabled} onChange={setEnabled} label="启用模型" />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={saving || thinking.loading || !id.trim() || !displayName.trim() || !parsedMaxOutputTokens ||
              (editor?.provider.api === 'anthropic-messages' && thinking.levels.some((level) => level !== 'off') && !thinking.mode)}>
              {saving ? '保存中...' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function parsePositiveInteger(value: string): number | undefined {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return isValidMaxOutputTokens(parsed) ? parsed : undefined
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[12px] font-medium text-foreground">{label}</span>
      {children}
    </label>
  )
}

function CheckField({
  checked,
  onChange,
  label,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
}) {
  return (
    <label className="flex min-h-[32px] cursor-pointer items-center gap-2 text-[12px] text-foreground">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-4 w-4 accent-primary"
      />
      {label}
    </label>
  )
}

function StatusBadge({
  children,
  className = '',
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <span
      className={`rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground ${className}`}
    >
      {children}
    </span>
  )
}

function formatApi(api: ModelProviderApi): string {
  return {
    'openai-responses': 'Responses API',
    'openai-chat-completions': 'Chat Completions',
    'anthropic-messages': 'Anthropic Messages (Claude)',
    'google-generative-ai': 'Google Generative AI (Gemini)',
  }[api]
}

function composeModelId(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`
}

function localModelId(modelId: string): string {
  const separator = modelId.indexOf('/')
  return separator < 0 ? modelId : modelId.slice(separator + 1)
}

function formatCapability(capability: ModelCapability): string {
  return { vision: '视觉', reasoning: '推理', tools: '工具' }[capability]
}

const selectClassName =
  'flex h-[36px] w-full rounded-md border border-input bg-card px-3 text-[13px] outline-none focus:ring-2 focus:ring-ring'
