import { useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { CheckCircle2, Eye, EyeOff, KeyRound, Loader2, ShieldCheck, UserPlus } from 'lucide-react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import {
  GATEWAY_ERROR_CODES,
  isValidNickname,
  isValidUsername,
} from '@keiko/protocol/gateway'
import { authStore } from '../../models/auth/auth-store.js'
import {
  bootstrapAdminAccount,
  connectGateway,
  gatewayBaseUrl,
  getAuthMode,
  getGatewayCredentialKind,
  getGatewayToken,
  isGatewayAuthenticationError,
  prepareGatewayConnection,
} from '../../models/gateway/api.js'
import { rememberSetupSkipped } from '../../models/gateway/desktop-preferences.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { ThemeToggleButton } from '../../ui/ThemeToggle.js'
import { TooltipProvider } from '../../ui/tooltip.js'

export interface SetupPageProps {
  /** 当前页面是否已通过 Gateway Token 建立连接（如桌面自动授权或从工作台主动进入）。 */
  connected: boolean
  /** 当前实例此前是否已选择跳过初始化（用于从账号菜单重新进入时展示「返回任务台」）。 */
  previouslySkipped?: boolean
  /** 首个管理员创建完成后通知宿主刷新主体状态并进入工作台。 */
  onCompleted: () => void | Promise<void>
  /** 用户明确选择跳过初始化、暂以单机模式继续时通知宿主进入工作台。 */
  onSkipped: () => void | Promise<void>
  /** 检测到并发初始化（实例已被其他管理员初始化）时回退至账号密码登录页。 */
  onAlreadyInitialized: (message: string) => void
}

/**
 * 新实例默认初始化页面（`/setup`）。
 * 始终以 Gateway Token 作为权限校验依据（桌面打开自动携带，浏览器直连同页验证），
 * 单步引导创建首个超级管理员账号，并保留「暂不启用，以单机模式继续」跳过入口。
 */
export function SetupPage({
  connected,
  previouslySkipped = false,
  onCompleted,
  onSkipped,
  onAlreadyInitialized,
}: SetupPageProps) {
  const [token, setToken] = useState(getGatewayCredentialKind() === 'gateway-token' ? (getGatewayToken() ?? '') : '')
  const [showToken, setShowToken] = useState(false)
  const [tokenVerified, setTokenVerified] = useState(false)

  const [username, setUsername] = useState('admin')
  const [nickname, setNickname] = useState('管理员')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [skipping, setSkipping] = useState(false)
  const [error, setError] = useState('')

  const tokenInputRef = useRef<HTMLInputElement>(null)
  const address = new URL(gatewayBaseUrl || '/', window.location.href).toString()
  const isTokenReady = connected || tokenVerified
  const busy = submitting || skipping

  const handleBootstrapSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return

    const trimmedToken = token.trim()
    if (!isTokenReady && !trimmedToken) {
      setError('请先填写 Gateway Token 以验证实例管理权限。')
      tokenInputRef.current?.focus()
      return
    }

    const trimmedUsername = username.trim().toLowerCase()
    const trimmedNickname = nickname.trim()
    if (!isValidUsername(trimmedUsername)) {
      setError('用户名仅允许小写字母和数字，长度 2–32 个字符，且不能使用保留名。')
      return
    }
    if (!isValidNickname(trimmedNickname)) {
      setError('昵称长度需在 1–32 个字符之间（支持 Emoji），不能包含控制字符、尖括号或连续多空格。')
      return
    }
    if (password.length < 8 || password.length > 128) {
      setError('密码长度需在 8 到 128 个字符之间。')
      return
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致。')
      return
    }

    setSubmitting(true)
    setError('')
    try {
      await prepareGatewayConnection()
      if (!isTokenReady) {
        await connectGateway(trimmedToken)
        setTokenVerified(true)
      }

      const result = await bootstrapAdminAccount({
        username: trimmedUsername,
        nickname: trimmedNickname,
        password,
      })
      const currentMode = authStore.getState().authMode
      authStore.getState().setPrincipal(result.principal)
      authStore.getState().setAuthMode({
        initialized: true,
        allowGatewayTokenWebLogin: currentMode?.allowGatewayTokenWebLogin ?? true,
        ...(currentMode?.instanceId ? { instanceId: currentMode.instanceId } : {}),
      })
      rememberSetupSkipped(false)
      setToken('')
      setPassword('')
      setConfirmPassword('')
      setShowToken(false)
      setShowPassword(false)
      setShowConfirmPassword(false)
      await onCompleted()
    } catch (cause) {
      if (
        cause instanceof GatewayConnectionError &&
        cause.code === GATEWAY_ERROR_CODES.AUTH_ALREADY_INITIALIZED
      ) {
        const latestMode = await getAuthMode().catch(() => null)
        authStore.getState().setAuthMode(
          latestMode ?? {
            initialized: true,
            allowGatewayTokenWebLogin: authStore.getState().authMode?.allowGatewayTokenWebLogin ?? true,
            ...(authStore.getState().authMode?.instanceId
              ? { instanceId: authStore.getState().authMode!.instanceId }
              : {}),
          },
        )
        onAlreadyInitialized('该实例已由其他管理员完成初始化，请使用账号密码登录。')
        return
      }
      if (isGatewayAuthenticationError(cause)) {
        setTokenVerified(false)
        setError('Gateway Token 不正确，请核对后重试。')
      } else if (cause instanceof GatewayConnectionError) {
        setError(cause.message || '初始化失败，请检查表单后重试。')
      } else {
        setError('无法连接 Gateway，请确认服务地址和运行状态后重试。')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleSkipSetup = async () => {
    if (busy) return
    const trimmedToken = token.trim()
    if (!isTokenReady && !trimmedToken) {
      setError('以单机模式进入前，请先填写上方 Gateway Token。')
      tokenInputRef.current?.focus()
      return
    }

    setSkipping(true)
    setError('')
    try {
      if (!isTokenReady) {
        await prepareGatewayConnection()
        await connectGateway(trimmedToken)
        setTokenVerified(true)
      }
      rememberSetupSkipped(true)
      await onSkipped()
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) {
        setTokenVerified(false)
        setError('Gateway Token 不正确，请核对后重试。')
      } else {
        setError('无法连接 Gateway，请确认服务地址和运行状态后重试。')
      }
    } finally {
      setSkipping(false)
    }
  }

  return (
    <TooltipProvider delayDuration={200}>
      <main className="relative flex h-dvh items-start justify-center overflow-y-auto bg-background px-5 py-6 text-foreground">
        <div className="fixed right-4 top-4 z-10">
          <ThemeToggleButton
            tooltipSide="left"
            className="h-9 w-9 border border-border bg-card/85 backdrop-blur-md shadow-[var(--shadow-keiko-sm)]"
          />
        </div>
        <section
          className="my-auto w-full max-w-[460px] rounded-3xl border border-border bg-card p-7 shadow-[var(--shadow-keiko-md)] sm:p-9"
          aria-labelledby="setup-title"
        >
          <div className="mb-7 flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary text-lg font-bold text-primary-foreground shadow-[var(--shadow-keiko-sm)]">
              K
            </span>
            <span className="text-sm font-bold tracking-widest">KEIKO</span>
          </div>

          <ShieldCheck className="mb-3.5 h-6 w-6 text-primary" aria-hidden="true" />
          <h1 id="setup-title" className="text-xl font-semibold">初始化 Keiko 实例</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            为新实例创建首个管理员账号，开启账号登录与角色权限管理；也可暂不启用，继续使用单机模式。
          </p>

          <div className="mt-5 rounded-xl bg-secondary px-3.5 py-2.5 text-xs text-muted-foreground">
            <span className="mb-1 block">服务地址</span>
            <span className="break-all font-mono text-foreground">{address}</span>
          </div>

          {isTokenReady && (
            <div className="mt-4 flex items-center gap-2 rounded-xl border border-success/25 bg-success-muted px-3.5 py-2.5 text-xs font-medium text-success">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>已通过 Gateway Token 验证实例管理权限</span>
            </div>
          )}

          <form onSubmit={handleBootstrapSubmit} className="mt-5 space-y-4">
            {!isTokenReady && (
              <div>
                <label htmlFor="setup-gateway-token" className="mb-1.5 flex items-center gap-1.5 text-sm font-medium">
                  <KeyRound className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                  Gateway Token
                </label>
                <div className="relative">
                  <Input
                    ref={tokenInputRef}
                    id="setup-gateway-token"
                    type={showToken ? 'text' : 'password'}
                    value={token}
                    onChange={(event) => { setToken(event.target.value); setError('') }}
                    placeholder="粘贴实例 Gateway Token"
                    autoComplete="off"
                    autoFocus
                    spellCheck={false}
                    disabled={busy}
                    error={!!error}
                    aria-describedby="setup-token-help"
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
                <p id="setup-token-help" className="mt-1.5 text-xs leading-5 text-muted-foreground">
                  默认位于 <code className="break-all">~/.keiko/config/gateway-token</code>（开发环境为 <code className="break-all">~/.keiko-dev/config/gateway-token</code>）。
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div>
                <label htmlFor="setup-username" className="mb-1.5 block text-sm font-medium">
                  管理员用户名
                </label>
                <Input
                  id="setup-username"
                  type="text"
                  value={username}
                  onChange={(event) => { setUsername(event.target.value); setError('') }}
                  placeholder="2–32 位小写字母或数字"
                  autoComplete="username"
                  autoFocus={isTokenReady}
                  spellCheck={false}
                  required
                  disabled={busy}
                  className="h-10 font-mono"
                />
              </div>
              <div>
                <label htmlFor="setup-nickname" className="mb-1.5 block text-sm font-medium">
                  显示昵称
                </label>
                <Input
                  id="setup-nickname"
                  type="text"
                  value={nickname}
                  onChange={(event) => { setNickname(event.target.value); setError('') }}
                  placeholder="例如 管理员"
                  required
                  disabled={busy}
                  className="h-10"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div>
                <label htmlFor="setup-password" className="mb-1.5 block text-sm font-medium">
                  登录密码
                </label>
                <div className="relative">
                  <Input
                    id="setup-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => { setPassword(event.target.value); setError('') }}
                    placeholder="至少 8 位字符"
                    autoComplete="new-password"
                    required
                    disabled={busy}
                    className="h-10 pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((visible) => !visible)}
                    aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    aria-pressed={showPassword}
                    className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              <div>
                <label htmlFor="setup-confirm-password" className="mb-1.5 block text-sm font-medium">
                  确认密码
                </label>
                <div className="relative">
                  <Input
                    id="setup-confirm-password"
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(event) => { setConfirmPassword(event.target.value); setError('') }}
                    placeholder="再次输入密码"
                    autoComplete="new-password"
                    required
                    disabled={busy}
                    className="h-10 pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((visible) => !visible)}
                    aria-label={showConfirmPassword ? '隐藏确认密码' : '显示确认密码'}
                    aria-pressed={showConfirmPassword}
                    className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showConfirmPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            </div>

            {error && (
              <p id="setup-error" role="alert" className="text-xs leading-5 text-destructive">
                {error}
              </p>
            )}

            <div className="space-y-2.5 pt-1">
              <Button
                type="submit"
                size="lg"
                className="w-full gap-2"
                disabled={busy || (!isTokenReady && !token.trim()) || !username.trim() || !nickname.trim() || !password || !confirmPassword}
              >
                {submitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <UserPlus className="h-4 w-4" aria-hidden="true" />
                )}
                {submitting ? '正在创建管理员…' : '创建管理员并进入'}
              </Button>

              <Button
                type="button"
                variant="outline"
                size="lg"
                className="w-full gap-2"
                disabled={busy}
                onClick={() => void handleSkipSetup()}
              >
                {skipping && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                {connected && previouslySkipped
                  ? '返回任务台'
                  : skipping
                    ? '正在进入单机模式…'
                    : '暂不启用，以单机模式继续'}
              </Button>
            </div>

            {!isTokenReady && (
              <div className="pt-1 text-center">
                <Link
                  to="/connect"
                  className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  改为直接打开连接登录页
                </Link>
              </div>
            )}
          </form>
        </section>
      </main>
    </TooltipProvider>
  )
}
