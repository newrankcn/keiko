import { useCallback, useEffect, useRef, useState } from 'react'
import { Copy, Ellipsis, ExternalLink, Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { parseOrcaModelId } from '@keiko/protocol/domain'
import type { OrcaFlowStart, OrcaStatus } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'
import { useGatewayCapabilities } from '../../models/gateway/capabilities-store.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../ui/dropdown-menu.js'

/** 仅作为列表选中键，不占用普通提供商 ID。 */
export const ORCA_PROVIDER = Symbol('Orca Token Plan')
const chargeNotice = '授权后，本实例中可发起对话的成员都能使用你的有效套餐，调用将扣除你的个人积分。已有会话和排队消息如仍能使用原套餐和模型，将沿用原选择。'

/** 只在原窗口内存中持有证明；离开设置页后停止轮询，公开回调不能单独换码。 */
export function useOrcaProvider(search: string) {
  const enabled = useGatewayCapabilities().orcaTokenPlan
  const [status, setStatus] = useState<OrcaStatus>()
  const [flow, setFlow] = useState<OrcaFlowStart>()
  const [pending, setPending] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const latest = useRef(0)
  const load = useCallback(async (signal?: AbortSignal, refreshError = '') => {
    const version = ++latest.current
    try {
      const result = await gatewayClient.getOrcaStatus(signal)
      if (!signal?.aborted && version === latest.current) { setStatus(result); setError(refreshError) }
    } catch (cause) {
      if (!signal?.aborted && version === latest.current) setError((cause as Error).message)
    }
  }, [])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [enabled, load])

  useEffect(() => {
    if (!enabled || !flow) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        let result = await gatewayClient.getOrcaFlow(flow.id, controller.signal)
        if (controller.signal.aborted) return
        if (result.status === 'received') {
          result = await gatewayClient.updateOrcaFlow(flow.id, 'complete', { proof: flow.proof })
        }
        if (controller.signal.aborted) return
        if (['waiting', 'received', 'exchanging'].includes(result.status)) {
          timer = setTimeout(poll, 1500)
          return
        }
        if (result.status === 'completed') toast.success('Orca 授权成功')
        else if (result.status === 'cancelled') toast.info('已取消授权')
        else toast.error(result.status === 'expired' ? '授权已过期，请重新发起' : '授权未完成，请重新发起')
      } catch (cause) {
        if (controller.signal.aborted) return
        toast.error((cause as Error).message)
      }
      setFlow(undefined)
      void load()
    }
    timer = setTimeout(poll, 1000)
    return () => { clearTimeout(timer); controller.abort() }
  }, [enabled, flow, load])

  // 列表与授权轮询只读本地摘要；刷新不锁住换号、解除授权，也不能覆盖它们的新状态。
  const refresh = useCallback(async () => {
    const version = ++latest.current
    setRefreshing(true)
    try {
      const result = await gatewayClient.syncOrcaPackages()
      if (version === latest.current) { setStatus(result); setError('') }
    } catch (cause) {
      if (version === latest.current) await load(undefined, (cause as Error).message)
    } finally { setRefreshing(false) }
  }, [load])

  const act = async (action: 'start' | 'cancel' | 'disconnect') => {
    if (pending) return
    setPending(true)
    latest.current++
    try {
      if (action === 'start') {
        const next = await gatewayClient.startOrcaOAuth()
        setFlow(next)
        window.open(next.authorizationUrl, '_blank', 'noopener,noreferrer')
      } else if (action === 'cancel') {
        if (flow) await gatewayClient.updateOrcaFlow(flow.id, 'cancel', { proof: flow.proof })
        setFlow(undefined)
        await load()
      } else {
        setStatus(await gatewayClient.disconnectOrca())
        setError('')
        toast.success('已解除本实例的授权')
      }
    } catch (cause) {
      toast.error((cause as Error).message)
      void load()
    } finally { setPending(false) }
  }
  const q = search.trim().toLowerCase()
  const matches = enabled && ('orca token plan 套餐'.includes(q) || status?.packages.some((pkg) =>
    [pkg.name, pkg.packageId, ...pkg.models.flatMap((model) => [model.name, parseOrcaModelId(model.modelId)?.modelId ?? ''])]
      .some((value) => value.toLowerCase().includes(q))))
  const label = flow || status?.authorizing ? '等待授权' : !status ? (error ? '读取失败' : '正在读取…')
    : status.authorization === 'reauthorize' ? '需重新授权' : status.authorization === 'disconnected' ? '未授权'
      : status.syncFailed ? '已授权 · 同步失败' : `已授权 · ${status.packages.length} 个套餐`
  return { enabled, status, flow, label, matches, error, pending, act, load, refresh, refreshing }
}

/** 套餐与模型均只读。个人积分属于授权人，在各套餐之上只显示一次。 */
export function OrcaProviderDetails({ provider }: { provider: ReturnType<typeof useOrcaProvider> }) {
  const { status, flow, label, error, pending, act, load, refresh, refreshing } = provider
  const [confirm, setConfirm] = useState<'start' | 'disconnect'>()
  const authorized = status?.authorization === 'authorized'
  const linked = status && status.authorization !== 'disconnected'
  // 详情区每次挂载只消费一次入口；等待本地摘要到达，授权完成则由 Gateway 初始化目录。
  const entered = useRef(false)
  useEffect(() => {
    if (!status || entered.current) return
    entered.current = true
    if (authorized && !flow && !status.authorizing && !refreshing) void refresh()
  }, [status, authorized, flow, refreshing, refresh])
  return <>
    <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-6">
      <h2 className="text-sm font-semibold">Orca Token Plan</h2>
      <div className="flex items-center gap-1">
        {!flow && <Button variant="outline" size="sm" disabled={pending || refreshing} onClick={() => authorized ? void refresh() : void load()}>
          <RefreshCw className={`mr-1.5 size-3.5${refreshing ? ' animate-spin' : ''}`} />{refreshing ? '刷新中…' : '刷新'}
        </Button>}
        {linked && !flow && <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" disabled={pending} aria-label="授权管理"><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!status.callbackUrl} onSelect={() => setConfirm('start')}>切换账号</DropdownMenuItem>
            <DropdownMenuItem className="text-destructive" onSelect={() => setConfirm('disconnect')}>解除授权</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
    </div>
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-6 text-[13px]">
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!status && !error && <Loader2 className="size-4 animate-spin" />}
      {status && <>
        <div className="space-y-3">
          <h3 className="font-semibold" aria-live="polite">{label}</h3>
          {flow ? <>
            <p className="text-muted-foreground">请在浏览器中确认授权，并保留此窗口。确认后将自动完成授权。</p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => window.open(flow.authorizationUrl, '_blank', 'noopener,noreferrer')}>重新打开授权页</Button>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => void act('cancel')}>取消</Button>
            </div>
          </> : !authorized && <>
            <p className="leading-6 text-muted-foreground">{chargeNotice}</p>
            {status.callbackUrl && <Button disabled={pending} onClick={() => void act('start')}>
              <ExternalLink className="mr-2 size-4" />{linked ? '重新授权' : '前往 Orca 授权'}
            </Button>}
          </>}
          {status.callbackUrl ? <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="shrink-0">回调地址</span><code className="select-all break-all">{status.callbackUrl}</code>
            <Button size="icon-sm" variant="ghost" className="shrink-0" aria-label="复制回调地址" onClick={async () => {
              try { await navigator.clipboard.writeText(status.callbackUrl!); toast.success('回调地址已复制') }
              catch { toast.error('复制失败，请手动复制回调地址') }
            }}><Copy className="size-3.5" /></Button>
          </div> : <p className="text-muted-foreground">请在 Gateway 所在电脑上发起授权，或在「系统设置 → 网络访问」配置已登记的 HTTPS 对外地址并重启。</p>}
          {status.pendingRevocations > 0 && <p role="status">旧授权已在本实例停用，正在重试远端撤销。可刷新查看结果。</p>}
        </div>
        {authorized && <>
          <div className="space-y-1 rounded-lg border border-border bg-card p-4">
            <div className="flex flex-wrap items-baseline gap-2">个人积分 <strong className="text-xl tabular-nums">{status.pointsBalance ?? '—'}</strong></div>
            <p className="text-xs text-muted-foreground">所有套餐共用，团队调用扣除授权人的个人积分。{status.syncedAt && ` 上次同步：${new Date(status.syncedAt).toLocaleString()}`}</p>
          </div>
          {status.syncFailed && <p role="alert" className="text-destructive">{status.syncedAt
            ? '刷新失败，以下为上次同步的目录。积分和套餐是否可用以 Orca 实际调用为准。'
            : '尚未获取套餐目录，请稍后刷新。'}</p>}
          {!status.packages.length && !status.syncFailed && !refreshing && <p className="text-muted-foreground">暂无套餐</p>}
          {status.packages.map((pkg) => <details key={pkg.packageId} className="rounded-lg border border-border px-4" open={status.packages.length === 1}>
            <summary className="cursor-pointer py-3 font-medium">{pkg.name} · {pkg.unavailable ? '模型刷新失败' : `${pkg.models.length} 个模型`}
              <span className="mt-1 block pl-4 text-xs font-normal text-muted-foreground">{pkg.packageId} · {pkg.expireTime ? `有效期至 ${pkg.expireTime}${/(?:Z|[+-]\d\d:\d\d)$/.test(pkg.expireTime) ? '' : '（北京时间）'}` : '长期有效'}</span>
            </summary>
            {pkg.providerConflict && <p className="pb-3 text-destructive">自定义提供商已占用 orca-{pkg.packageId}，冲突的套餐模型暂不可选。</p>}
            {pkg.unavailable && <p className="pb-3 text-destructive">{pkg.models.length ? '以下为上次同步的模型。' : '无法获取此套餐的模型，请刷新重试。'}</p>}
            {!pkg.unavailable && !pkg.models.length && !pkg.providerConflict && <p className="pb-3 text-muted-foreground">暂无可用模型</p>}
            {pkg.models.map((model) => <div key={model.modelId} className="space-y-1 border-t border-border py-3">
              <div className="break-all font-medium">{model.name} <code className="text-xs font-normal text-muted-foreground">{parseOrcaModelId(model.modelId)?.modelId}</code></div>
              <p className="text-xs text-muted-foreground">上下文 {model.contextWindow?.toLocaleString() ?? '未指定'} · 输出上限 {model.maxOutputTokens.toLocaleString()} Token</p>
            </div>)}
          </details>)}
        </>}
      </>}
    </div>
    <Dialog open={Boolean(confirm)} onOpenChange={(open) => { if (!open) setConfirm(undefined) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{confirm === 'disconnect' ? '解除 Orca 授权？' : '切换 Orca 账号？'}</DialogTitle>
          <DialogDescription>{confirm === 'disconnect' ? '本实例所有成员将无法继续使用这份授权。已有对话会保留，可切换模型或重新授权。'
            : '切换后，团队成员的已有会话和排队消息如仍能使用原套餐和模型，将继续使用并扣除新授权人的个人积分。否则需要重新选模。'}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setConfirm(undefined)}>取消</Button>
          <Button variant={confirm === 'disconnect' ? 'destructive' : 'default'} onClick={() => {
            if (confirm) void act(confirm)
            setConfirm(undefined)
          }}>{confirm === 'disconnect' ? '解除授权' : '前往 Orca 授权'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
