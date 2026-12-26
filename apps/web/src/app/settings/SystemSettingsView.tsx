import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { identifyKeikoDistributionSource } from '@keiko/protocol/gateway'
import type { KeikoDistributionSourceId, KeikoUpdateChannel } from '@keiko/protocol/gateway'
import { AlertCircle, ArrowUpCircle, CheckCircle2, KeyRound, Loader2, RefreshCw, Settings2, ShieldAlert, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { authStore } from '../../models/auth/auth-store.js'
import { useAuth } from '../../features/auth/usePermission.js'
import { disableGatewayTokenWebLogin, getAuthMode, isGatewayAuthenticationError } from '../../models/gateway/api.js'
import { getVersionConflictMessage, isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { checkSystemUpdates, isSystemUpdateSkipped, refreshSystemUpdates, saveSystemUpdateChannel,
  saveSystemUpdateSource, skipSystemUpdate, submitSystemUpdate } from '../../models/gateway/system-updates.js'
import { useSystemUpdates } from '../useSystemUpdates.js'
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
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import { GatewayAccessCard } from './GatewayAccessCard.js'
import { GatewayRestartCard } from './GatewayRestartCard.js'
import { SYSTEM_UPDATE_HEADING_ID } from './settings-routes.js'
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

const EMERGENCY_TOKEN_RECOVERY_SNIPPET = `{
  "version": 1,
  "gateway": {
    "auth": {
      "allowGatewayTokenWebLogin": true
    }
  }
}`

/** 管理网络、认证与服务维护；离开页面不会取消已提交的重启或更新。 */
export function SystemSettingsView({
  onAuthenticationRequired,
  onOpenUserSettings,
  onRefreshAgents,
}: {
  onAuthenticationRequired: () => void
  onOpenUserSettings?: () => void
  onRefreshAgents: () => void
}) {
  const { authMode, principal, isAdmin } = useAuth()
  const state = useSystemUpdates()
  const { settings, result, status } = state
  const [loading, setLoading] = useState(!settings)
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')
  const [reload, setReload] = useState(0)
  const refreshAfterRestart = useCallback(() => {
    setError('')
    onRefreshAgents()
    setReload((value) => value + 1)
  }, [onRefreshAgents])
  const [disableDialogOpen, setDisableDialogOpen] = useState(false)
  const [disablingTokenLogin, setDisablingTokenLogin] = useState(false)
  const [authSecurityError, setAuthSecurityError] = useState('')
  const [updateConfirmOpen, setUpdateConfirmOpen] = useState(false)
  const [refreshingActiveWork, setRefreshingActiveWork] = useState(false)
  const { hash, key } = useLocation()
  const updateHeading = useRef<HTMLHeadingElement>(null)
  const hasUpdateSection = !loading && Boolean(settings)

  useEffect(() => {
    // 详情可能在懒加载及请求之后才挂载，定位一次，不随状态轮询反复抢占焦点。
    if (!hasUpdateSection || hash !== `#${SYSTEM_UPDATE_HEADING_ID}`) return
    updateHeading.current?.focus({ preventScroll: true })
    updateHeading.current?.scrollIntoView({ block: 'start' })
  }, [hash, key, hasUpdateSection])

  useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      refreshSystemUpdates(controller.signal),
      getAuthMode(controller.signal)
        .then((mode) => { if (!controller.signal.aborted) authStore.getState().setAuthMode(mode) })
        .catch(() => undefined),
    ]).catch((failure: Error) => {
      if (controller.signal.aborted) return
      setError(failure.message)
      if (isGatewayAuthenticationError(failure)) onAuthenticationRequired()
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [reload, onAuthenticationRequired])

  const handleConfirmDisableTokenWebLogin = async () => {
    if (disablingTokenLogin) return
    setDisablingTokenLogin(true)
    setAuthSecurityError('')
    const loggedInWithToken = principal?.kind === 'gateway-token'
    try {
      const nextMode = await disableGatewayTokenWebLogin()
      authStore.getState().setAuthMode(nextMode)
      setDisableDialogOpen(false)
      if (loggedInWithToken) {
        toast.success('已关闭 Web 端 Gateway Token 登录，请使用管理员账号密码重新登录')
        onAuthenticationRequired()
      } else {
        toast.success('已关闭 Web 端 Gateway Token 登录并写入 keiko.json')
      }
    } catch (failure) {
      if (isGatewayAuthenticationError(failure)) {
        setDisableDialogOpen(false)
        onAuthenticationRequired()
      } else {
        setAuthSecurityError(failure instanceof Error ? failure.message : '关闭 Web 端 Token 登录失败，请稍后重试。')
      }
    } finally {
      setDisablingTokenLogin(false)
    }
  }

  const openUpdateConfirm = async () => {
    if (state.saving || state.checking || state.submitting || status?.active || refreshingActiveWork) return
    setRefreshingActiveWork(true)
    setError('')
    try {
      await refreshSystemUpdates()
      setUpdateConfirmOpen(true)
    } catch (failure) {
      setError((failure as Error).message)
      if (isGatewayAuthenticationError(failure)) onAuthenticationRequired()
    } finally {
      setRefreshingActiveWork(false)
    }
  }

  const perform = async (
    action: 'save-channel' | 'save-source' | 'check' | 'apply',
    value?: KeikoUpdateChannel | KeikoDistributionSourceId,
  ) => {
    if (state.saving || state.checking || state.submitting || status?.active) return
    setError(''); setSavedNotice('')
    try {
      if (action === 'save-channel' && value) { await saveSystemUpdateChannel(value as KeikoUpdateChannel); setSavedNotice('更新通道已保存') }
      else if (action === 'save-source' && value) { await saveSystemUpdateSource(value as KeikoDistributionSourceId); setSavedNotice('更新源已保存') }
      else if (action === 'check') await checkSystemUpdates()
      else if (action === 'apply') {
        setUpdateConfirmOpen(false)
        await submitSystemUpdate()
      }
    } catch (failure) {
      setError(isVersionConflictError(failure) ? '__CONFLICT__' : (failure as Error).message)
      if (isGatewayAuthenticationError(failure)) onAuthenticationRequired()
    }
  }

  if (loading) return <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />正在加载系统设置…
  </div>
  const networkAccess = <GatewayAccessCard key={reload} canEdit={isAdmin} onAuthenticationRequired={onAuthenticationRequired} />
  const restart = <GatewayRestartCard updating={state.submitting || Boolean(status?.active)}
    onAuthenticationRequired={onAuthenticationRequired} onRestarted={refreshAfterRestart} />
  if (!settings) return <div className="min-w-0 flex-1 overflow-y-auto">
    <div className="mx-auto w-full max-w-3xl space-y-5 p-6">
      {networkAccess}
      {restart}
      <EmptyState icon={Settings2} title="版本与更新暂不可用" description={error}
        action={<Button type="button" variant="outline" onClick={() => setReload((value) => value + 1)}>重新加载</Button>} />
    </div>
  </div>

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
        <p className="mt-1 text-[12px] text-muted-foreground">{desktop ? '管理网络访问、登录策略和 Keiko 桌面应用更新。' : '管理当前 Gateway 的网络访问、登录策略与版本更新。'}</p>
      </div>
      <div className="mx-auto w-full max-w-3xl space-y-5 p-6">
        <section className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]" aria-labelledby="system-auth-security-heading">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <h2 id="system-auth-security-heading" className="text-[14px] font-semibold">登录与认证安全</h2>
                {!authMode?.initialized ? (
                  <Badge variant="secondary" className="text-[11px]">单机 Token 模式</Badge>
                ) : authMode.allowGatewayTokenWebLogin ? (
                  <Badge variant="secondary" className="text-[11px]">Web Token 登录已开启</Badge>
                ) : (
                  <Badge variant="outline" className="gap-1 border-emerald-500/40 text-[11px] text-emerald-700 dark:text-emerald-400">
                    <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                    Web Token 登录已关闭
                  </Badge>
                )}
              </div>
              <p className="text-[12px] leading-5 text-muted-foreground">
                控制 Web 浏览器与非回环客户端是否允许使用 Gateway Token 登录；本机回环 CLI 与原生桌面宿主不受此限制。
              </p>
            </div>
            {!authMode?.initialized ? (
              onOpenUserSettings && (
                <Button type="button" variant="outline" size="sm" onClick={onOpenUserSettings}>
                  前往初始化管理员
                </Button>
              )
            ) : authMode.allowGatewayTokenWebLogin ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="gap-1.5"
                disabled={disablingTokenLogin}
                onClick={() => { setAuthSecurityError(''); setDisableDialogOpen(true) }}
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                关闭 Web 端 Token 登录
              </Button>
            ) : null}
          </div>

          {!authMode?.initialized ? (
            <p className="rounded-lg border border-border/80 bg-secondary/40 px-3.5 py-2.5 text-[12px] leading-5 text-muted-foreground">
              当前实例尚未创建内置用户，仍仅支持通过 Gateway Token 登录。请先在「用户管理」中创建首个管理员账号，之后可在此关闭 Web 端 Token 登录入口。
            </p>
          ) : authMode.allowGatewayTokenWebLogin ? (
            <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3.5 py-3 text-[12px] leading-5 text-muted-foreground">
              <p className="font-medium text-foreground">建议在团队共享或公网部署时关闭 Web 端 Gateway Token 登录</p>
              <p>
                关闭后将立即生效并写入 <code className="font-mono text-foreground">keiko.json</code>，Web 登录页将隐藏 Token 切换入口，仅允许使用用户名和密码登录。
                为防止误操作扩大暴露面，页面不提供重新开启按钮；应急场景下需由服务器管理员手动修改 <code className="font-mono text-foreground">keiko.json</code> 并重启 Gateway 恢复。
              </p>
            </div>
          ) : (
            <div className="space-y-2.5 rounded-lg border border-border/80 bg-secondary/40 px-3.5 py-3 text-[12px] leading-5 text-muted-foreground">
              <p className="font-medium text-foreground">已仅允许账号密码登录（应急恢复指引）</p>
              <p>
                页面不支持在线重新开启 Web 端 Token 登录。如遇所有管理员忘记密码等应急情况，请在 Gateway 所在主机编辑
                <code className="mx-1 font-mono text-foreground">&lt;dataRoot&gt;/keiko.json</code>，保留其他配置并将
                <code className="mx-1 font-mono text-foreground">gateway.auth.allowGatewayTokenWebLogin</code>
                改为 <code className="font-mono text-foreground">true</code>（或删除该字段），然后重启 Gateway（如 <code className="font-mono text-foreground">keiko gateway restart</code>）：
              </p>
              <pre className="overflow-x-auto rounded-md border border-border bg-background px-3 py-2 font-mono text-[11px] leading-5 text-foreground">
                {EMERGENCY_TOKEN_RECOVERY_SNIPPET}
              </pre>
            </div>
          )}
        </section>
        {networkAccess}
        {restart}
        <section className="space-y-5 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]" aria-labelledby={SYSTEM_UPDATE_HEADING_ID}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id={SYSTEM_UPDATE_HEADING_ID} ref={updateHeading} tabIndex={-1} className="scroll-mt-4 text-[14px] font-semibold">版本与更新</h2>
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
                <Button type="button" disabled={busy || refreshingActiveWork || !status?.supported} onClick={() => { void openUpdateConfirm() }}>
                  {state.submitting ? '正在提交…' : refreshingActiveWork ? '正在检查任务状态…' : '立即更新'}</Button>
                <Button type="button" variant="outline" disabled={busy || skipped} onClick={skipSystemUpdate}>跳过此版本</Button>
              </div>
              {status && !status.supported && <p className="text-[12px] text-muted-foreground">{status.reason}</p>}
              {result.product !== 'desktop' && <><p className="text-[12px] text-muted-foreground">也可在 Gateway 所在设备的终端执行：</p>
              <code className="block overflow-x-auto rounded bg-background px-3 py-2 text-[12px]">
                {resultSourceId === 'newrankcn' ? `keiko update --source newrankcn --channel ${result.channel}` : `keiko update --channel ${result.channel}`}
              </code></>}
            </div>}
          </div>}
          {(operation || status?.active || state.connectionLost) && <div className="space-y-2 rounded-md border border-border p-4 text-[12px]" role="status" aria-live="polite">
            <p className="flex items-center gap-2 font-medium">
              {status?.active && !state.connectionLost && <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />}
              {state.connectionLost ? desktop ? '正在等待应用重新打开，暂时无法确认更新结果' : '正在等待服务恢复，暂时无法确认更新结果' :
                status?.active ? !operation ? '正在等待更新状态' : operation.state === 'running' ? '正在更新…' : '正在收尾，等待更新进程退出' :
                operation?.state === 'succeeded' ? '最近一次更新成功' : operation?.state === 'interrupted' ? '最近一次更新中断，请确认实际版本' : '最近一次更新失败'}
            </p>
            {operation && <p className="text-muted-foreground">开始时间：<time dateTime={operation.startedAt}>{new Date(operation.startedAt).toLocaleString()}</time>；目标版本：<span className="font-mono">{operation.targetVersion}</span></p>}
            {previousDesktopFailure && <p className="text-muted-foreground">当前应用已运行 {settings.currentVersion}，这条提示是此前更新操作的失败记录。</p>}
            {operation && <SystemUpdateProgress operation={operation}
              desktop={operation.candidate ? operation.candidate.manifest.kind === 'desktop' : desktop}
              active={Boolean(status?.active && operation.state === 'running')} connectionLost={state.connectionLost} />}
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

      <Dialog open={updateConfirmOpen} onOpenChange={(open) => { if (!state.submitting) setUpdateConfirmOpen(open) }}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ArrowUpCircle className="h-4 w-4 text-primary" aria-hidden="true" />
              {desktop ? `确认更新到 ${result?.latestVersion ?? ''}` : `确认更新 Gateway 到 ${result?.latestVersion ?? ''}`}
            </DialogTitle>
            <DialogDescription>
              {desktop
                ? '更新完成后应用会自动退出并重新打开。'
                : '更新过程会短暂停止并重启 Gateway 服务，页面将在新版本就绪后自动重连。'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-[13px] leading-6 text-muted-foreground">
            {status?.activeWork && status.activeWork.blockingJobs > 0 ? (
              <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-[12px] leading-5 text-destructive" role="alert">
                当前有 {status.activeWork.blockingJobs} 个删除智能体或清理会话任务正在执行，必须等待其完成后才能发起更新。
              </div>
            ) : status?.activeWork && (status.activeWork.resumableRuns > 0 || status.activeWork.queuedInputs > 0) ? (
              <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3.5 py-3 text-[12px] leading-5">
                <p className="font-medium text-foreground">检测到当前存在进行中的会话工作：</p>
                <ul className="list-disc space-y-1 pl-5">
                  {status.activeWork.resumableRuns > 0 && (
                    <li>
                      进行中的会话：<span className="font-medium text-foreground">{status.activeWork.resumableRuns}</span> 个
                      {status.activeWork.waitingRuns > 0 ? `（含 ${status.activeWork.waitingRuns} 个等待审批或提问回答）` : ''}
                    </li>
                  )}
                  {status.activeWork.sideEffectingTools > 0 && (
                    <li>
                      正在执行的命令、文件写入或脚本：<span className="font-medium text-foreground">{status.activeWork.sideEffectingTools}</span> 个
                    </li>
                  )}
                  {status.activeWork.queuedInputs > 0 && (
                    <li>
                      队列中待发送的消息：<span className="font-medium text-foreground">{status.activeWork.queuedInputs}</span> 条
                    </li>
                  )}
                </ul>
                <p>
                  更新会在后台下载新包的同时将进行中会话收敛到安全检查点并暂停，新版本启动后自动恢复；等待审批或提问的会话将原样保留。若个别长耗时命令或脚本超出等待窗口，重启后可核对状态并手动继续。
                </p>
              </div>
            ) : (
              <p className="text-[12px]">当前没有运行中的会话任务，可直接开始更新。</p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setUpdateConfirmOpen(false)} disabled={state.submitting}>
              取消
            </Button>
            <Button
              type="button"
              disabled={state.submitting || Boolean(status?.activeWork && status.activeWork.blockingJobs > 0)}
              onClick={() => { void perform('apply') }}
            >
              {state.submitting ? '正在提交…' : '确认立即更新'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disableDialogOpen} onOpenChange={(open) => { if (!disablingTokenLogin) setDisableDialogOpen(open) }}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-destructive" aria-hidden="true" />
              确认关闭 Web 端 Gateway Token 登录？
            </DialogTitle>
            <DialogDescription>
              关闭后立即生效并持久化至 keiko.json，所有 Web 浏览器及非回环连接将只能使用账号密码登录。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-[13px] leading-6 text-muted-foreground">
            <ul className="list-disc space-y-1 pl-5">
              <li>本机回环的 CLI 命令与原生桌面客户端不受影响。</li>
              <li>页面不提供重新开启入口；如需应急恢复，须在服务器修改 <code className="font-mono text-foreground">keiko.json</code> 中的 <code className="font-mono text-foreground">gateway.auth.allowGatewayTokenWebLogin</code> 为 <code className="font-mono text-foreground">true</code> 并重启 Gateway。</li>
            </ul>
            {principal?.kind === 'gateway-token' && (
              <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-[12px] leading-5 text-destructive" role="alert">
                当前标签页正通过 Gateway Token 登录，确认关闭后当前会话将立即失效并跳回账号密码登录页，请确认你已记住管理员用户名和密码。
              </div>
            )}
            {authSecurityError && (
              <p role="alert" className="text-xs text-destructive">{authSecurityError}</p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDisableDialogOpen(false)} disabled={disablingTokenLogin}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={disablingTokenLogin}
              onClick={() => { void handleConfirmDisableTokenWebLogin() }}
              className="gap-1.5"
            >
              {disablingTokenLogin && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              确认关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
