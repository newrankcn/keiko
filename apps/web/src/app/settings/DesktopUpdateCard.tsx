import { useEffect, useState } from 'react'
import { AlertCircle, ArrowUpCircle, CheckCircle2, Download, ExternalLink, Loader2, RefreshCw } from 'lucide-react'
import type {
  KeikoDesktopCloseBehavior,
  KeikoDesktopPreferences,
  KeikoDistributionSourceId,
  KeikoUpdateChannel,
} from '@keiko/protocol/gateway'
import { getDesktopBridge, useDesktopUpdateState } from '../../models/desktop/bridge.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'

const sources: ReadonlyArray<{ value: KeikoDistributionSourceId; label: string; description: string }> = [
  { value: 'github', label: 'GitHub Releases（官方默认）', description: '全球默认源，直接从 GitHub Releases 检查与获取桌面更新。' },
  { value: 'newrankcn', label: '阿里云 OSS 镜像（国内推荐）', description: '由 Newrank 维护的国内镜像，加速桌面更新检查与下载。' },
]

const channels: ReadonlyArray<{ value: KeikoUpdateChannel; label: string; description: string }> = [
  { value: 'stable', label: '稳定版', description: '推荐日常使用，仅获取正式发布版本。' },
  { value: 'beta', label: 'Beta 测试版', description: '提前体验即将发布的候选功能。' },
  { value: 'alpha', label: 'Alpha 预览版', description: '获取最新开发预览版本。' },
]

/** 桌面应用更新能力来自主进程的候选状态，不用系统证书状态决定是否允许安装。 */
export function DesktopUpdateCard({ headingId }: { headingId: string }) {
  const bridge = getDesktopBridge()
  const updateState = useDesktopUpdateState()
  const [preferences, setPreferences] = useState<KeikoDesktopPreferences | null>(null)
  const [savingPref, setSavingPref] = useState(false)
  const [shortcutDraft, setShortcutDraft] = useState('')
  const [proxyDraft, setProxyDraft] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!bridge) return
    let active = true
    void bridge.window.getPreferences().then((prefs) => {
      if (!active) return
      setPreferences(prefs)
      setShortcutDraft(prefs.globalShortcut)
      setProxyDraft(prefs.proxyUrl)
    }).catch(() => undefined)
    return () => { active = false }
  }, [bridge])

  if (!bridge) return null

  const installing = updateState?.status === 'installing'
  const busy = updateState?.status === 'checking' || updateState?.status === 'downloading' || installing
  // 允许连接旧版桌面主进程时仍展示其已有更新入口。
  const installMode = updateState?.installMode ?? (bridge.signingMode === 'signed' ? 'native' : 'manual')

  const savePreferences = async (patch: Partial<KeikoDesktopPreferences>, feedback: string) => {
    setSavingPref(true)
    setError('')
    setNotice('')
    try {
      const updated = await bridge.window.updatePreferences(patch)
      setPreferences(updated)
      setShortcutDraft(updated.globalShortcut)
      setProxyDraft(updated.proxyUrl)
      setNotice(feedback)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存桌面偏好失败。')
    } finally {
      setSavingPref(false)
    }
  }

  return (
    <>
      <section className="space-y-5 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]" aria-labelledby={headingId}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 id={headingId} className="scroll-mt-4 text-[14px] font-semibold">桌面应用版本与更新</h2>
            <Badge variant="secondary" className="text-[11px]">
              {bridge.environment === 'development' ? '开发模式' : installMode === 'manual' ? '手动安装' : '支持应用内更新'}
            </Badge>
          </div>
          <Button
            type="button"
            className="gap-2"
            disabled={busy || bridge.environment === 'development'}
            onClick={() => { setError(''); void bridge.updater.checkForUpdates() }}
          >
            {updateState?.status === 'checking'
              ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              : <RefreshCw className="h-4 w-4" aria-hidden="true" />}
            {updateState?.status === 'checking' ? '正在检查…' : '检查更新'}
          </Button>
        </div>

        <p className="text-[12px] text-muted-foreground">
          当前桌面应用版本：<span className="font-mono">{bridge.appVersion}</span>
          {bridge.environment === 'development' && '（本地开发版不执行远端覆盖更新）'}
        </p>

        {updateState && (
          <div className="space-y-4 border-t border-border pt-5">
            <div className="space-y-2">
              <label htmlFor="desktop-update-source" className="block text-[13px] font-medium">更新源</label>
              <select
                id="desktop-update-source"
                value={updateState.source}
                disabled={busy}
                onChange={(event) => {
                  const next = event.target.value as KeikoDistributionSourceId
                  void bridge.updater.setFeedConfig({ source: next })
                }}
                className="h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] disabled:opacity-50"
              >
                {sources.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
              <p className="text-[12px] text-muted-foreground">
                {sources.find((item) => item.value === updateState.source)?.description}
              </p>
            </div>

            <div className="space-y-2">
              <label htmlFor="desktop-update-channel" className="block text-[13px] font-medium">更新通道</label>
              <select
                id="desktop-update-channel"
                value={updateState.channel}
                disabled={busy}
                onChange={(event) => {
                  const next = event.target.value as KeikoUpdateChannel
                  void bridge.updater.setFeedConfig({ channel: next })
                }}
                className="h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] disabled:opacity-50"
              >
                {channels.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
              <p className="text-[12px] text-muted-foreground">
                {channels.find((item) => item.value === updateState.channel)?.description}
              </p>
            </div>

            {(updateState.error || error) && (
              <div className="flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-[13px] text-destructive" role="alert">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0 space-y-2">
                  <p className="break-words">{error || updateState.error}</p>
                  {updateState.error && !busy && !(updateState.status === 'available' && installMode === 'manual') && (
                    <Button type="button" variant="outline" size="sm" onClick={() => { void bridge.updater.openDownloadPage() }}>
                      手动下载安装包
                    </Button>
                  )}
                </div>
              </div>
            )}

            {updateState.status === 'not-available' && (
              <div className="flex items-center gap-2 rounded-md border border-border bg-secondary/40 p-3.5 text-[13px]">
                <CheckCircle2 className="h-4 w-4 text-primary" aria-hidden="true" />
                <span>当前已是最新版本（v{updateState.currentVersion}）</span>
              </div>
            )}

            {(updateState.status === 'available' || updateState.status === 'downloading' || updateState.status === 'downloaded' || installing) && (
              <div className="space-y-3 rounded-md border border-border bg-secondary/40 p-4">
                <div className="flex items-center gap-2 text-[13px] font-medium" role="status">
                  {installing
                    ? <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                    : <ArrowUpCircle className="h-4 w-4 text-primary" aria-hidden="true" />}
                  <span>
                    {installing
                      ? `正在准备安装 v${updateState.latestVersion ?? ''}…`
                      : updateState.status === 'downloaded'
                        ? `新版本 v${updateState.latestVersion ?? ''} 已下载就绪`
                        : updateState.status === 'downloading'
                          ? `正在下载 v${updateState.latestVersion ?? ''}（${updateState.progressPercent ?? 0}%）`
                          : `发现新版本 v${updateState.latestVersion ?? ''}`}
                  </span>
                </div>
                {updateState.releaseNotes && (
                  <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded border border-border bg-background p-3 text-[12px] leading-5 text-muted-foreground">
                    {updateState.releaseNotes}
                  </pre>
                )}
                {updateState.status === 'downloading' && (
                  <div className="h-2 w-full overflow-hidden rounded-full bg-border">
                    <div
                      className="h-full bg-primary transition-all"
                      style={{ width: `${updateState.progressPercent ?? 0}%` }}
                    />
                  </div>
                )}
                {!installing && (
                  <div className="flex flex-wrap gap-2">
                    {installMode === 'manual' ? (
                      <Button type="button" className="gap-1.5" onClick={() => { void bridge.updater.openDownloadPage() }}>
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                        手动下载安装包
                      </Button>
                    ) : updateState.status === 'downloaded' ? (
                      <Button type="button" onClick={() => { void bridge.updater.quitAndInstall() }}>
                        重启安装
                      </Button>
                    ) : (
                      <Button type="button" className="gap-1.5" disabled={busy} onClick={() => { void bridge.updater.downloadUpdate() }}>
                        <Download className="h-4 w-4" aria-hidden="true" />
                        {updateState.status === 'downloading' ? '下载中…' : '下载更新'}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {preferences && (
        <section className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]">
          <h2 className="text-[14px] font-semibold">桌面客户端偏好</h2>

          <div className="space-y-2">
            <label htmlFor="desktop-close-behavior" className="block text-[13px] font-medium">关闭主窗口时</label>
            <select
              id="desktop-close-behavior"
              value={preferences.closeBehavior}
              disabled={savingPref}
              onChange={(event) => {
                void savePreferences({ closeBehavior: event.target.value as KeikoDesktopCloseBehavior }, '已保存窗口关闭行为。')
              }}
              className="h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] disabled:opacity-50"
            >
              <option value="tray">销毁窗口释放内存，托盘保活后台服务（推荐）</option>
              <option value="quit">直接安全退出 Keiko 与后台服务</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-border pt-4">
            <div>
              <p className="text-[13px] font-medium">开机自动启动</p>
              <p className="text-[12px] text-muted-foreground">登录操作系统时自动拉起 Keiko Desktop（仅正式安装包生效）。</p>
            </div>
            <input
              type="checkbox"
              checked={preferences.launchAtLogin}
              disabled={savingPref || bridge.environment === 'development'}
              onChange={(event) => {
                void savePreferences({ launchAtLogin: event.target.checked }, '已更新开机自启设置。')
              }}
              className="h-4 w-4 accent-primary"
            />
          </div>

          <div className="space-y-2 border-t border-border pt-4">
            <label htmlFor="desktop-global-shortcut" className="block text-[13px] font-medium">全局唤起快捷键（可选）</label>
            <div className="flex gap-2">
              <input
                id="desktop-global-shortcut"
                type="text"
                value={shortcutDraft}
                placeholder="例如 CommandOrControl+Shift+K（留空禁用）"
                onChange={(event) => setShortcutDraft(event.target.value)}
                className="h-9 flex-1 rounded-md border border-input bg-background px-3 font-mono text-[12px]"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={savingPref}
                onClick={() => { void savePreferences({ globalShortcut: shortcutDraft }, '已更新全局快捷键。') }}
              >
                保存
              </Button>
            </div>
          </div>

          <div className="space-y-2 border-t border-border pt-4">
            <label htmlFor="desktop-proxy-url" className="block text-[13px] font-medium">网络代理地址（重启后生效）</label>
            <div className="flex gap-2">
              <input
                id="desktop-proxy-url"
                type="text"
                value={proxyDraft}
                placeholder="例如 http://127.0.0.1:7890（含认证将用系统钥匙串加密保存）"
                onChange={(event) => setProxyDraft(event.target.value)}
                className="h-9 flex-1 rounded-md border border-input bg-background px-3 font-mono text-[12px]"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={savingPref}
                onClick={() => { void savePreferences({ proxyUrl: proxyDraft }, '已保存代理配置，重启应用后生效。') }}
              >
                保存
              </Button>
            </div>
          </div>

          {notice && <p className="text-[12px] text-muted-foreground" role="status">{notice}</p>}
        </section>
      )}
    </>
  )
}
