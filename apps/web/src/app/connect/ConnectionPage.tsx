import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { ChevronDown, ChevronUp, Eye, EyeOff, KeyRound, Loader2, UserRound } from 'lucide-react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import { GATEWAY_ERROR_CODES, type AuthModeResponse } from '@keiko/protocol/gateway'
import { authStore } from '../../models/auth/auth-store.js'
import {
  clearDisabledGatewayTokenAuth,
  connectGateway,
  gatewayBaseUrl,
  getAuthMode,
  getGatewayCredentialKind,
  getGatewayToken,
  isGatewayAuthenticationError,
  loginWithPassword,
  prepareGatewayConnection,
} from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { ThemeToggleButton } from '../../ui/ThemeToggle.js'
import { TooltipProvider } from '../../ui/tooltip.js'

/**
 * Gateway 连接与账号登录页面。
 * 未启用内置用户时仅展示 Gateway Token 输入；启用 RBAC 后默认展示账号密码登录，
 * 并在服务端允许时于底部折叠保留 Gateway Token 应急连接入口。
 */
export function ConnectionPage({ onConnected, connectionError = '' }: {
  onConnected: () => void
  connectionError?: string
}) {
  const [authMode, setAuthMode] = useState<AuthModeResponse | null>(authStore.getState().authMode)
  const [loadingMode, setLoadingMode] = useState(!authStore.getState().authMode)
  const [useTokenLogin, setUseTokenLogin] = useState(false)

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  const [token, setToken] = useState(getGatewayCredentialKind() === 'gateway-token' ? (getGatewayToken() ?? '') : '')
  const [showToken, setShowToken] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(connectionError)
  const address = new URL(gatewayBaseUrl || '/', window.location.href).toString()

  useEffect(() => {
    setError(connectionError)
  }, [connectionError])

  useEffect(() => {
    const controller = new AbortController()
    const loadMode = async () => {
      try {
        await prepareGatewayConnection()
        const mode = await getAuthMode(controller.signal)
        if (controller.signal.aborted) return
        authStore.getState().setAuthMode(mode)
        setAuthMode(mode)
        if (mode.initialized && !mode.allowGatewayTokenWebLogin) {
          setUseTokenLogin(false)
          setToken('')
          clearDisabledGatewayTokenAuth(mode.instanceId)
        }
      } catch {
        // 服务暂时不可达时默认展示 Gateway Token 输入，提交时再给出明确网络错误提示。
      } finally {
        if (!controller.signal.aborted) setLoadingMode(false)
      }
    }
    void loadMode()
    return () => controller.abort()
  }, [])

  const authInitialized = Boolean(authMode?.initialized)
  const allowTokenFallback = !authInitialized || (authMode?.allowGatewayTokenWebLogin ?? true)
  const showPasswordForm = authInitialized && !useTokenLogin

  const handlePasswordSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting || !username.trim() || !password) return
    setSubmitting(true)
    setError('')
    try {
      await prepareGatewayConnection()
      const result = await loginWithPassword({ username: username.trim(), password })
      authStore.getState().setPrincipal(result.principal)
      setPassword('')
      setShowPassword(false)
      onConnected()
    } catch (cause) {
      if (cause instanceof GatewayConnectionError) {
        if (cause.code === GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS) {
          setError('用户名或密码不正确，请检查后重试。')
        } else if (cause.code === GATEWAY_ERROR_CODES.USER_DISABLED) {
          setError('当前账号已被禁用，请联系管理员。')
        } else if (cause.code === GATEWAY_ERROR_CODES.AUTH_RATE_LIMITED) {
          setError('登录尝试过于频繁，请稍后再试。')
        } else {
          setError(cause.message || '登录失败，请稍后重试。')
        }
      } else {
        setError('无法连接 Gateway，请确认服务地址和运行状态后重试。')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleTokenSubmit = async (event: FormEvent<HTMLFormElement>) => {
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
        ? 'Token 不正确或当前实例已禁用 Web 端 Token 登录，请检查后重试。'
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

          {loadingMode ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              正在检查服务登录方式…
            </div>
          ) : showPasswordForm ? (
            <>
              <UserRound className="mb-4 h-6 w-6 text-primary" aria-hidden="true" />
              <h1 id="connection-title" className="text-xl font-semibold">登录 Keiko</h1>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">输入用户名与密码，进入你的 Agent 任务台。</p>
              <div className="mt-5 rounded-xl bg-secondary px-3.5 py-2.5 text-xs text-muted-foreground">
                <span className="mb-1 block">服务地址</span>
                <span className="break-all font-mono text-foreground">{address}</span>
              </div>
              <form onSubmit={handlePasswordSubmit} className="mt-6 space-y-4">
                <div>
                  <label htmlFor="login-username" className="mb-2 block text-sm font-medium">用户名</label>
                  <Input
                    id="login-username"
                    type="text"
                    value={username}
                    onChange={(event) => { setUsername(event.target.value); setError('') }}
                    placeholder="输入用户名"
                    autoComplete="username"
                    autoFocus
                    spellCheck={false}
                    required
                    disabled={submitting}
                    error={!!error}
                    className="h-10 font-mono"
                  />
                </div>
                <div>
                  <label htmlFor="login-password" className="mb-2 block text-sm font-medium">密码</label>
                  <div className="relative">
                    <Input
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(event) => { setPassword(event.target.value); setError('') }}
                      placeholder="输入登录密码"
                      autoComplete="current-password"
                      required
                      disabled={submitting}
                      error={!!error}
                      className="h-10 pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((visible) => !visible)}
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      aria-pressed={showPassword}
                      className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                {error && <p id="connection-error" role="alert" className="text-xs leading-5 text-destructive">{error}</p>}
                <Button type="submit" size="lg" className="w-full gap-2" disabled={submitting || !username.trim() || !password}>
                  {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  {submitting ? '登录中…' : '登录并进入'}
                </Button>
                {allowTokenFallback && (
                  <div className="pt-2 text-center">
                    <button
                      type="button"
                      onClick={() => { setUseTokenLogin(true); setError('') }}
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                      使用管理员 Gateway Token 连接
                    </button>
                  </div>
                )}
                <p className="text-xs leading-5 text-muted-foreground">登录状态在有效期内自动保持，不同实例独立管理。可随时在任务台左下角账号菜单中退出登录。</p>
              </form>
            </>
          ) : (
            <>
              <KeyRound className="mb-4 h-6 w-6 text-primary" aria-hidden="true" />
              <h1 id="connection-title" className="text-xl font-semibold">连接到 Keiko</h1>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">输入 Gateway token，进入你的 Agent 任务台。</p>
              <div className="mt-5 rounded-xl bg-secondary px-3.5 py-2.5 text-xs text-muted-foreground">
                <span className="mb-1 block">服务地址</span>
                <span className="break-all font-mono text-foreground">{address}</span>
              </div>
              <form onSubmit={handleTokenSubmit} className="mt-6 space-y-4">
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
                {authInitialized ? (
                  <div className="pt-1 text-center">
                    <button
                      type="button"
                      onClick={() => { setUseTokenLogin(false); setError('') }}
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                      返回账号密码登录
                    </button>
                  </div>
                ) : authMode && !authMode.initialized ? (
                  <div className="pt-1 text-center">
                    <Link
                      to="/setup"
                      className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                    >
                      首次使用此实例？前往初始化管理员账号 →
                    </Link>
                  </div>
                ) : null}
                <p id="token-help" className="text-xs leading-5 text-muted-foreground">
                  默认 token 位于 <code className="break-all">~/.keiko/config/gateway-token</code>；开发环境位于 <code className="break-all">~/.keiko-dev/config/gateway-token</code>。自定义配置请使用实际的 Token 文件或环境变量值。
                </p>
                <p className="text-xs leading-5 text-muted-foreground">连接凭据按实例保存在当前浏览器中，不同实例独立管理。如在公共设备上使用，请在任务台左下角账号菜单中退出登录。</p>
              </form>
            </>
          )}
        </section>
      </main>
    </TooltipProvider>
  )
}
