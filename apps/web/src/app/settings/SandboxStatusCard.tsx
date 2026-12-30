import { useState } from 'react'
import type { SandboxCapabilityReasonCode, SandboxEffectiveLimits, SandboxPlatform } from '@keiko/protocol/domain'
import { AlertTriangle, Box, CheckCircle2, Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { isGatewayAuthenticationError, probeSandboxCapabilities } from '../../models/gateway/api.js'
import {
  resolveSandboxSelectionState,
  useGatewayCapabilities,
  type GatewayCapabilitiesState,
} from '../../models/gateway/capabilities-store.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'

export interface SandboxStatusCardProps {
  /** 可选：显式注入能力状态（用于静态单测）；省略时订阅共享 Gateway 能力状态。 */
  capabilities?: GatewayCapabilitiesState
  /** 当前账号是否具备重新自检权限（system:manage）。 */
  canProbe?: boolean
  onAuthenticationRequired?: () => void
  /** 重新自检完成后的回调（用于同步刷新智能体可用性标记）。 */
  onProbed?: () => void
}

function formatPlatformLabel(platform: SandboxPlatform | null | undefined): string {
  if (platform === 'linux') return 'Linux'
  if (platform === 'darwin') return 'macOS'
  if (platform === 'win32') return 'Windows'
  return '其他系统'
}

/** 保留 Gateway 的具体错误，只补充对应的排查步骤；未知错误不推断依赖或权限缺失。 */
function probeFailureHint(reasonCode?: SandboxCapabilityReasonCode): string {
  switch (reasonCode) {
    case 'SANDBOX_BWRAP_MISSING':
      return '如果已安装 bubblewrap，请核对 Gateway 的 PATH 或 sandbox.bwrapPath。'
    case 'SANDBOX_PYTHON_MISSING':
      return '如果已安装 python3，请核对 Gateway 的 PATH 或 sandbox.pythonPath。'
    case 'SANDBOX_BWRAP_UNSUPPORTED':
      return '请确认 bwrap 支持 --size、--info-fd 和 --seccomp。'
    case 'SANDBOX_USERNS_RESTRICTED':
      return '请以 Gateway 运行账号确认所在环境允许创建用户命名空间。'
    case 'SANDBOX_SECCOMP_UNSUPPORTED':
      return '请检查宿主机内核和容器策略是否允许加载 seccomp 过滤器。'
    default:
      return '请查看 Gateway 日志中对应自检时间的 [Sandbox] 记录。'
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3 && bytes % (1024 ** 3) === 0) return `${bytes / (1024 ** 3)} GiB`
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} GiB`
  if (bytes >= 1024 ** 2 && bytes % (1024 ** 2) === 0) return `${bytes / (1024 ** 2)} MiB`
  if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(1)} MiB`
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`
  return `${bytes} B`
}

function formatDuration(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} 分钟`
  return `${Math.round(ms / 1000)} 秒`
}

function buildLimitRows(limits: SandboxEffectiveLimits): ReadonlyArray<{ label: string; value: string }> {
  return [
    { label: '并发执行上限', value: `${limits.maxConcurrentExecutions} 路` },
    { label: '常驻解释器池上限', value: `${limits.maxResidentInterpreters} 个` },
    { label: '单次脚本超时', value: formatDuration(limits.scriptTimeoutMs) },
    { label: '空闲回收 / 最长驻留', value: `${formatDuration(limits.idleTtlMs)} / ${formatDuration(limits.maxLifetimeMs)}` },
    { label: '单进程地址空间上限', value: formatBytes(limits.addressSpaceBytes) },
    {
      label: '隔离临时目录配额',
      value: `/work ${formatBytes(limits.workTmpfsBytes)} · /outputs ${formatBytes(limits.outputsTmpfsBytes)} · /tmp ${formatBytes(limits.tmpTmpfsBytes)}`,
    },
    { label: 'MCP 自动转文件阈值', value: formatBytes(limits.mcpFileDeliveryThresholdBytes) },
  ]
}

/**
 * 系统设置页「本地沙盒」只读状态卡片。
 * 直接消费共享 Gateway 能力快照，展示平台支持情况、自检状态、Python 版本与预装分析库、
 * 自动推导的默认/生效资源限额，并在 Linux 环境提供一键热重新自检入口。
 */
export function SandboxStatusCard({
  capabilities,
  canProbe = true,
  onAuthenticationRequired,
  onProbed,
}: SandboxStatusCardProps) {
  const storeCapabilities = useGatewayCapabilities()
  const state = capabilities ?? storeCapabilities
  const sandboxState = resolveSandboxSelectionState(state)
  const sandbox = state.sandbox
  const [probing, setProbing] = useState(false)
  const [probeError, setProbeError] = useState('')

  const showReprobeButton = Boolean(
    canProbe &&
    state.sandboxDeclared &&
    sandbox &&
    sandbox.platform === 'linux' &&
    (sandbox.status === 'available' || sandbox.status === 'probe_failed'),
  )

  const handleReprobe = async () => {
    if (probing) return
    setProbing(true)
    setProbeError('')
    try {
      const next = await probeSandboxCapabilities()
      onProbed?.()
      if (next.available) {
        toast.success('本地沙盒隔离自检已通过，现可立即创建或使用沙盒智能体')
      } else {
        toast.warning(next.message || '本地沙盒隔离自检仍未通过，请按提示排查环境')
      }
    } catch (failure) {
      if (isGatewayAuthenticationError(failure)) {
        onAuthenticationRequired?.()
        return
      }
      const message = failure instanceof Error ? failure.message : '重新自检失败，请稍后重试。'
      setProbeError(message)
      toast.error(`重新自检失败：${message}`)
    } finally {
      setProbing(false)
    }
  }

  const statusBadge = (() => {
    if (state.phase === 'loading') return <Badge variant="secondary" className="text-[11px]">检查中</Badge>
    if (state.phase === 'error') return <Badge variant="warning" className="text-[11px]">状态未知</Badge>
    if (!state.sandboxDeclared || !sandbox) return <Badge variant="secondary" className="text-[11px]">未声明能力</Badge>
    if (sandbox.available) {
      return (
        <Badge variant="outline" className="gap-1 border-emerald-500/40 text-[11px] text-emerald-700 dark:text-emerald-400">
          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
          已就绪
        </Badge>
      )
    }
    if (sandbox.status === 'disabled') return <Badge variant="secondary" className="text-[11px]">已显式关闭</Badge>
    if (sandbox.status === 'platform_unsupported' || sandbox.status === 'arch_unsupported') {
      return <Badge variant="secondary" className="text-[11px]">平台不支持</Badge>
    }
    return <Badge variant="warning" className="text-[11px]">自检未通过</Badge>
  })()

  const limitRows = sandbox?.effectiveLimits ? buildLimitRows(sandbox.effectiveLimits) : []

  return (
    <section
      className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]"
      aria-labelledby="system-sandbox-heading"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Box className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <h2 id="system-sandbox-heading" className="text-[14px] font-semibold">本地沙盒</h2>
            {statusBadge}
          </div>
          <p className="text-[12px] leading-5 text-muted-foreground">
            按会话隔离且断网运行 Python 数据分析与报告生成；Linux x86_64 环境满足依赖时默认自动启用，无需额外开关。
          </p>
        </div>
        {showReprobeButton && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={probing}
            onClick={() => { void handleReprobe() }}
            className="gap-1.5"
          >
            {probing ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
            {probing ? '正在自检…' : '重新自检'}
          </Button>
        )}
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 rounded-lg border border-border/80 bg-secondary/30 px-3.5 py-3 text-[12px]">
        <dt className="text-muted-foreground">服务运行平台</dt>
        <dd className="font-mono text-foreground">
          {sandbox
            ? `${formatPlatformLabel(sandbox.platform)} (${sandbox.arch})`
            : state.platform
              ? formatPlatformLabel(state.platform)
              : '未知'}
        </dd>
        {sandbox?.runtime && (
          <>
            <dt className="text-muted-foreground">Python 版本</dt>
            <dd className="font-mono text-foreground">Python {sandbox.runtime.pythonVersion}</dd>
            <dt className="text-muted-foreground">预装分析库</dt>
            <dd>
              {sandbox.runtime.packages.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {sandbox.runtime.packages.map((pkg) => (
                    <Badge key={pkg} variant="outline" className="px-1.5 py-0 font-mono text-[11px] font-normal">
                      {pkg}
                    </Badge>
                  ))}
                </div>
              ) : (
                <span className="text-muted-foreground">未检测到常见数据分析库（安装后点击「重新自检」可刷新）</span>
              )}
            </dd>
          </>
        )}
        {sandbox?.checkedAt && (
          <>
            <dt className="text-muted-foreground">最近自检</dt>
            <dd className="text-muted-foreground">{new Date(sandbox.checkedAt).toLocaleString()}</dd>
          </>
        )}
      </dl>

      {!sandboxState.selectable && (
        <div
          role={sandboxState.kind === 'error' ? 'alert' : 'status'}
          className="space-y-1.5 rounded-lg border border-warning/30 bg-warning-muted/40 px-3.5 py-2.5 text-[12px] leading-5 text-warning"
        >
          <p className="flex items-start gap-2 font-medium">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{sandboxState.reason}</span>
          </p>
          {sandboxState.kind === 'unavailable' && sandbox?.status === 'probe_failed' && (
            <p className="pl-5 text-muted-foreground">{probeFailureHint(sandbox.reasonCode)}</p>
          )}
        </div>
      )}

      {probeError && (
        <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
          {probeError}
        </p>
      )}

      {limitRows.length > 0 && (
        <div className="space-y-2 border-t border-border pt-4">
          <h3 className="text-[12px] font-semibold text-foreground">当前默认 / 生效资源限额（只读）</h3>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-[12px] sm:grid-cols-2">
            {limitRows.map((row) => (
              <div key={row.label} className="flex flex-col gap-0.5 rounded-md bg-secondary/35 px-3 py-2">
                <dt className="text-[11px] text-muted-foreground">{row.label}</dt>
                <dd className="font-mono text-[12px] text-foreground">{row.value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-[11px] leading-5 text-muted-foreground">
            以上限额依据当前宿主机/容器资源自动推导（若 <code className="font-mono text-foreground">keiko.json</code> 已配置{' '}
            <code className="font-mono text-foreground">sandbox</code> 字段则展示生效值）；暂不支持在页面直接覆盖，如需调整或显式关闭请修改服务端{' '}
            <code className="font-mono text-foreground">keiko.json</code> 并重启 Gateway。
          </p>
        </div>
      )}
    </section>
  )
}
