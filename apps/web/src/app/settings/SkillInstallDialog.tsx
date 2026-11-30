import { useEffect, useMemo, useRef, useState } from 'react'
import {
  SKILL_UPLOAD_LIMITS,
  type AgentSummary,
  type SkillInstallCommitItemResult,
  type SkillInstallScope,
  type SkillInstallStageResponse,
  type SkillInstallTarget,
} from '@keiko/protocol/gateway'
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FileArchive,
  Globe,
  Link2,
  Loader2,
  Upload,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  commitSkillInstall,
  discardSkillStage,
  listAgentLocalSkills,
  listGlobalSkills,
  stageSkillFile,
  stageSkillFromHttp,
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
import { Input } from '../../ui/input.js'

export interface SkillInstallDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  agents: readonly AgentSummary[]
  defaultScope: SkillInstallScope
  defaultAgentId: string
  /** 从已有技能的锁记录点击「检查更新」时预填公网 HTTP(S) 地址。 */
  initialUrl?: string
  /** 安装完成后通知父视图刷新并切到对应分区。 */
  onInstalled: (installedScope: SkillInstallScope, installedAgentIds: readonly string[]) => void
}

type WizardStep = 'source' | 'select-skills' | 'select-targets' | 'result'
type SourceMode = 'upload' | 'http'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

/**
 * 复刻 npx skills 4 步交互流（来源获取 → 选择技能 → 选择全局/本地 Agent 目标 → 确认安装结果）。
 * 支持本地压缩包/SKILL.md 上传（大文件自动分片适配服务器反代）与公网 HTTP(S) 地址拉取。
 */
export function SkillInstallDialog({
  open,
  onOpenChange,
  agents,
  defaultScope,
  defaultAgentId,
  initialUrl,
  onInstalled,
}: SkillInstallDialogProps) {
  const [step, setStep] = useState<WizardStep>('source')
  const [sourceMode, setSourceMode] = useState<SourceMode>(initialUrl ? 'http' : 'upload')
  const [file, setFile] = useState<File | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [httpUrl, setHttpUrl] = useState(initialUrl ?? '')
  const [busy, setBusy] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<{ loaded: number; total: number } | null>(null)
  const [error, setError] = useState('')
  const [stage, setStage] = useState<SkillInstallStageResponse | null>(null)
  const [selectedSkills, setSelectedSkills] = useState<string[]>([])
  const [scope, setScope] = useState<SkillInstallScope>(defaultScope)
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>(() =>
    defaultAgentId ? [defaultAgentId] : agents[0] ? [agents[0].id] : [],
  )
  const [existingNamesByTarget, setExistingNamesByTarget] = useState<Map<string, Set<string>>>(new Map())
  const [loadingConflicts, setLoadingConflicts] = useState(false)
  const [overwrite, setOverwrite] = useState(false)
  const [results, setResults] = useState<readonly SkillInstallCommitItemResult[]>([])

  const abortRef = useRef<AbortController | null>(null)
  const activeStageIdRef = useRef<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const openContextRef = useRef({ initialUrl, defaultScope, defaultAgentId, agents })
  openContextRef.current = { initialUrl, defaultScope, defaultAgentId, agents }

  useEffect(() => {
    activeStageIdRef.current = stage?.stageId ?? null
  }, [stage])

  // 仅在弹窗实际打开或关闭时初始化/清理，避免外层 SettingsPage 每 10 秒轮询刷新 agents 重置向导进度。
  useEffect(() => {
    if (open) {
      const ctx = openContextRef.current
      setStep('source')
      setSourceMode(ctx.initialUrl ? 'http' : 'upload')
      setFile(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
      setHttpUrl(ctx.initialUrl ?? '')
      setBusy(false)
      setUploadProgress(null)
      setError('')
      setStage(null)
      setSelectedSkills([])
      setScope(ctx.defaultScope)
      const fallbackAgent = ctx.agents.some((item) => item.id === ctx.defaultAgentId)
        ? ctx.defaultAgentId
        : (ctx.agents[0]?.id ?? '')
      setSelectedAgentIds(fallbackAgent ? [fallbackAgent] : [])
      setExistingNamesByTarget(new Map())
      setOverwrite(false)
      setResults([])
      return
    }
    abortRef.current?.abort()
    abortRef.current = null
    if (activeStageIdRef.current) {
      const id = activeStageIdRef.current
      activeStageIdRef.current = null
      void discardSkillStage(id).catch(() => undefined)
    }
  }, [open])

  // 进入步骤 3 或切换目标时查询各目标已安装技能名，提前标出同名冲突。
  useEffect(() => {
    if (!open || step !== 'select-targets') return
    let cancelled = false
    const controller = new AbortController()
    setLoadingConflicts(true)

    const tasks: Array<Promise<[string, Set<string>]>> = []
    if (scope === 'global') {
      tasks.push(
        listGlobalSkills(controller.signal)
          .then((res) => ['global', new Set(res.skills.filter((item) => item.writable).map((item) => item.name))]),
      )
    } else {
      for (const agentId of selectedAgentIds) {
        tasks.push(
          listAgentLocalSkills(agentId, controller.signal)
            .then((res) => [`agent:${agentId}`, new Set(res.skills.map((item) => item.name))]),
        )
      }
    }

    Promise.allSettled(tasks).then((settled) => {
      if (cancelled) return
      const next = new Map<string, Set<string>>()
      for (const item of settled) {
        if (item.status === 'fulfilled') next.set(item.value[0], item.value[1])
      }
      setExistingNamesByTarget(next)
      setLoadingConflicts(false)
    })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [open, step, scope, selectedAgentIds])

  const validStageSkills = useMemo(
    () => (stage?.skills ?? []).filter((item) => item.valid),
    [stage],
  )

  const conflicts = useMemo(() => {
    const list: Array<{ targetLabel: string; skillName: string }> = []
    if (scope === 'global') {
      const names = existingNamesByTarget.get('global')
      if (names) {
        for (const skillName of selectedSkills) {
          if (names.has(skillName)) list.push({ targetLabel: '全局（~/.agents/skills）', skillName })
        }
      }
    } else {
      for (const agentId of selectedAgentIds) {
        const names = existingNamesByTarget.get(`agent:${agentId}`)
        if (!names) continue
        const agent = agents.find((item) => item.id === agentId)
        const label = `Agent：${agent?.name ?? agentId}`
        for (const skillName of selectedSkills) {
          if (names.has(skillName)) list.push({ targetLabel: label, skillName })
        }
      }
    }
    return list
  }, [scope, selectedAgentIds, selectedSkills, existingNamesByTarget, agents])

  const handleFilePick = (picked: File | null) => {
    setError('')
    if (!picked) {
      setFile(null)
      return
    }
    if (picked.size > SKILL_UPLOAD_LIMITS.maxUploadBytes) {
      setError(`文件体积超过 ${Math.floor(SKILL_UPLOAD_LIMITS.maxUploadBytes / (1024 * 1024))} MiB 上限`)
      return
    }
    setFile(picked)
  }

  const handleStage = async () => {
    if (busy) return
    setError('')
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setUploadProgress(null)
    try {
      let staged: SkillInstallStageResponse
      if (sourceMode === 'upload') {
        if (!file) throw new Error('请先选择 .zip、.tar.gz、.tgz 或 SKILL.md 文件')
        staged = await stageSkillFile(file, {
          fileName: file.name,
          signal: controller.signal,
          onProgress: (loaded, total) => setUploadProgress({ loaded, total }),
        })
      } else {
        const trimmed = httpUrl.trim()
        if (!trimmed) throw new Error('请输入公网 HTTP(S) 地址')
        staged = await stageSkillFromHttp(trimmed, controller.signal)
      }
      setStage(staged)
      const validNames = staged.skills.filter((item) => item.valid).map((item) => item.name)
      setSelectedSkills(validNames)
      setOverwrite(false)
      setStep('select-skills')
    } catch (cause) {
      if ((cause as { name?: string })?.name === 'AbortError') {
        setError('已取消获取来源')
      } else {
        setError(cause instanceof Error ? cause.message : '来源解析与预检失败')
      }
    } finally {
      setBusy(false)
      setUploadProgress(null)
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  const handleCommit = async () => {
    if (!stage || busy) return
    const targets: SkillInstallTarget[] = scope === 'global'
      ? [{ scope: 'global' }]
      : selectedAgentIds.map((agentId) => ({ scope: 'agent', agentId }))
    if (!targets.length) {
      setError('请至少选择一个目标 Agent')
      return
    }
    setError('')
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    try {
      const response = await commitSkillInstall({
        stageId: stage.stageId,
        skillNames: selectedSkills,
        targets,
        overwrite,
      }, controller.signal)
      const hasConflict = response.results.some((item) => item.status === 'conflict')
      if (hasConflict) {
        setError('目标目录存在同名技能冲突，请勾选下方“确认覆盖目标目录中已存在的同名技能”后再次提交。')
        return
      }
      activeStageIdRef.current = null
      setResults(response.results)
      setStep('result')
      const succeeded = response.results.filter((item) => item.status === 'installed' || item.status === 'overwritten').length
      if (succeeded > 0) {
        toast.success(`已完成 ${succeeded} 项技能安装，后续新任务立即生效`)
        onInstalled(scope, scope === 'agent' ? selectedAgentIds : [])
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '技能安装失败')
    } finally {
      setBusy(false)
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  const toggleSkill = (name: string) => {
    setSelectedSkills((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]))
  }

  const toggleAgent = (agentId: string) => {
    setSelectedAgentIds((prev) => (prev.includes(agentId) ? prev.filter((item) => item !== agentId) : [...prev, agentId]))
  }

  const resetToSource = () => {
    if (stage) {
      void discardSkillStage(stage.stageId).catch(() => undefined)
      activeStageIdRef.current = null
    }
    setStage(null)
    setSelectedSkills([])
    setError('')
    setStep('source')
  }

  const stepIndex = step === 'source' ? 1 : step === 'select-skills' ? 2 : step === 'select-targets' ? 3 : 4
  const progressPercent = uploadProgress && uploadProgress.total > 0
    ? Math.min(100, Math.round((uploadProgress.loaded / uploadProgress.total) * 100))
    : 0

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy || !next) onOpenChange(next) }}>
      <DialogContent className="flex max-h-[85vh] w-[calc(100vw-2rem)] max-w-2xl flex-col overflow-hidden">
        <DialogHeader className="min-w-0 pr-6">
          <DialogTitle className="flex items-center gap-2 text-base">
            <FileArchive className="h-4 w-4 text-primary" />
            安装技能（Skill）
          </DialogTitle>
          <DialogDescription>
            遵循 npx skills 流程：获取并预检来源 → 勾选技能 → 选择全局或 Agent 目标 → 以实体复制（--copy）原子落盘。
          </DialogDescription>
        </DialogHeader>

        <ol className="grid grid-cols-4 gap-2 text-[11px]" aria-label="安装步骤">
          {[
            [1, '1. 选择来源'],
            [2, '2. 选择技能'],
            [3, '3. 安装目标'],
            [4, '4. 安装结果'],
          ].map(([index, label]) => {
            const active = stepIndex === index
            const done = stepIndex > Number(index)
            return (
              <li
                key={String(index)}
                className={`rounded-md border px-2.5 py-1.5 text-center font-medium transition-colors ${
                  active
                    ? 'border-primary bg-primary/10 text-primary'
                    : done
                      ? 'border-border bg-secondary/60 text-foreground'
                      : 'border-border/60 text-muted-foreground'
                }`}
              >
                {label}
              </li>
            )
          })}
        </ol>

        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive-muted/60 px-3 py-2 text-xs text-destructive">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-pre-wrap break-words">{error}</span>
          </div>
        )}

        {step === 'source' && (
          <div className="space-y-4">
            <div className="flex gap-2 border-b border-border pb-2">
              <Button
                type="button"
                size="sm"
                variant={sourceMode === 'upload' ? 'default' : 'ghost'}
                disabled={busy}
                onClick={() => { setSourceMode('upload'); setError('') }}
                className="gap-1.5"
              >
                <Upload className="h-3.5 w-3.5" />
                上传压缩包 / SKILL.md
              </Button>
              <Button
                type="button"
                size="sm"
                variant={sourceMode === 'http' ? 'default' : 'ghost'}
                disabled={busy}
                onClick={() => { setSourceMode('http'); setError('') }}
                className="gap-1.5"
              >
                <Link2 className="h-3.5 w-3.5" />
                填写 HTTP(S) 地址
              </Button>
            </div>

            {sourceMode === 'upload' ? (
              <div className="space-y-3">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".zip,.tgz,.tar.gz,.md"
                  className="hidden"
                  onChange={(event) => handleFilePick(event.target.files?.[0] ?? null)}
                />
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => { if (!busy) fileInputRef.current?.click() }}
                  onKeyDown={(event) => { if (!busy && (event.key === 'Enter' || event.key === ' ')) fileInputRef.current?.click() }}
                  onDragOver={(event) => { event.preventDefault(); if (!busy) setDragOver(true) }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(event) => {
                    event.preventDefault()
                    setDragOver(false)
                    if (!busy) handleFilePick(event.dataTransfer.files?.[0] ?? null)
                  }}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-7 text-center transition-colors ${
                    dragOver
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-background/50 hover:border-primary/60'
                  }`}
                >
                  <Upload className="mb-2 h-6 w-6 text-muted-foreground" />
                  <p className="max-w-full break-all text-sm font-medium text-foreground">
                    {file ? file.name : '点击选择或拖拽文件到此处'}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {file
                      ? `${formatBytes(file.size)}${file.size > SKILL_UPLOAD_LIMITS.chunkBytes ? ' · 将自动分片传输（适配服务器反代）' : ' · 将单次直传'}`
                      : '支持 .zip、.tar.gz、.tgz（单/多技能包）或单个 SKILL.md，最大 32 MiB'}
                  </p>
                </div>

                {busy && uploadProgress && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>正在上传并预检…</span>
                      <span>{progressPercent}%（{formatBytes(uploadProgress.loaded)} / {formatBytes(uploadProgress.total)}）</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                      <div className="h-full bg-primary transition-all" style={{ width: `${progressPercent}%` }} />
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor="skill-http-url" className="text-xs font-medium text-foreground">
                    公网 HTTP(S) 来源地址
                  </label>
                  <Input
                    id="skill-http-url"
                    value={httpUrl}
                    disabled={busy}
                    onChange={(event) => setHttpUrl(event.target.value)}
                    placeholder="https://github.com/owner/repo 或 .zip / .tar.gz / SKILL.md / .well-known 地址"
                    onKeyDown={(event) => { if (event.key === 'Enter' && httpUrl.trim() && !busy) void handleStage() }}
                  />
                </div>
                <ul className="space-y-1 rounded-md border border-border bg-background/50 px-3 py-2.5 text-[11px] leading-5 text-muted-foreground">
                  <li>• GitHub / GitLab 公开仓库或子目录（如 <code className="font-mono">https://github.com/org/skills/tree/main/skills</code>）</li>
                  <li>• 归档直链（<code className="font-mono">.zip</code>、<code className="font-mono">.tar.gz</code>、<code className="font-mono">.tgz</code>）或单文件 <code className="font-mono">SKILL.md</code> 直链</li>
                  <li>• 支持 Agent Skills Discovery（<code className="font-mono">/.well-known/agent-skills/index.json</code>）的公网文档站</li>
                  <li>• 安全约束：仅允许公网地址（自动阻断回环与内网 IP），禁止 URL 内嵌凭据。</li>
                </ul>
              </div>
            )}
          </div>
        )}

        {step === 'select-skills' && stage && (
          <div className="min-w-0 space-y-3">
            <div className="min-w-0 space-y-1.5 text-xs text-muted-foreground">
              <p className="truncate" title={stage.sourceLabel}>
                来源：<strong className="font-mono text-foreground">{stage.sourceLabel}</strong>
              </p>
              <div className="flex items-center justify-between gap-2">
                <span>已选 {selectedSkills.length} / {validStageSkills.length} 项合规技能</span>
                {validStageSkills.length > 1 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs"
                    onClick={() => setSelectedSkills(
                      selectedSkills.length === validStageSkills.length
                        ? []
                        : validStageSkills.map((item) => item.name),
                    )}
                  >
                    {selectedSkills.length === validStageSkills.length ? '取消全选' : '全选'}
                  </Button>
                )}
              </div>
            </div>

            <div className="max-h-72 min-w-0 space-y-2 overflow-y-auto pr-1">
              {stage.skills.map((item) => {
                const checked = selectedSkills.includes(item.name)
                return (
                  <label
                    key={`${item.skillPath}:${item.name}`}
                    className={`flex items-start gap-3 rounded-md border p-3 text-xs transition-colors ${
                      !item.valid
                        ? 'border-destructive/40 bg-destructive-muted/30 opacity-85 cursor-not-allowed'
                        : checked
                          ? 'border-primary/60 bg-primary/5 cursor-pointer'
                          : 'border-border bg-background/50 hover:bg-secondary/40 cursor-pointer'
                    }`}
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 h-3.5 w-3.5 accent-primary"
                      disabled={!item.valid}
                      checked={checked}
                      onChange={() => toggleSkill(item.name)}
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[13px] font-semibold text-foreground">{item.name}</span>
                        {item.explicitOnly && <Badge variant="outline">仅显式 /skill:</Badge>}
                        {!item.valid && <Badge variant="destructive">校验未通过</Badge>}
                        <span className="ml-auto text-[11px] text-muted-foreground">
                          {item.fileCount} 文件 · {formatBytes(item.totalBytes)}
                        </span>
                      </div>
                      {item.description && <p className="break-words text-muted-foreground leading-5">{item.description}</p>}
                      {item.skillPath && item.skillPath !== '.' && (
                        <p className="break-all font-mono text-[11px] text-muted-foreground">包内路径：{item.skillPath}</p>
                      )}
                      {item.diagnostics.length > 0 && (
                        <ul className={`space-y-0.5 text-[11px] ${item.valid ? 'text-muted-foreground' : 'text-destructive'}`}>
                          {item.diagnostics.map((diag, index) => (
                            <li key={index}>
                              • {diag.code === 'SKILL_ALLOWED_TOOLS_IGNORED'
                                ? '提示：已声明 allowed-tools，Keiko 会正常加载技能，但工具审批仍遵循当前策略。'
                                : `[${diag.code}] ${diag.message}`}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </label>
                )
              })}
            </div>
          </div>
        )}

        {step === 'select-targets' && stage && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                disabled={busy}
                onClick={() => { setScope('global'); setOverwrite(false); setError('') }}
                className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
                  scope === 'global'
                    ? 'border-primary bg-primary/8 text-foreground'
                    : 'border-border bg-background/40 text-muted-foreground hover:bg-secondary/50'
                }`}
              >
                <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Globe className="h-3.5 w-3.5 text-primary" />
                  全局安装（-g）
                </span>
                <span className="text-[11px] leading-4 text-muted-foreground">
                  安装到 ~/.agents/skills，对本机所有 Agent 共享生效，并与外部 npx skills -g 互通。
                </span>
              </button>

              <button
                type="button"
                disabled={busy || agents.length === 0}
                onClick={() => { setScope('agent'); setOverwrite(false); setError('') }}
                className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
                  scope === 'agent'
                    ? 'border-primary bg-primary/8 text-foreground'
                    : 'border-border bg-background/40 text-muted-foreground hover:bg-secondary/50'
                }`}
              >
                <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Bot className="h-3.5 w-3.5 text-primary" />
                  本地安装到指定 Agent（-a）
                </span>
                <span className="text-[11px] leading-4 text-muted-foreground">
                  复制到所选 Agent 的专属目录，仅对选中 Agent 生效且优先级高于全局技能。
                </span>
              </button>
            </div>

            {scope === 'agent' && (
              <div className="space-y-2">
                <p className="text-xs font-medium text-foreground">选择目标 Agent（支持多选批量安装）</p>
                <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-md border border-border p-2">
                  {agents.map((agent) => {
                    const checked = selectedAgentIds.includes(agent.id)
                    return (
                      <label
                        key={agent.id}
                        className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 text-xs hover:bg-secondary/50"
                      >
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            className="h-3.5 w-3.5 accent-primary"
                            disabled={busy}
                            checked={checked}
                            onChange={() => toggleAgent(agent.id)}
                          />
                          <span className="font-medium text-foreground">{agent.name ?? agent.id}</span>
                          <span className="font-mono text-[11px] text-muted-foreground">({agent.id})</span>
                        </span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}

            <div className="min-w-0 break-words rounded-md border border-border bg-background/50 px-3 py-2 text-xs text-muted-foreground">
              将安装 <strong className="text-foreground">{selectedSkills.length}</strong> 个技能：
              <span className="ml-1 font-mono text-foreground">{selectedSkills.join(', ')}</span>
            </div>

            {loadingConflicts ? (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />正在检查目标目录是否已有同名技能…
              </p>
            ) : conflicts.length > 0 && (
              <div className="space-y-2 rounded-md border border-warning/40 bg-warning-muted/40 p-3 text-xs">
                <p className="flex items-center gap-1.5 font-medium text-warning">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  检测到 {conflicts.length} 项同名技能已存在：
                </p>
                <ul className="max-h-24 space-y-0.5 overflow-y-auto pl-5 text-[11px] text-foreground/90 list-disc">
                  {conflicts.map((item, index) => (
                    <li key={index}>{item.targetLabel} — <code className="font-mono">{item.skillName}</code></li>
                  ))}
                </ul>
                <label className="flex cursor-pointer items-center gap-2 pt-1 font-medium text-foreground">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-primary"
                    checked={overwrite}
                    disabled={busy}
                    onChange={(event) => setOverwrite(event.target.checked)}
                  />
                  确认覆盖目标目录中已存在的同名技能
                </label>
              </div>
            )}
          </div>
        )}

        {step === 'result' && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              技能已以实体文件（--copy）原子落盘并写入锁记录，后续新建或恢复的任务将自动加载，无需重启 Gateway。
            </p>
            <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
              {results.map((item, index) => {
                const targetAgentId = item.target.scope === 'agent' ? item.target.agentId : ''
                const targetText = item.target.scope === 'global'
                  ? '全局（~/.agents/skills）'
                  : `Agent：${agents.find((a) => a.id === targetAgentId)?.name ?? targetAgentId}`
                const ok = item.status === 'installed' || item.status === 'overwritten'
                return (
                  <div
                    key={`${item.skillName}:${index}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-border bg-background/50 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="flex items-center gap-1.5 font-medium text-foreground">
                        {ok
                          ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
                          : <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />}
                        <span className="font-mono">{item.skillName}</span>
                        <span className="text-muted-foreground">→ {targetText}</span>
                      </p>
                      {item.message && <p className="mt-0.5 pl-5 text-[11px] text-destructive">{item.message}</p>}
                    </div>
                    <Badge variant={item.status === 'installed' ? 'success' : item.status === 'overwritten' ? 'warning' : 'destructive'}>
                      {item.status === 'installed' ? '已安装' : item.status === 'overwritten' ? '已覆盖' : item.status === 'conflict' ? '冲突跳过' : '失败'}
                    </Badge>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <div>
            {step === 'select-skills' && (
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={resetToSource}>
                重新选择来源
              </Button>
            )}
            {step === 'select-targets' && (
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { setError(''); setStep('select-skills') }}>
                上一步
              </Button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {step === 'source' && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    if (busy) abortRef.current?.abort()
                    else onOpenChange(false)
                  }}
                >
                  {busy ? '取消上传' : '关闭'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || (sourceMode === 'upload' ? !file : !httpUrl.trim())}
                  onClick={() => void handleStage()}
                  className="gap-1.5"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  获取并预检
                </Button>
              </>
            )}

            {step === 'select-skills' && (
              <>
                <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={selectedSkills.length === 0}
                  onClick={() => { setError(''); setStep('select-targets') }}
                >
                  下一步：选择安装目标
                </Button>
              </>
            )}

            {step === 'select-targets' && (
              <>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    busy ||
                    loadingConflicts ||
                    (scope === 'agent' && selectedAgentIds.length === 0) ||
                    (conflicts.length > 0 && !overwrite)
                  }
                  onClick={() => void handleCommit()}
                  className="gap-1.5"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  确认安装
                </Button>
              </>
            )}

            {step === 'result' && (
              <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
                完成
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
