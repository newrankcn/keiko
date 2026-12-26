import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { McpOAuthFlowView, McpServerView } from '@keiko/protocol/gateway'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog.js'
import {
  cancelMcpOAuth,
  completeMcpOAuth,
  getMcpOAuthFlow,
} from '../../models/gateway/api.js'

const POLL_INTERVAL_MS = 1_500

export interface McpOAuthDialogProps {
  server: McpServerView | null
  flow: McpOAuthFlowView | null
  onClose: () => void
  onCompleted: (server: McpServerView) => void
  onRetry: (server: McpServerView) => void
  onServerUpdated: (server: McpServerView) => void
}

/**
 * MCP OAuth 2.1 授权交互弹窗。
 * 同时支持：
 * 1. Gateway HTTPS 或本机回环自动回调（原窗口轮询授权状态）；
 * 2. 常驻手动粘贴回调 URL 兜底（适配远程/SSH 部署或手动跨浏览器登录）。
 */
export function McpOAuthDialog({
  server,
  flow: initialFlow,
  onClose,
  onCompleted,
  onRetry,
  onServerUpdated,
}: McpOAuthDialogProps) {
  const [flow, setFlow] = useState<McpOAuthFlowView | null>(initialFlow)
  const [pastedUrl, setPastedUrl] = useState('')
  const [manualError, setManualError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0)
  const completedRef = useRef(false)
  const serverId = server?.id
  const flowId = flow?.flowId
  const expiresAt = flow?.expiresAt
  const isPending = flow?.status === 'pending'

  // 初始快照仅在父组件切换会话时替换；轮询更新本地 flow，不重置表单。
  useEffect(() => {
    setFlow(initialFlow)
    setPastedUrl('')
    setManualError(null)
    setSubmitting(false)
    setCancelling(false)
    completedRef.current = false
  }, [initialFlow, serverId])

  // 倒计时展示会话剩余有效期
  useEffect(() => {
    if (!isPending || expiresAt === undefined) {
      setRemainingSeconds(0)
      return
    }
    const updateRemaining = () => {
      const diff = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000))
      setRemainingSeconds(diff)
    }
    updateRemaining()
    const timer = window.setInterval(updateRemaining, 1000)
    return () => window.clearInterval(timer)
  }, [expiresAt, isPending])

  // 定时轮询原授权会话，回调页面不向设置页传递任何凭据。
  useEffect(() => {
    if (!isPending || serverId === undefined || flowId === undefined) return
    let disposed = false
    const controller = new AbortController()
    const poll = async () => {
      try {
        const result = await getMcpOAuthFlow(serverId, flowId, controller.signal)
        if (disposed) return
        setFlow(result.flow)
        onServerUpdated(result.server)
        if (result.flow.status === 'completed' && !completedRef.current) {
          completedRef.current = true
          onCompleted(result.server)
        }
      } catch {
        // 网络抖动时不主动中止等待，用户仍可手动粘贴回调 URL 或重试。
      }
    }
    const interval = window.setInterval(() => {
      void poll()
    }, POLL_INTERVAL_MS)
    return () => {
      disposed = true
      controller.abort()
      window.clearInterval(interval)
    }
  }, [serverId, flowId, isPending, onCompleted, onServerUpdated])

  const openAuthorizationPage = useCallback(() => {
    if (!flow?.authorizationUrl) return
    window.open(flow.authorizationUrl, '_blank', 'noopener,noreferrer')
  }, [flow?.authorizationUrl])

  const copyAuthorizationUrl = useCallback(async () => {
    if (!flow?.authorizationUrl) return
    try {
      await navigator.clipboard.writeText(flow.authorizationUrl)
      toast.success('授权链接已复制')
    } catch {
      toast.error('复制失败，请手动选中链接复制')
    }
  }, [flow?.authorizationUrl])

  const handleManualSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!server || !flow || submitting) return
    const trimmed = pastedUrl.trim()
    if (!trimmed) {
      setManualError('请粘贴浏览器登录完成后的完整回调 URL')
      return
    }
    setSubmitting(true)
    setManualError(null)
    try {
      const result = await completeMcpOAuth(server.id, flow.flowId, { redirectUrl: trimmed })
      setFlow(result.flow)
      onServerUpdated(result.server)
      if (result.flow.status === 'completed' && !completedRef.current) {
        completedRef.current = true
        onCompleted(result.server)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setManualError(message)
      toast.error(message)
    } finally {
      setSubmitting(false)
    }
  }

  const handleCancelAndClose = async () => {
    if (cancelling) return
    if (server && flow && flow.status === 'pending') {
      setCancelling(true)
      try {
        const result = await cancelMcpOAuth(server.id, flow.flowId)
        onServerUpdated(result.server)
      } catch {
        // 忽略已过期或已完成的取消竞态。
      } finally {
        setCancelling(false)
      }
    }
    onClose()
  }

  const open = Boolean(server && flow)
  const isFailed = flow?.status === 'failed' || flow?.status === 'expired'
  const httpsCallback = flow?.redirectUrl?.startsWith('https://')

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) void handleCancelAndClose()
      }}
    >
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-primary" />
            <span>OAuth 2.1 登录授权{server ? ` (${server.id})` : ''}</span>
          </DialogTitle>
          <DialogDescription>
            {httpsCallback
              ? '在浏览器中完成授权后，将通过 Gateway 的 HTTPS 地址自动回调。'
              : '在浏览器中完成授权后，将尝试通过本机回环回调；无法回调时可手动粘贴。'}
          </DialogDescription>
        </DialogHeader>

        {flow && server && (
          <div className="space-y-4 text-[12px]">
            {isPending && (
              <>
                {/* 1. 状态与打开/复制授权链接 */}
                <div className="rounded-lg border border-border bg-secondary/40 p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-medium text-foreground">
                      <Loader2 className="h-4 w-4 animate-spin text-primary" />
                      <span>等待浏览器授权完成…</span>
                    </div>
                    {remainingSeconds > 0 && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        剩余 {formatCountdown(remainingSeconds)}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 gap-1.5 text-xs"
                      onClick={openAuthorizationPage}
                      disabled={!flow.authorizationUrl}
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      打开授权页面
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 gap-1.5 text-xs"
                      onClick={() => void copyAuthorizationUrl()}
                      disabled={!flow.authorizationUrl}
                    >
                      <Copy className="h-3.5 w-3.5" />
                      复制授权链接
                    </Button>
                  </div>

                  {flow.redirectUrl && (
                    <div className="text-[11px] text-muted-foreground break-all">
                      {httpsCallback ? 'HTTPS 回调地址：' : '本机回调地址：'}<code className="font-mono text-foreground">{flow.redirectUrl}</code>
                    </div>
                  )}
                  {flow.scope && (
                    <div className="text-[11px] text-muted-foreground break-all">
                      请求 Scope：<code className="font-mono text-foreground">{flow.scope}</code>
                    </div>
                  )}
                </div>

                {/* 2. 常驻手动粘贴回调 URL 区域 */}
                <form onSubmit={handleManualSubmit} className="rounded-lg border border-border bg-card p-3.5 space-y-2.5">
                  <div>
                    <label
                      htmlFor="mcp-oauth-manual-callback"
                      className="block text-[12px] font-medium text-foreground"
                    >
                      手动完成授权（无法自动回调时）
                    </label>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      如果浏览器无法连接回调地址，请复制授权后浏览器地址栏中的完整 URL（含 <code className="font-mono">code</code> 与 <code className="font-mono">state</code> 参数）粘贴到下方：
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      id="mcp-oauth-manual-callback"
                      placeholder={flow.redirectUrl ? `${flow.redirectUrl}?code=...&state=...` : 'http://127.0.0.1:.../callback?code=...&state=...'}
                      value={pastedUrl}
                      onChange={(event) => {
                        setPastedUrl(event.target.value)
                        if (manualError) setManualError(null)
                      }}
                      className="h-8 font-mono text-[11px]"
                      disabled={submitting}
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      className="h-8 shrink-0 text-xs"
                      disabled={submitting || !pastedUrl.trim()}
                    >
                      {submitting ? '验证中...' : '完成授权'}
                    </Button>
                  </div>
                  {manualError && (
                    <p className="text-[11px] text-destructive break-words">{manualError}</p>
                  )}
                </form>
              </>
            )}

            {flow.status === 'completed' && (
              <div className="flex items-center gap-2.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>OAuth 授权已完成，正在更新工具目录…</span>
              </div>
            )}

            {isFailed && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3.5 space-y-2 text-destructive">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{flow.status === 'expired' ? '授权会话已过期' : 'OAuth 授权失败'}</span>
                </div>
                {flow.error && <p className="text-[11px] break-words">{flow.error}</p>}
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {isFailed && server && (
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              onClick={() => onRetry(server)}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新发起授权
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleCancelAndClose()}
            disabled={cancelling}
          >
            {isPending ? (cancelling ? '取消中...' : '取消授权') : '关闭'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function formatCountdown(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}
