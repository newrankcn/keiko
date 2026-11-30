import { useState, type FormEvent } from 'react'
import { Eye, EyeOff, KeyRound, Loader2 } from 'lucide-react'
import {
  connectGateway,
  gatewayBaseUrl,
  getGatewayToken,
  isGatewayAuthenticationError,
  prepareGatewayConnection,
} from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { ThemeToggleButton } from '../../ui/ThemeToggle.js'
import { TooltipProvider } from '../../ui/tooltip.js'

/** Gateway 连接页面；验证成功后由应用路由返回原目标页面。 */
export function ConnectionPage({ onConnected, connectionError = '' }: {
  onConnected: () => void
  connectionError?: string
}) {
  const [submitting, setSubmitting] = useState(false)
  const [token, setToken] = useState(getGatewayToken() ?? '')
  const [showToken, setShowToken] = useState(false)
  const [error, setError] = useState(connectionError)
  const address = new URL(gatewayBaseUrl || '/', window.location.href).toString()

  /** 仅验证成功后进入任务台；鉴权失败与网络失败分别给出可操作的提示。 */
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting || !token.trim()) return
    setSubmitting(true)
    setError('')
    try {
      await prepareGatewayConnection()
      await connectGateway(token)
      setToken('')
      setShowToken(false)
      onConnected()
    } catch (cause) {
      setError(isGatewayAuthenticationError(cause)
        ? 'Token 不正确，请检查后重试。'
        : '无法连接 Gateway，请确认服务地址和运行状态后重试。')
    } finally {
      setSubmitting(false)
    }
  }


  return (
    <TooltipProvider delayDuration={200}>
    <main className="relative flex h-dvh items-start justify-center overflow-y-auto bg-background px-5 py-6 text-foreground">
      <div className="fixed right-4 top-4 z-10">
        <ThemeToggleButton tooltipSide="left" className="h-9 w-9 border border-border bg-card/85 backdrop-blur-md shadow-[var(--shadow-keiko-sm)]" />
      </div>
      <section className="my-auto w-full max-w-[420px] rounded-3xl border border-border bg-card p-7 shadow-[var(--shadow-keiko-md)] sm:p-9" aria-labelledby="connection-title">
        <div className="mb-8 flex items-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary text-lg font-bold text-primary-foreground shadow-[var(--shadow-keiko-sm)]">K</span>
          <span className="text-sm font-bold tracking-widest">KEIKO</span>
        </div>
        <KeyRound className="mb-4 h-6 w-6 text-primary" aria-hidden="true" />
        <h1 id="connection-title" className="text-xl font-semibold">连接到 Keiko</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">输入 Gateway token，进入你的 Agent 任务台。</p>
        <div className="mt-5 rounded-xl bg-secondary px-3.5 py-2.5 text-xs text-muted-foreground">
          <span className="mb-1 block">服务地址</span>
          <span className="break-all font-mono text-foreground">{address}</span>
        </div>
        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label htmlFor="gateway-token" className="mb-2 block text-sm font-medium">Gateway token</label>
            <div className="relative">
              <Input
                id="gateway-token"
                type={showToken ? 'text' : 'password'}
                value={token}
                onChange={(event) => { setToken(event.target.value); setError('') }}
                placeholder="粘贴你的 token"
                autoComplete="off"
                autoFocus
                spellCheck={false}
                required
                disabled={submitting}
                error={!!error}
                aria-invalid={!!error}
                aria-describedby={error ? 'connection-error token-help' : 'token-help'}
                className="h-10 pr-10 font-mono"
              />
              <button
                type="button"
                onClick={() => setShowToken((visible) => !visible)}
                aria-label={showToken ? '隐藏 token' : '显示 token'}
                aria-pressed={showToken}
                className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>
          {error && <p id="connection-error" role="alert" className="text-xs leading-5 text-destructive">{error}</p>}
          <Button type="submit" size="lg" className="w-full gap-2" disabled={submitting || !token.trim()}>
            {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {submitting ? '连接中…' : '连接并进入'}
          </Button>
          <p id="token-help" className="text-xs leading-5 text-muted-foreground">
            默认 token 位于 <code className="break-all">~/.keiko/config/gateway-token</code>；开发环境位于 <code className="break-all">~/.keiko-dev/config/gateway-token</code>。自定义配置请使用实际的 Token 文件或环境变量值。
          </p>
          <p className="text-xs leading-5 text-muted-foreground">Token 仅保留在当前标签页会话中，刷新无需重填。可在任务台顶部退出连接。</p>
        </form>
      </section>
    </main>
    </TooltipProvider>
  )
}
