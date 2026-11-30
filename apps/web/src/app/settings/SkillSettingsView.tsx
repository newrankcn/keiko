import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  AgentSummary,
  ManagedSkillItem,
  SkillDetailResponse,
  SkillDiagnostic,
  SkillInstallScope,
  SkillInstallTarget,
} from '@keiko/protocol/gateway'
import {
  AlertTriangle,
  Bot,
  Copy,
  FileCode2,
  FolderOpen,
  Globe,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  getSkillDetail,
  listAgentLocalSkills,
  listGlobalSkills,
  removeSkill,
} from '../../models/gateway/api.js'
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
import { EmptyState } from '../../ui/empty-state.js'
import { IconButton } from '../../ui/icon-button.js'
import { SkillInstallDialog } from './SkillInstallDialog.js'

export interface SkillSettingsViewProps {
  agents: readonly AgentSummary[]
  defaultAgentId: string
  searchQuery?: string
}

type DetailTab = 'entry' | 'files'

/** 不影响技能正常加载的兼容性提示码，仅在选中技能详情区温和展示，不在列表顶部告警。 */
const INFO_DIAGNOSTIC_CODES = new Set(['SKILL_ALLOWED_TOOLS_IGNORED'])

function formatInfoDiagnostic(diag: SkillDiagnostic): string {
  if (diag.code === 'SKILL_ALLOWED_TOOLS_IGNORED') {
    return '该技能声明了 allowed-tools 字段，Keiko 会正常加载此技能，但工具权限与审批仍由当前访问策略控制。'
  }
  return diag.message
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function skillKey(item: Pick<ManagedSkillItem, 'scope' | 'source' | 'name'>): string {
  return `${item.scope}:${item.source}:${item.name}`
}

function sourceLabel(item: ManagedSkillItem): string {
  if (item.source === 'builtin') return '内置 · 只读'
  if (item.source === 'user') return '全局'
  return 'Agent 专属'
}

function lockTypeLabel(type: NonNullable<ManagedSkillItem['lock']>['sourceType']): string {
  switch (type) {
    case 'github': return 'GitHub 仓库'
    case 'gitlab': return 'GitLab 仓库'
    case 'well-known': return 'Well-Known 发现源'
    case 'http': return 'HTTP 归档'
    case 'skill-md': return '单文件 SKILL.md'
    case 'archive': return '上传压缩包'
    default: return '手工/其他'
  }
}

/**
 * 技能管理页面：将「全局技能」与「本地技能（Agent 专属）」分开展示，
 * 提供 npx skills 4 步安装向导、SKILL.md 正文与文件清单预览及安全卸载。
 */
export function SkillSettingsView({ agents, defaultAgentId, searchQuery = '' }: SkillSettingsViewProps) {
  const [activeScope, setActiveScope] = useState<SkillInstallScope>('global')
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() =>
    defaultAgentId || agents[0]?.id || '',
  )
  const [globalSkills, setGlobalSkills] = useState<readonly ManagedSkillItem[]>([])
  const [globalDiagnostics, setGlobalDiagnostics] = useState<readonly SkillDiagnostic[]>([])
  const [localSkills, setLocalSkills] = useState<readonly ManagedSkillItem[]>([])
  const [localDiagnostics, setLocalDiagnostics] = useState<readonly SkillDiagnostic[]>([])
  const [loadingList, setLoadingList] = useState(true)
  const [listError, setListError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)

  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [detail, setDetail] = useState<SkillDetailResponse | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailTab, setDetailTab] = useState<DetailTab>('entry')

  const [installOpen, setInstallOpen] = useState(false)
  const [installInitialUrl, setInstallInitialUrl] = useState<string | undefined>(undefined)
  const [removing, setRemoving] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState<ManagedSkillItem | null>(null)

  const agentId = useMemo(() => {
    if (selectedAgentId && agents.some((item) => item.id === selectedAgentId)) return selectedAgentId
    if (defaultAgentId && agents.some((item) => item.id === defaultAgentId)) return defaultAgentId
    return agents[0]?.id ?? ''
  }, [agents, defaultAgentId, selectedAgentId])

  useEffect(() => {
    if (agentId && agentId !== selectedAgentId) setSelectedAgentId(agentId)
  }, [agentId, selectedAgentId])

  // 并行加载全局技能和当前 Agent 本地技能，保证两个分区计数始终准确。
  useEffect(() => {
    const controller = new AbortController()
    let disposed = false
    setLoadingList(true)
    setListError('')

    const requests: [
      ReturnType<typeof listGlobalSkills>,
      Promise<Awaited<ReturnType<typeof listAgentLocalSkills>> | null>,
    ] = [
      listGlobalSkills(controller.signal),
      agentId ? listAgentLocalSkills(agentId, controller.signal) : Promise.resolve(null),
    ]

    Promise.all(requests)
      .then(([globalRes, localRes]) => {
        if (disposed) return
        setGlobalSkills(globalRes.skills)
        setGlobalDiagnostics(globalRes.diagnostics)
        setLocalSkills(localRes?.skills ?? [])
        setLocalDiagnostics(localRes?.diagnostics ?? [])
      })
      .catch((cause) => {
        if (disposed || controller.signal.aborted) return
        setListError(cause instanceof Error ? cause.message : '技能列表加载失败')
      })
      .finally(() => {
        if (!disposed) setLoadingList(false)
      })

    return () => {
      disposed = true
      controller.abort()
    }
  }, [agentId, reloadTick])

  const currentRawSkills = activeScope === 'global' ? globalSkills : localSkills
  const currentDiagnostics = activeScope === 'global' ? globalDiagnostics : localDiagnostics
  const blockingDiagnostics = useMemo(
    () => currentDiagnostics.filter((diag) => !INFO_DIAGNOSTIC_CODES.has(diag.code)),
    [currentDiagnostics],
  )

  const filteredSkills = useMemo(() => {
    const keyword = searchQuery.trim().toLowerCase()
    if (!keyword) return currentRawSkills
    return currentRawSkills.filter((item) =>
      `${item.name} ${item.description} ${item.lock?.source ?? ''}`.toLowerCase().includes(keyword),
    )
  }, [currentRawSkills, searchQuery])

  const selectedItem = useMemo(() => {
    if (!filteredSkills.length) return null
    return filteredSkills.find((item) => skillKey(item) === selectedKey) ?? filteredSkills[0] ?? null
  }, [filteredSkills, selectedKey])

  const selectedInfoDiagnostics = useMemo(() => {
    if (!selectedItem) return []
    return currentDiagnostics.filter(
      (diag) =>
        INFO_DIAGNOSTIC_CODES.has(diag.code) &&
        diag.name === selectedItem.name &&
        (!diag.source || diag.source === selectedItem.source),
    )
  }, [currentDiagnostics, selectedItem])

  useEffect(() => {
    if (selectedItem) {
      const nextKey = skillKey(selectedItem)
      if (nextKey !== selectedKey) setSelectedKey(nextKey)
    } else if (selectedKey !== null) {
      setSelectedKey(null)
    }
  }, [selectedItem, selectedKey])

  // 读取选中技能的 SKILL.md 原文与文件清单。
  useEffect(() => {
    if (!selectedItem) {
      setDetail(null)
      setDetailError('')
      return
    }
    const controller = new AbortController()
    let disposed = false
    setLoadingDetail(true)
    setDetailError('')
    setDetailTab('entry')

    const target: SkillInstallTarget = selectedItem.scope === 'global'
      ? { scope: 'global' }
      : { scope: 'agent', agentId }

    getSkillDetail(target, selectedItem.name, { source: selectedItem.source, signal: controller.signal })
      .then((res) => {
        if (!disposed) setDetail(res)
      })
      .catch((cause) => {
        if (disposed || controller.signal.aborted) return
        setDetail(null)
        setDetailError(cause instanceof Error ? cause.message : '技能详情加载失败')
      })
      .finally(() => {
        if (!disposed) setLoadingDetail(false)
      })

    return () => {
      disposed = true
      controller.abort()
    }
  }, [selectedItem, agentId, reloadTick])

  const openInstallDialog = useCallback((initialUrl?: string) => {
    setInstallInitialUrl(initialUrl)
    setInstallOpen(true)
  }, [])

  const handleConfirmRemove = async () => {
    if (!confirmRemove || removing) return
    setRemoving(true)
    try {
      const target: SkillInstallTarget = confirmRemove.scope === 'global'
        ? { scope: 'global' }
        : { scope: 'agent', agentId }
      await removeSkill(target, confirmRemove.name)
      toast.success(`已卸载技能「${confirmRemove.name}」，后续新任务不再加载`)
      setConfirmRemove(null)
      setReloadTick((value) => value + 1)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '卸载技能失败')
    } finally {
      setRemoving(false)
    }
  }

  const globalNameSet = useMemo(
    () => new Set(globalSkills.map((item) => item.name)),
    [globalSkills],
  )

  return (
    <>
      {/* 中间栏：全局技能与本地技能分开展示 */}
      <aside className="flex w-[320px] shrink-0 flex-col border-r border-border bg-background/40">
        <div className="space-y-3 border-b border-border p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <Sparkles className="h-4 w-4 text-primary" />
              技能管理
            </h2>
            <div className="flex items-center gap-1">
              <IconButton
                aria-label="刷新技能列表"
                tooltip="刷新技能列表"
                size="icon-sm"
                disabled={loadingList}
                onClick={() => setReloadTick((value) => value + 1)}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin' : ''}`} />
              </IconButton>
              <Button size="sm" className="h-7 gap-1 px-2.5 text-xs" onClick={() => openInstallDialog()}>
                <Plus className="h-3.5 w-3.5" />
                安装技能
              </Button>
            </div>
          </div>

          {/* 全局 vs 本地 显式分区切换 */}
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-secondary/70 p-1" role="tablist" aria-label="技能作用域">
            <button
              type="button"
              role="tab"
              aria-selected={activeScope === 'global'}
              onClick={() => setActiveScope('global')}
              className={`flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                activeScope === 'global'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              全局技能
              <span className="rounded bg-secondary px-1.5 py-0.2 text-[10px] text-muted-foreground">
                {globalSkills.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeScope === 'agent'}
              onClick={() => setActiveScope('agent')}
              className={`flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                activeScope === 'agent'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Bot className="h-3.5 w-3.5" />
              本地技能
              <span className="rounded bg-secondary px-1.5 py-0.2 text-[10px] text-muted-foreground">
                {localSkills.length}
              </span>
            </button>
          </div>

          {activeScope === 'global' ? (
            <p className="text-[11px] leading-4 text-muted-foreground">
              全局技能位于 <code className="font-mono">~/.agents/skills</code>，对全部 Agent 共享并与外部 <code className="font-mono">npx skills -g</code> 互通；内置技能为只读。
            </p>
          ) : (
            <div className="space-y-1.5">
              <label className="block text-[11px] text-muted-foreground" htmlFor="skill-local-agent">
                选择目标 Agent
              </label>
              <select
                id="skill-local-agent"
                value={agentId}
                disabled={loadingList || agents.length === 0}
                onChange={(event) => setSelectedAgentId(event.target.value)}
                className="h-8 w-full rounded-md border border-border bg-card px-2 text-xs"
              >
                {agents.length === 0
                  ? <option value="">暂无 Agent</option>
                  : agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>{agent.name ?? agent.id}</option>
                  ))}
              </select>
              <p className="text-[11px] leading-4 text-muted-foreground">
                仅对所选 Agent 生效，同名时优先覆盖全局与内置技能。
              </p>
            </div>
          )}
        </div>

        {listError && (
          <div role="alert" className="mx-3 mt-3 rounded-md border border-destructive/40 bg-destructive-muted/50 px-3 py-2 text-xs text-destructive">
            {listError}
          </div>
        )}

        {blockingDiagnostics.length > 0 && (
          <div className="mx-3 mt-3 space-y-1 rounded-md border border-warning/40 bg-warning-muted/40 px-3 py-2 text-[11px] text-warning">
            <p className="flex items-center gap-1 font-medium">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              发现 {blockingDiagnostics.length} 条目录异常
            </p>
            <ul className="max-h-20 space-y-0.5 overflow-y-auto text-foreground/85">
              {blockingDiagnostics.map((diag, index) => (
                <li key={index} className="break-words">
                  • {diag.name ? `${diag.name}: ` : ''}{diag.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2" aria-label={activeScope === 'global' ? '全局技能列表' : '本地技能列表'}>
          {loadingList && filteredSkills.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />正在加载技能…
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="px-3 py-10 text-center text-xs text-muted-foreground">
              <p>{searchQuery.trim() ? '未找到匹配的技能' : activeScope === 'global' ? '尚未安装全局技能' : '该 Agent 尚未安装本地技能'}</p>
              {!searchQuery.trim() && (
                <Button variant="outline" size="sm" className="mt-3 gap-1 text-xs" onClick={() => openInstallDialog()}>
                  <Plus className="h-3 w-3" />安装技能
                </Button>
              )}
            </div>
          ) : (
            filteredSkills.map((item) => {
              const active = selectedItem && skillKey(selectedItem) === skillKey(item)
              const overridesGlobal = item.scope === 'agent' && globalNameSet.has(item.name)
              return (
                <button
                  key={skillKey(item)}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setSelectedKey(skillKey(item))}
                  className={`w-full rounded-md border px-3 py-2.5 text-left transition-colors ${
                    active
                      ? 'border-primary/40 bg-primary/10 text-foreground'
                      : 'border-transparent hover:bg-secondary/70 text-foreground'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs font-semibold">{item.name}</span>
                    <Badge variant={item.source === 'builtin' ? 'outline' : item.scope === 'global' ? 'default' : 'secondary'} className="shrink-0 text-[10px]">
                      {sourceLabel(item)}
                    </Badge>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-muted-foreground">
                    {item.description}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                    <span>{item.fileCount} 文件 · {formatBytes(item.totalBytes)}</span>
                    {item.explicitOnly && <span className="rounded bg-secondary px-1 text-foreground/80">仅显式</span>}
                    {item.overriddenBy && <span className="rounded bg-warning-muted px-1 text-warning">已被全局覆盖</span>}
                    {overridesGlobal && <span className="rounded bg-primary-muted px-1 text-primary">覆盖全局同名</span>}
                  </div>
                </button>
              )
            })
          )}
        </nav>
      </aside>

      {/* 右侧栏：选中技能详情、SKILL.md 正文与文件清单 */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-card">
        {!selectedItem ? (
          <EmptyState
            className="flex-1"
            icon={Sparkles}
            title={activeScope === 'global' ? '选择或安装全局技能' : '选择或安装本地技能'}
            description="支持上传 .zip / .tar.gz / .tgz / SKILL.md 或填写公网 HTTP(S) 地址，按 npx skills 流程预检并实体复制安装，无需重启 Gateway。"
            action={
              <Button size="sm" className="gap-1.5" onClick={() => openInstallDialog()}>
                <Plus className="h-3.5 w-3.5" />
                安装技能
              </Button>
            }
          />
        ) : (
          <>
            <div className="space-y-3 border-b border-border px-6 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-mono text-base font-semibold text-foreground">{selectedItem.name}</h2>
                    <Badge variant={selectedItem.source === 'builtin' ? 'outline' : selectedItem.scope === 'global' ? 'default' : 'secondary'}>
                      {sourceLabel(selectedItem)}
                    </Badge>
                    <Badge variant="outline">
                      {selectedItem.explicitOnly ? `仅显式 /skill:${selectedItem.name}` : '自动发现 + 显式调用'}
                    </Badge>
                    {selectedItem.overriddenBy && <Badge variant="warning">已被更高优先级覆盖</Badge>}
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">{selectedItem.description}</p>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {selectedItem.lock?.sourceUrl && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-1.5 text-xs"
                      onClick={() => openInstallDialog(selectedItem.lock?.sourceUrl)}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      从原地址检查更新
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!selectedItem.writable || removing}
                    title={selectedItem.writable ? '卸载该技能' : '内置技能为只读，不可卸载'}
                    onClick={() => setConfirmRemove(selectedItem)}
                    className="gap-1.5 text-xs text-destructive hover:text-destructive"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    卸载
                  </Button>
                </div>
              </div>

              <div className="grid gap-2 rounded-md border border-border bg-background/50 p-3 text-xs sm:grid-cols-2">
                <div>
                  <span className="text-muted-foreground">安装位置：</span>
                  <span className="font-mono text-foreground">
                    {selectedItem.source === 'builtin'
                      ? '安装包内置 skills/（只读）'
                      : selectedItem.scope === 'global'
                        ? `~/.agents/skills/${selectedItem.name}`
                        : `<dataRoot>/agents/${agentId}/skills/${selectedItem.name}`}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">体积与文件：</span>
                  <span className="text-foreground">{selectedItem.fileCount} 个文件 · {formatBytes(selectedItem.totalBytes)}</span>
                </div>
                {selectedItem.lock ? (
                  <>
                    <div className="truncate">
                      <span className="text-muted-foreground">安装来源：</span>
                      <span className="text-foreground">{lockTypeLabel(selectedItem.lock.sourceType)} · </span>
                      <span className="font-mono text-foreground" title={selectedItem.lock.sourceUrl ?? selectedItem.lock.source}>
                        {selectedItem.lock.source}
                      </span>
                    </div>
                    <div>
                      <span className="text-muted-foreground">安装时间：</span>
                      <span className="text-foreground">
                        {selectedItem.lock.installedAt ? new Date(selectedItem.lock.installedAt).toLocaleString() : '—'}
                      </span>
                    </div>
                  </>
                ) : (
                  <div className="sm:col-span-2 text-muted-foreground">
                    {selectedItem.source === 'builtin'
                      ? '随 Keiko 发行版内置分发；可在全局或 Agent 目录安装同名技能覆盖内置版本。'
                      : '未关联安装锁记录（手工放入目录或由外部工具安装），运行期仍正常加载。'}
                  </div>
                )}
              </div>

              {selectedInfoDiagnostics.length > 0 && (
                <div className="flex items-start gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <div className="space-y-0.5">
                    {selectedInfoDiagnostics.map((diag, index) => (
                      <p key={index} className="leading-5">{formatInfoDiagnostic(diag)}</p>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between border-b border-border px-6 py-2">
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant={detailTab === 'entry' ? 'default' : 'ghost'}
                  onClick={() => setDetailTab('entry')}
                  className="h-7 gap-1.5 text-xs"
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  SKILL.md 正文
                </Button>
                <Button
                  size="sm"
                  variant={detailTab === 'files' ? 'default' : 'ghost'}
                  onClick={() => setDetailTab('files')}
                  className="h-7 gap-1.5 text-xs"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  包含文件（{detail?.files.length ?? selectedItem.fileCount}）
                </Button>
              </div>

              {detailTab === 'entry' && detail && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  onClick={() => {
                    void navigator.clipboard.writeText(detail.entryContent)
                      .then(() => toast.success('已复制 SKILL.md 内容'))
                      .catch(() => toast.error('复制失败'))
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制正文
                </Button>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-6">
              {loadingDetail ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />正在读取技能详情…
                </div>
              ) : detailError ? (
                <div role="alert" className="rounded-md border border-destructive/40 bg-destructive-muted/50 px-3 py-2 text-xs text-destructive">
                  {detailError}
                </div>
              ) : !detail ? null : detailTab === 'entry' ? (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-background/60 p-4 font-mono text-xs leading-6 text-foreground">
                  {detail.entryContent}
                </pre>
              ) : (
                <div className="overflow-hidden rounded-lg border border-border">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                      <tr>
                        <th className="px-4 py-2 font-medium">包内相对路径</th>
                        <th className="px-4 py-2 text-right font-medium">大小</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {detail.files.map((file) => (
                        <tr key={file.path} className="hover:bg-secondary/20">
                          <td className="px-4 py-2 font-mono text-foreground">{file.path}</td>
                          <td className="px-4 py-2 text-right text-muted-foreground">{formatBytes(file.size)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}
      </section>

      <SkillInstallDialog
        open={installOpen}
        onOpenChange={(next) => {
          setInstallOpen(next)
          if (!next) setInstallInitialUrl(undefined)
        }}
        agents={agents}
        defaultScope={activeScope}
        defaultAgentId={agentId}
        initialUrl={installInitialUrl}
        onInstalled={(installedScope, installedAgentIds) => {
          setActiveScope(installedScope)
          if (installedScope === 'agent' && installedAgentIds[0]) {
            setSelectedAgentId(installedAgentIds[0])
          }
          setReloadTick((value) => value + 1)
        }}
      />

      <Dialog open={Boolean(confirmRemove)} onOpenChange={(next) => { if (!next && !removing) setConfirmRemove(null) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>确认卸载技能</DialogTitle>
            <DialogDescription>
              即将永久删除
              {confirmRemove?.scope === 'global'
                ? '全局目录（~/.agents/skills）'
                : ` Agent「${agents.find((a) => a.id === agentId)?.name ?? agentId}」本地目录`}
              中的技能 <span className="font-mono font-semibold text-foreground">{confirmRemove?.name}</span> 及其安装锁记录。
              已运行中的任务不受影响，后续新任务将不再加载此技能。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={removing} onClick={() => setConfirmRemove(null)}>
              取消
            </Button>
            <Button variant="destructive" size="sm" disabled={removing} onClick={() => void handleConfirmRemove()} className="gap-1.5">
              {removing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              确认卸载
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
