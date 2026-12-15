import { useId, useState } from 'react'
import { Download, Loader2, Trash2, X } from 'lucide-react'
import type { BrowserDownloadSource, BrowserStateView, InstallManagedBrowserInput } from '@keiko/protocol/gateway'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { isBrowserHostUnsupported } from './BrowserDiagnostics.js'

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * 浏览器一体安装卡片。步骤和总下载量由 Gateway 根据宿主环境决定。
 * 提供国内镜像开关、在线安装进度、取消安装与卸载操作，供右侧栏面板与浏览器设置页复用。
 */
export function BrowserInstallCard({
  state,
  canOperate,
  busy,
  compact = false,
  onInstall,
  onCancelInstall,
  onUninstall,
}: {
  state: BrowserStateView
  canOperate: boolean
  busy: boolean
  compact?: boolean
  onInstall: (input: InstallManagedBrowserInput) => void
  onCancelInstall: () => void
  onUninstall?: () => void
}) {
  const install = state.install
  const switchId = useId()
  const [sourceOverride, setSourceOverride] = useState<BrowserDownloadSource | null>(null)
  const [confirmUninstall, setConfirmUninstall] = useState(false)

  const managed = install.managed ?? (install.installedVersion !== null)
  const pending = !state.environment || isBrowserHostUnsupported(state.environment) ? []
    : install.pending ?? (install.supported && install.installedVersion !== install.targetVersion ? ['chrome'] : [])
  const installing = ['downloading', 'verifying', 'extracting'].includes(install.status)
  const browserActive = ['starting', 'running', 'stopping'].includes(state.status)
  const display = pending.includes('selkies')
  const chrome = pending.includes('chrome')
  const switching = chrome && install.installedVersion !== null
  const offerInstall = install.supported && pending.length > 0
  const effectiveSource: BrowserDownloadSource = installing ? install.source : (sourceOverride ?? install.source)
  const useChinaMirror = effectiveSource === 'china'
  const showConfirmUninstall = confirmUninstall && managed && !browserActive
  if (!installing && !offerInstall && (compact || !managed) && install.status !== 'failed') return null

  const component = install.component === 'selkies' ? '显示组件' : 'Chrome'
  const description = chrome && display ? '将安装 Chrome 和显示组件，包含 Wayland 和 H.264 编码。'
    : display ? '将复用已有浏览器，补齐显示组件。'
      : chrome ? '将安装 Google Chrome。' : '卸载时保留登录数据和系统已安装的程序。'
  const phaseText = install.status === 'downloading'
    ? `正在下载${component}（${install.progress ?? 0}%）`
    : install.status === 'verifying'
      ? `正在校验${component}…`
      : install.status === 'extracting' ? '正在解压浏览器…' : ''

  const progressText = install.status === 'downloading'
    && install.downloadedBytes !== null
    && install.totalBytes !== null
    ? `${formatMiB(install.downloadedBytes)} / ${formatMiB(install.totalBytes)}`
    : null

  return (
    <div className={`w-full rounded-xl border border-border bg-card p-4 text-left ${compact ? 'max-w-md space-y-3' : 'space-y-4'}`}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <p className="text-xs font-semibold text-foreground">Keiko 浏览器</p>
          {managed && !installing && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
            {offerInstall ? '待补齐' : install.installedVersion ? '内置 Chrome 已安装' : '显示组件已安装'}
          </Badge>}
        </div>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {description}
          {offerInstall && install.targetBytes ? ` 预计下载 ${formatMiB(install.targetBytes)}。` : ''}
        </p>
      </div>

      {(offerInstall || installing) && (
        install.customSourceConfigured ? (
          <p className="text-[11px] text-muted-foreground">使用 Gateway 配置的自定义镜像。</p>
        ) : (
          <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
            <div className="min-w-0">
              <p id={switchId} className="text-xs font-medium text-foreground">使用国内镜像源</p>
              <p id={`${switchId}-desc`} className="mt-0.5 text-[11px] text-muted-foreground">
                {useChinaMirror ? '从国内镜像下载所需组件。' : '从各组件的官方源下载。'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={useChinaMirror}
              aria-labelledby={switchId}
              aria-describedby={`${switchId}-desc`}
              disabled={!canOperate || busy || installing || browserActive}
              onClick={() => setSourceOverride(useChinaMirror ? 'global' : 'china')}
              className="inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-muted-foreground/40 px-0.5 transition-colors aria-checked:bg-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
            >
              <span
                aria-hidden="true"
                className={`size-4 rounded-full bg-background shadow-sm transition-transform motion-reduce:transition-none ${useChinaMirror ? 'translate-x-4' : ''}`}
              />
            </button>
          </div>
        )
      )}

      {installing && (
        <div className="space-y-2" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-1.5 font-medium text-foreground">
              <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
              {phaseText}
            </span>
            {progressText && <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{progressText}</span>}
          </div>
          <div
            role="progressbar"
            aria-label="内置浏览器安装进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={install.progress ?? undefined}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className={`h-full rounded-full bg-primary transition-all duration-300 ${install.progress === null ? 'w-full animate-pulse' : ''}`}
              style={install.progress !== null ? { width: `${Math.max(0, Math.min(100, install.progress))}%` } : undefined}
            />
          </div>
        </div>
      )}

      {install.status === 'failed' && (
        <p role="alert" className="text-xs text-destructive">
          {component}安装失败（{install.errorCode ?? 'BROWSER_INSTALL_FAILED'}）。
          {install.component === 'selkies'
            ? ' 请检查显示组件下载源是否可用，重试会保留已安装的浏览器。'
            : ' 请检查下载源和宿主机解压工具。'}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {installing ? (
          canOperate && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancelInstall}>
              <X className="mr-1.5 size-3.5" aria-hidden="true" />取消安装
            </Button>
          )
        ) : (
          <>
            {offerInstall && (
              canOperate ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || browserActive}
                  onClick={() => {
                    setSourceOverride(null)
                    onInstall({ source: effectiveSource })
                  }}
                >
                  <Download className="mr-1.5 size-3.5" aria-hidden="true" />
                  {install.status === 'failed' ? '重试安装'
                    : switching ? `切换至 ${install.targetVersion}`
                      : managed || !chrome ? '补齐浏览器组件' : '安装浏览器'}
                </Button>
              ) : (
                <p className="text-[11px] text-muted-foreground">需要浏览器操作权限才能安装内置浏览器。</p>
              )
            )}
            {!compact && managed && canOperate && onUninstall && (
              showConfirmUninstall ? (
                <>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={busy || browserActive}
                    onClick={() => {
                      setConfirmUninstall(false)
                      onUninstall()
                    }}
                  >
                    确认卸载
                  </Button>
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirmUninstall(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || browserActive}
                  onClick={() => setConfirmUninstall(true)}
                >
                  <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />卸载浏览器组件
                </Button>
              )
            )}
          </>
        )}
      </div>
    </div>
  )
}
