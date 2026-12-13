import { useId, useState } from 'react'
import { Download, Loader2, Trash2, X } from 'lucide-react'
import type { BrowserDownloadSource, BrowserStateView, InstallManagedBrowserInput } from '@keiko/protocol/gateway'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * 内置托管浏览器（Chrome for Testing Stable）管理卡片。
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

  if (!install?.supported) return null

  const installing = install.status === 'downloading' || install.status === 'verifying' || install.status === 'extracting'
  const browserActive = ['starting', 'running', 'stopping'].includes(state.status)
  const installed = install.installedVersion !== null
  const needsUpgrade = Boolean(installed && install.targetVersion && install.installedVersion !== install.targetVersion)
  const effectiveSource: BrowserDownloadSource = installing ? install.source : (sourceOverride ?? install.source)
  const useChinaMirror = effectiveSource === 'china'
  const showConfirmUninstall = confirmUninstall && installed && !browserActive

  // 紧凑模式仅在尚未安装、正在安装或安装失败时显示，避免已安装就绪后与默认浏览器卡片重复。
  if (compact && installed && !installing && install.status !== 'failed') return null

  const phaseText = install.status === 'downloading'
    ? `正在下载内置 Chrome（${install.progress ?? 0}%）`
    : install.status === 'verifying'
      ? '正在校验安装包完整性（SHA-256）…'
      : install.status === 'extracting'
        ? '正在解压并初始化内置浏览器…'
        : ''

  const progressText = install.status === 'downloading'
    && install.downloadedBytes !== null
    && install.totalBytes !== null
    ? `${formatMiB(install.downloadedBytes)} / ${formatMiB(install.totalBytes)}`
    : null

  return (
    <div className={`w-full rounded-xl border border-border bg-card p-4 text-left ${compact ? 'max-w-md space-y-3' : 'space-y-4'}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-xs font-semibold text-foreground">内置 Chrome（稳定版托管）</p>
            {installed && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">已安装 {install.installedVersion}</Badge>}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {installed
              ? '由 Keiko 独立托管在数据目录，不依赖宿主机预装浏览器，卸载时保留登录态 Profile。'
              : `无需在宿主机手动安装 Chrome，由 Gateway 直接下载独立稳定版${install.targetVersion ? `（${install.targetVersion}）` : ''}${install.targetBytes ? `，约 ${formatMiB(install.targetBytes)}` : ''}。`}
          </p>
        </div>
      </div>

      {(!installed || needsUpgrade || installing || install.status === 'failed') && (
        install.customSourceConfigured ? (
          <p className="text-[11px] text-muted-foreground">
            当前 Gateway 已配置自定义下载镜像源（browser.downloadBaseUrl）。
          </p>
        ) : (
          <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
            <div className="min-w-0">
              <p id={switchId} className="text-xs font-medium text-foreground">使用国内镜像源</p>
              <p id={`${switchId}-desc`} className="mt-0.5 text-[11px] text-muted-foreground">
                {useChinaMirror ? '已开启：优先从国内镜像加速下载' : '已关闭：从 Google 官方源下载'}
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
          内置浏览器安装失败（{install.errorCode ?? 'BROWSER_INSTALL_FAILED'}）。
          {!install.customSourceConfigured && (useChinaMirror
            ? ' 请检查 Gateway 主机网络，或关闭「使用国内镜像源」后重试。'
            : ' 请检查 Gateway 主机网络，或开启「使用国内镜像源」后重试。')}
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
            {(!installed || needsUpgrade || install.status === 'failed') && (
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
                  {install.status === 'failed'
                    ? '重试安装'
                    : needsUpgrade
                      ? `更新至 ${install.targetVersion}`
                      : '安装内置 Chrome'}
                </Button>
              ) : (
                <p className="text-[11px] text-muted-foreground">需要浏览器操作权限才能安装内置浏览器。</p>
              )
            )}
            {!compact && installed && canOperate && onUninstall && (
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
                  <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />卸载内置浏览器
                </Button>
              )
            )}
          </>
        )}
      </div>
    </div>
  )
}
