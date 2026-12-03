import { useEffect, useState } from 'react'
import { identifyKeikoDistributionSource } from '@keiko/protocol/gateway'
import type { KeikoDistributionSourceId, KeikoUpdateChannel } from '@keiko/protocol/gateway'
import { AlertCircle, ArrowUpCircle, CheckCircle2, Loader2, RefreshCw, Settings2 } from 'lucide-react'
import { isGatewayAuthenticationError } from '../../models/gateway/api.js'
import { getVersionConflictMessage, isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { checkSystemUpdates, isSystemUpdateSkipped, refreshSystemUpdates, saveSystemUpdateChannel,
  saveSystemUpdateSource, skipSystemUpdate, submitSystemUpdate } from '../../models/gateway/system-updates.js'
import { useSystemUpdates } from '../useSystemUpdates.js'
import { Button } from '../../ui/button.js'
import { EmptyState } from '../../ui/empty-state.js'
import { ThemeModeSelector } from '../../ui/ThemeToggle.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import { SystemUpdateProgress } from './SystemUpdateProgress.js'
import { SystemReleaseNotes } from './SystemReleaseNotes.js'

const channels: { value: KeikoUpdateChannel; label: string; description: string }[] = [
  { value: 'stable', label: '稳定版', description: '正式发布版本，适合日常使用。' },
  { value: 'beta', label: 'Beta', description: '预发布版本，可提前体验即将发布的功能。' },
  { value: 'alpha', label: 'Alpha', description: '早期预览版本，功能和稳定性仍在完善。' },
]
const sources: { value: KeikoDistributionSourceId; label: string; description: string }[] = [
  { value: 'github', label: 'GitHub（官方源）', description: '从 GitHub Releases 检查与下载完整安装包，适合海外或已配置代理的网络环境。' },
  { value: 'newrankcn', label: 'Newrank（国内镜像）', description: '从阿里云 OSS（niop-github-obj.newrank.cn）检查与下载完整安装包，适合国内网络环境。' },
]
const resultLabels = {
  update_available: '发现新版本', up_to_date: '已是最新版本', current_ahead: '当前版本高于该通道最新版本',
  manual_update: '当前安装由用户手动管理',
}

/** 按安装产品展示版本与更新状态；桌面只展示应用版本，离开页面不取消已提交的更新。 */
export function SystemSettingsView({ onAuthenticationRequired }: { onAuthenticationRequired: () => void }) {
  const state = useSystemUpdates()
  const { settings, result, status } = state
  const [loading, setLoading] = useState(!settings)
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void refreshSystemUpdates(controller.signal).catch((failure: Error) => {
      if (controller.signal.aborted) return
      setError(failure.message)
      if (isGatewayAuthenticationError(failure)) onAuthenticationRequired()
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [reload, onAuthenticationRequired])

  const perform = async (
    action: 'save-channel' | 'save-source' | 'check' | 'apply',
    value?: KeikoUpdateChannel | KeikoDistributionSourceId,
  ) => {
    if (state.saving || state.checking || state.submitting || status?.active) return
    if (action === 'apply' && !window.confirm(settings?.product === 'desktop'
      ? '将更新整个 Keiko 应用，并自动退出和重新打开。请确认没有未结束的任务。是否立即更新？'
      : '将更新 CLI 与 Gateway，并短暂停止服务。请确认没有未结束的任务。是否立即更新？')) return
    setError(''); setSavedNotice('')
    try {
      if (action === 'save-channel' && value) { await saveSystemUpdateChannel(value as KeikoUpdateChannel); setSavedNotice('更新通道已保存') }
      else if (action === 'save-source' && value) { await saveSystemUpdateSource(value as KeikoDistributionSourceId); setSavedNotice('更新源已保存') }
      else if (action === 'check') await checkSystemUpdates()
      else if (action === 'apply') await submitSystemUpdate()
    } catch (failure) {
      setError(isVersionConflictError(failure) ? '__CONFLICT__' : (failure as Error).message)
      if (isGatewayAuthenticationError(failure)) onAuthenticationRequired()
    }
  }

  if (loading) return <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />正在加载系统设置…
  </div>
  if (!settings) return <EmptyState className="flex-1" icon={Settings2} title="系统设置暂不可用" description={error}
    action={<Button type="button" variant="outline" onClick={() => setReload((value) => value + 1)}>重新加载</Button>} />

  const busy = state.checking || state.saving || state.submitting || Boolean(status?.active)
  const selected = channels.find((item) => item.value === settings.channel)
  const activeSourceId = settings.source ?? identifyKeikoDistributionSource(settings.registry)
  const selectedSource = sources.find((item) => item.value === activeSourceId)
  const resultSourceId = result ? (result.source ?? identifyKeikoDistributionSource(result.registry)) : undefined
  const resultSourceLabel = sources.find((item) => item.value === resultSourceId)?.label ?? result?.registry
  const ResultIcon = result?.status === 'update_available' ? ArrowUpCircle : CheckCircle2
  const operation = status?.operation
  const desktop = settings.product === 'desktop'
  const previousDesktopFailure = desktop && status?.active === false && operation?.candidate?.manifest.kind === 'desktop' &&
    (operation.state === 'failed' || operation.state === 'interrupted') && operation.targetVersion === settings.currentVersion
  const skipped = isSystemUpdateSkipped()
  const failure = error || state.error
  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="border-b border-border px-6 py-4">
        <h1 className="text-[15px] font-semibold">系统设置</h1>
        <p className="mt-1 text-[12px] text-muted-foreground">{desktop ? '管理更新通道，检查和更新 Keiko 桌面应用。' : '管理更新通道，检查和更新当前连接的 Gateway。'}</p>
      </div>
      <div className="mx-auto w-full max-w-3xl space-y-5 p-6">
        <section className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]" aria-labelledby="system-appearance-heading">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 id="system-appearance-heading" className="text-[14px] font-semibold">外观与主题</h2>
              <p className="mt-1 text-[12px] text-muted-foreground">切换 Keiko 冰川白昼、深海暗黑，或自动跟随系统明暗。</p>
            </div>
            <ThemeModeSelector />
          </div>
        </section>
        <section className="space-y-5 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]" aria-labelledby="system-update-heading">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="system-update-heading" className="text-[14px] font-semibold">版本与更新</h2>
            <Button type="button" className="gap-2" disabled={busy} onClick={() => { void perform('check') }}>
              {state.checking ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-4 w-4" aria-hidden="true" />}
              {state.checking ? '正在检查…' : '检查更新'}
            </Button>
          </div>
          <p className="text-[12px] text-muted-foreground">当前{desktop ? '应用' : 'Gateway'}版本：<span className="font-mono">{settings.currentVersion}</span></p>
          <div className="space-y-4 border-t border-border pt-5">
            {settings.sourceType !== 'npm' && (
              <div className="space-y-2">
                <label htmlFor="system-update-source" className="block text-[13px] font-medium">更新源</label>
                <select id="system-update-source" value={selectedSource ? selectedSource.value : '__custom__'} disabled={busy}
                  aria-describedby="system-source-description"
                  onChange={(event) => {
                    const next = event.target.value
                    if (next === 'github' || next === 'newrankcn') { void perform('save-source', next) }
                  }}
                  className="h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] disabled:opacity-50">
                  {!selectedSource && <option value="__custom__">自定义源：{settings.registry}</option>}
                  {sources.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                </select>
                <p id="system-source-description" className="text-[12px] text-muted-foreground">
                  {selectedSource?.description ?? '当前由自定义镜像地址提供更新，可保留现状或切换回官方预置更新源。'}</p>
              </div>
            )}
            <div className="space-y-2">
              <label htmlFor="system-update-channel" className="block text-[13px] font-medium">更新通道</label>
              <select id="system-update-channel" value={settings.channel} disabled={busy}
                aria-describedby="system-channel-description"
                onChange={(event) => { void perform('save-channel', event.target.value as KeikoUpdateChannel) }}
                className="h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] disabled:opacity-50">
                {!selected && <option value={settings.channel}>自定义通道：{settings.channel}</option>}
                {channels.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
              <p id="system-channel-description" className="text-[12px] text-muted-foreground">
                {selected?.description ?? '这是 CLI 保存的自定义通道，可继续检查，或切换为稳定版、Beta、Alpha。'}</p>
              <p className="text-[12px] text-muted-foreground">选择后立即保存；{settings.product === 'desktop' ? '应用整体更新' : '受管完整服务包的后续更新'}使用此配置。</p>
              <div className="min-h-4 text-[12px] text-muted-foreground" role="status" aria-live="polite">
                {state.saving ? '正在保存设置…' : savedNotice}</div>
            </div>
          </div>
          {failure === '__CONFLICT__'
            ? <VersionConflictBanner
              message={getVersionConflictMessage('系统更新偏好')}
              disabled={busy}
              onRefresh={async () => {
                setError('')
                await refreshSystemUpdates()
              }}
            />
            : failure && <div className="flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-[13px] text-destructive" role="alert">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /><span>{failure}</span></div>}
          {result && <div className="space-y-3 rounded-md border border-border bg-secondary/40 p-4" role="status" aria-live="polite">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <ResultIcon className="h-4 w-4 text-primary" aria-hidden="true" />{resultLabels[result.status]}
              {skipped && <span className="text-[12px] font-normal text-muted-foreground">已跳过主动提醒</span>}
            </div>
            <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 text-[12px]">
              <dt className="text-muted-foreground">检查源</dt><dd>{resultSourceLabel}</dd>
              <dt className="text-muted-foreground">检查通道</dt><dd>{channels.find((item) => item.value === result.channel)?.label ?? result.channel}</dd>
              {(result.status !== 'manual_update' || result.sourceType === 'legacy-oss') &&
                (result.product !== 'desktop' || result.latestVersion !== result.currentVersion) && <><dt className="text-muted-foreground">通道最新版本</dt><dd className="font-mono">{result.latestVersion}</dd></>}
              {result.publishedAt && <><dt className="text-muted-foreground">发布时间</dt><dd>{new Date(result.publishedAt).toLocaleString()}</dd></>}
              <dt className="text-muted-foreground">最近检查</dt><dd>{new Date(result.checkedAt).toLocaleString()}</dd>
            </dl>
            {result.reason && <p className="text-[12px] text-muted-foreground">{result.reason}</p>}
            <SystemReleaseNotes release={result.releaseNotes} />
            {result.status === 'update_available' && <div className="space-y-3 border-t border-border pt-3">
              <div className="flex flex-wrap gap-2">
                <Button type="button" disabled={busy || !status?.supported} onClick={() => { void perform('apply') }}>
                  {state.submitting ? '正在提交…' : '立即更新'}</Button>
                <Button type="button" variant="outline" disabled={busy || skipped} onClick={skipSystemUpdate}>跳过此版本</Button>
              </div>
              {status && !status.supported && <p className="text-[12px] text-muted-foreground">{status.reason}</p>}
              {result.product !== 'desktop' && <><p className="text-[12px] text-muted-foreground">也可在 Gateway 所在设备的终端执行：</p>
              <code className="block overflow-x-auto rounded bg-background px-3 py-2 text-[12px]">
                {resultSourceId === 'newrankcn' ? `keiko update --source newrankcn --channel ${result.channel}` : `keiko update --channel ${result.channel}`}
              </code></>}
            </div>}
          </div>}
          {(operation || state.connectionLost) && <div className="space-y-2 rounded-md border border-border p-4 text-[12px]" role="status" aria-live="polite">
            <p className="flex items-center gap-2 font-medium">
              {status?.active && operation?.state === 'running' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {state.connectionLost ? desktop ? '正在等待应用重新打开，暂时无法确认更新结果' : '正在等待服务恢复，暂时无法确认更新结果' : status?.active && operation?.state !== 'running' ? '更新尚未提交，等待恢复' : status?.active ? '正在更新…' :
                operation?.state === 'succeeded' ? '最近一次更新成功' : operation?.state === 'interrupted' ? '最近一次更新中断，请确认实际版本' : '最近一次更新失败'}
            </p>
            {operation && <p className="text-muted-foreground">开始时间：<time dateTime={operation.startedAt}>{new Date(operation.startedAt).toLocaleString()}</time>；目标版本：<span className="font-mono">{operation.targetVersion}</span></p>}
            {previousDesktopFailure && <p className="text-muted-foreground">当前应用已运行 {settings.currentVersion}，这条提示是此前更新操作的失败记录。</p>}
            {operation && <SystemUpdateProgress operation={operation} active={Boolean(status?.active && operation.state === 'running')} connectionLost={state.connectionLost} />}
            {operation?.error && <p className="break-words text-destructive">{operation.error.message}</p>}
            {operation?.result && <p className="text-muted-foreground">
              {operation.candidate?.manifest.kind === 'desktop' ? `应用版本：${operation.result.targetVersion ?? '未知'}` :
                `CLI：${operation.result.cliVersion ?? '未知'}；Gateway 运行版本：${operation.result.gateway.runningVersion ?? '未知'}`}</p>}
            {operation && (operation.error || state.connectionLost) && <p className="text-muted-foreground">详细诊断位于 Gateway 设备的 runtime/update-runner/{operation.id}/update.log。</p>}
            {operation?.candidate?.manifest.kind === 'desktop' && operation.error && !previousDesktopFailure && <p className="text-muted-foreground">完整恢复入口保留在同一操作目录的 resume.sh（macOS）或 resume.ps1（Windows），须由原安装账号执行。</p>}
            <p className="text-muted-foreground">{desktop ? status?.active || state.connectionLost
              ? '关闭页面不会取消更新。更新完成后应用会自动重新打开。'
              : '更新记录在重启后保留，当前运行版本以上方显示为准。'
              : '关闭页面不会取消更新。候选运行前失败可恢复原服务；新版本运行后不会自动降级数据库或启动不兼容的旧程序。'}</p>
          </div>}
        </section>
        <div className="space-y-1.5 px-1 text-[12px] text-muted-foreground"><p>当前检查源</p><p className="break-all font-mono">{settings.registry}</p></div>
      </div>
    </div>
  )
}
