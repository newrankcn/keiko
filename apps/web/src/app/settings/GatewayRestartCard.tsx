import { useCallback, useEffect, useRef, useState } from 'react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import type { GatewayRestartStatus } from '@keiko/protocol/gateway'
import { Loader2 } from 'lucide-react'
import { gatewayClient, isGatewayAuthenticationError } from '../../models/gateway/api.js'
import { forgetGatewayRestart, getGatewayRestartWarnings, getPendingGatewayRestart, observeGatewayRestart,
  submitGatewayRestart, waitForGatewayRestart } from '../../models/gateway/system-restart.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'

const UNSUPPORTED = '请按原启动方式重启服务。'
type Observation = ReturnType<typeof observeGatewayRestart>

/** 只在服务支持时提供一次确认；离开页面只停止轮询，不取消已提交的重启。 */
export function GatewayRestartCard({ updating, onAuthenticationRequired, onRestarted }: {
  updating: boolean
  onAuthenticationRequired: () => void
  onRestarted: () => void
}) {
  const [status, setStatus] = useState<GatewayRestartStatus>()
  const [confirm, setConfirm] = useState<GatewayRestartStatus>()
  const [checking, setChecking] = useState(false)
  const [watch, setWatch] = useState(getPendingGatewayRestart)
  const [recheck, setRecheck] = useState<Observation>()
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState<{ message: string; success: boolean }>()
  const request = useRef<AbortController | null>(null)

  const refresh = useCallback(async (open = false) => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    setChecking(true)
    setLoadError('')
    try {
      const next = await gatewayClient.getRestartStatus(AbortSignal.any([signal, AbortSignal.timeout(45_000)]))
      if (signal.aborted) return
      setStatus(next)
      if (next.operation?.state === 'running') setWatch(observeGatewayRestart(next.operation))
      else if (open && next.confirmation && !next.blockedReason) setConfirm(next)
    } catch (cause) {
      if (signal.aborted) return
      if (cause instanceof GatewayConnectionError && cause.code === 'ROUTE_NOT_FOUND') {
        setStatus({ supported: false, reason: UNSUPPORTED, operation: null })
      } else {
        setLoadError('无法检查重启状态。')
        if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
      }
    } finally { if (!signal.aborted) setChecking(false) }
  }, [onAuthenticationRequired])

  useEffect(() => {
    if (!watch && !recheck) void refresh()
    return () => request.current?.abort()
  }, [refresh, recheck, updating, watch])

  useEffect(() => {
    if (!watch) return
    const controller = new AbortController()
    const { signal } = controller
    void waitForGatewayRestart(watch, signal).then((result) => {
      if (signal.aborted) return
      setWatch(undefined)
      if (result.state === 'succeeded') {
        forgetGatewayRestart(watch)
        setNotice({ message: '已重启', success: true })
        onRestarted()
      } else {
        if (result.recheck) setRecheck(watch)
        else forgetGatewayRestart(watch)
        setNotice({ message: result.message, success: false })
        if (result.state === 'authentication') onAuthenticationRequired()
      }
    }).catch(() => {
      if (signal.aborted) return
      setWatch(undefined)
      setRecheck(watch)
      setNotice({ message: '无法确认重启结果。请在服务所在设备执行 keiko gateway status 查看状态和地址。', success: false })
    })
    return () => controller.abort()
  }, [onAuthenticationRequired, onRestarted, watch])

  const submit = () => {
    if (!confirm?.confirmation || updating || watch || recheck) return
    setWatch(submitGatewayRestart(confirm.confirmation))
    setConfirm(undefined)
    setNotice(undefined)
  }
  const hint = loadError || (status?.supported ? status.blockedReason : status?.reason)
  return (
    <section className="space-y-2 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]" aria-labelledby="system-service-heading">
      <div className="flex items-center justify-between gap-3">
        <h2 id="system-service-heading" className="text-[14px] font-semibold">服务</h2>
        {recheck ? <Button type="button" variant="outline" size="sm" onClick={() => {
          setNotice(undefined); setWatch(recheck); setRecheck(undefined)
        }}>查看结果</Button> : !watch && status?.supported ? (
          <Button type="button" variant="outline" size="sm" disabled={checking || updating} onClick={() => {
            setNotice(undefined); void refresh(true)
          }}>重启</Button>
        ) : !watch && loadError && <Button type="button" variant="outline" size="sm" disabled={checking} onClick={() => { void refresh() }}>重新加载</Button>}
      </div>
      {watch ? <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />正在重启…
      </p> : <>
        {notice && <p role={notice.success ? 'status' : 'alert'} className={notice.success ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>{notice.message}</p>}
        {!recheck && hint && <p role={loadError ? 'alert' : undefined} className="text-xs text-muted-foreground">{hint}</p>}
        {!status && !loadError && checking && <p role="status" className="text-xs text-muted-foreground">正在检查…</p>}
      </>}
      <Dialog open={Boolean(confirm)} onOpenChange={(open) => { if (!open) setConfirm(undefined) }}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>确定重启？</DialogTitle>
            <DialogDescription>连接会暂时中断，页面会自动重连。</DialogDescription>
          </DialogHeader>
          {confirm && getGatewayRestartWarnings(confirm).map((warning) => <p key={warning} className="text-xs leading-5 text-muted-foreground">{warning}</p>)}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirm(undefined)}>取消</Button>
            <Button type="button" disabled={updating} onClick={submit}>重启</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
