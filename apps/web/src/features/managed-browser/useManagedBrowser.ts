import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import type { BrowserFrameConnection } from '@keiko/gateway-client'
import { getGatewayHttpError } from '@keiko/protocol/gateway'
import type {
  BrowserControlAction, BrowserCursorImage, BrowserStateView, BrowserViewport,
  InstallManagedBrowserInput, UpdateBrowserSelectionInput,
} from '@keiko/protocol/gateway'
import { gatewayClient, getGatewayToken } from '../../models/gateway/api.js'
import { createUuid } from '../../ui/uuid.js'
import { createBrowserInputQueue } from './browser-input-queue.js'
import { startAndTakeOverBrowser } from './browser-takeover.js'
import { useBrowserVideo, webCodecsPlaybackError } from './useBrowserVideo.js'

/** 将远端主动复制返回的纯文本写入本地剪贴板，剪贴板权限受限时尝试兼容接口。 */
async function writeLocalClipboard(text: string): Promise<void> {
  if (!text) return
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && typeof window !== 'undefined' && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch { /* 权限被拒或未聚焦时回退 execCommand。 */ }
  }
  if (typeof document === 'undefined') return
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const helper = document.createElement('textarea')
  helper.value = text
  helper.setAttribute('readonly', '')
  helper.style.position = 'fixed'
  helper.style.left = '-9999px'
  helper.style.opacity = '0'
  document.body.appendChild(helper)
  try {
    helper.focus()
    helper.select()
    document.execCommand('copy')
  } catch { /* 非交互上下文不支持 execCommand 时静默忽略。 */ }
  finally {
    helper.remove()
    active?.focus?.({ preventScroll: true })
  }
}

/** 管理状态订阅、画面连接和接管租约。服务端拒绝输入时立即通知面板作废组字基准。 */
export function useManagedBrowser(canOperate: boolean, onInputRejected: () => void) {
  const [clientId] = useState(createUuid)
  const [state, setState] = useState<BrowserStateView>()
  const [lease, setLease] = useState<number>()
  const [connectedStream, setConnectedStream] = useState<{ leaseEpoch: number | undefined; retry: number }>()
  const [cursor, setCursor] = useState<BrowserCursorImage | null>(null)
  const [playbackError, setPlaybackError] = useState<string | null>()
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const leaseRef = useRef<number>(undefined)
  const latestState = useRef<BrowserStateView>(undefined)
  const connection = useRef<{ frames: BrowserFrameConnection; input: ReturnType<typeof createBrowserInputQueue> }>(undefined)
  const lifetime = useRef<AbortController>(undefined)
  const operator = useRef(canOperate)
  const probed = useRef(false)
  const statusConnection = useRef(false)
  const statusRetries = useRef(0)
  const operation = useRef(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const running = state?.status === 'running'
  const selkiesBackend = state?.videoBackend === 'selkies'
  const serverSupportsH264 = Boolean(state?.environment?.videoCodecs.includes('h264'))
  const canPlay = selkiesBackend && serverSupportsH264 && playbackError === null
  const clientError = serverSupportsH264 ? playbackError : null
  const captureError = !serverSupportsH264 && (running || state?.status === 'stopped' && state.environment)
    ? state.environment?.issues.includes('video-capture-failed')
      ? 'H.264 采集中断，请停止并重新启动共享浏览器。'
      : '当前 Gateway 无法提供 H.264 画面，请检查托管浏览器环境。'
    : ''
  const writer = canOperate && running && state.restrictions === 'verified' && state.owner.kind === 'user' && state.owner.epoch === lease
  const leaseEpoch = writer ? lease : undefined
  const connected = running && canPlay && connectedStream?.retry === retry && connectedStream.leaseEpoch === leaseEpoch

  const video = useBrowserVideo(canvas, (frameId, heldMs) => {
    connection.current?.frames.sendAck(frameId, heldMs)
  })
  const videoRef = useRef(video)
  videoRef.current = video

  useEffect(() => {
    if (!serverSupportsH264 || !selkiesBackend) return
    setPlaybackError(webCodecsPlaybackError())
  }, [retry, selkiesBackend, serverSupportsH264])

  useEffect(() => {
    if (!running) videoRef.current.reset(false)
  }, [running])

  useLayoutEffect(() => { operator.current = canOperate }, [canOperate])
  useLayoutEffect(() => {
    const controller = new AbortController()
    const token = getGatewayToken()
    lifetime.current = controller
    return () => {
      controller.abort()
      connection.current?.input.cancel()
      connection.current?.frames.close()
      connection.current = undefined
      const heldLease = leaseRef.current
      leaseRef.current = undefined
      if (heldLease !== undefined && token === getGatewayToken()) {
        void gatewayClient.releaseManagedBrowser({ clientId, leaseEpoch: heldLease }).catch(() => undefined)
      }
    }
  }, [clientId])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let retryable = true
    statusConnection.current = true
    void gatewayClient.consumeManagedBrowser((next) => {
      if (controller.signal.aborted) return
      if (statusRetries.current) {
        statusRetries.current = 0
        setError('')
      }
      const previousEpoch = latestState.current?.page.epoch
      if (previousEpoch !== next.page.epoch || next.status !== 'running' || next.restrictions !== 'verified' ||
          next.owner.kind !== 'user' ||
          next.owner.epoch !== leaseRef.current) connection.current?.input.cancel()
      latestState.current = next
      setState(next)
      if (previousEpoch && next.status === 'running' && next.page.epoch !== previousEpoch) {
        setError('')
      }
      if (!probed.current && next.status === 'stopped' && next.environment === null) {
        probed.current = true
        setChecking(true)
        void gatewayClient.detectManagedBrowser(controller.signal).catch(error => {
          if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '浏览器探测失败')
        }).finally(() => { if (!controller.signal.aborted) setChecking(false) })
      }
    }, controller.signal).then(() => {
      if (!controller.signal.aborted) setError('浏览器状态连接已断开，请重新连接。')
    }).catch(error => {
      if (error instanceof GatewayConnectionError &&
          ['GATEWAY_AUTH_REQUIRED', 'PERMISSION_DENIED', 'FORBIDDEN_CORS', 'GATEWAY_PROTOCOL_MISMATCH'].includes(error.code)) retryable = false
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '读取浏览器状态失败')
    }).finally(() => {
      if (!controller.signal.aborted) {
        statusConnection.current = false
        latestState.current = undefined
        connection.current?.input.cancel()
        connection.current?.frames.close()
        setConnectedStream(undefined)
        setCursor(null)
        setState(undefined)
        // 断网时状态和控制通常一起失效。重取快照后再按当前租约恢复，绝不重放输入。
        if (retryable && ++statusRetries.current <= 3) {
          timer = setTimeout(() => setRetry(value => value + 1), statusRetries.current * 500)
        }
      }
    })
    return () => { clearTimeout(timer); controller.abort(); statusConnection.current = false }
  }, [retry])

  useEffect(() => {
    setConnectedStream(undefined)
    setCursor(null)
    if (!running || !canPlay) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0

    const reconnect = (cause?: unknown) => {
      if (!statusConnection.current || controller.signal.aborted) return
      if (cause instanceof GatewayConnectionError && cause.code === 'FORBIDDEN_CORS') {
        setError(`Gateway 未授权当前页面来源（${window.location.origin}）。请核对 gateway.controlUi.allowedOrigins。`)
        return
      }
      if (cause instanceof Error) setError(cause.message)
      if (cause instanceof GatewayConnectionError && cause.code === 'GATEWAY_PROTOCOL_MISMATCH') return
      if (++attempts <= 3) timer = setTimeout(connect, attempts * 500)
      else if (!(cause instanceof Error)) setError('画面连接已断开，请重新连接。')
    }
    const connect = () => {
      const input = leaseEpoch === undefined
        ? { mode: 'view' as const, clientId }
        : { mode: 'control' as const, clientId, leaseEpoch }
      void gatewayClient.connectManagedBrowser(input, {
        onOpen: () => {
          if (controller.signal.aborted) return
          attempts = 0
          setError('')
          videoRef.current.reset(true)
          setConnectedStream({ leaseEpoch, retry })
        },
        onFrame: frame => { if (!controller.signal.aborted) videoRef.current.pushFrame(frame) },
        onPadding: bytes => { if (!controller.signal.aborted) videoRef.current.recordPadding(bytes) },
        onStats: stats => { if (!controller.signal.aborted) videoRef.current.updateServerStats(stats) },
        onCursor: nextCursor => { if (!controller.signal.aborted) setCursor(nextCursor) },
        onClipboard: text => { if (!controller.signal.aborted) void writeLocalClipboard(text) },
        onClose: () => {
          if (controller.signal.aborted) return
          connection.current?.input.cancel()
          connection.current = undefined
          setConnectedStream(undefined)
          setCursor(null)
          reconnect()
        },
        onError: result => {
          if (controller.signal.aborted || result.code === 'BROWSER_PAGE_CHANGED') return
          onInputRejected()
          videoRef.current.recordInputFailure()
          setError(getGatewayHttpError(result.code).message)
        },
      }, controller.signal).then(value => {
        if (controller.signal.aborted) {
          value.close()
        } else {
          const queue = createBrowserInputQueue(value, pageEpoch => {
            const current = latestState.current
            return !controller.signal.aborted && connection.current?.frames === value && operator.current &&
              leaseEpoch !== undefined && leaseRef.current === leaseEpoch && current?.status === 'running' &&
              current.restrictions === 'verified' &&
              current.owner.kind === 'user' && current.owner.epoch === leaseEpoch && current.page.epoch === pageEpoch
          }, () => {
            videoRef.current.recordInputFailure()
            setError('浏览器输入投递失败，正在重新连接。')
          })
          connection.current = { frames: value, input: queue }
          if (value.open) setConnectedStream({ leaseEpoch, retry })
        }
      }).catch(reconnect)
    }

    connect()
    return () => {
      clearTimeout(timer)
      connection.current?.input.cancel()
      controller.abort()
      connection.current = undefined
    }
  }, [canPlay, clientId, leaseEpoch, onInputRejected, retry, running])

  /** 页面共享命令等待 SSE 发布同一结果，避免 HTTP 迟到响应覆盖较新的页面代际。 */
  const request = async (call: (signal: AbortSignal) => Promise<unknown>) => {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || operation.current) return
    operation.current = true
    setBusy(true)
    setError('')
    try { await call(signal) }
    catch (cause) { if (!signal.aborted) setError(cause instanceof Error ? cause.message : '浏览器操作失败') }
    finally { operation.current = false; if (!signal.aborted) setBusy(false) }
  }

  const acquireControl = (options: { start: true; viewport?: BrowserViewport } | { force: boolean }) => request(async signal => {
    if (!canPlay) return
    const token = getGatewayToken()
    const canTakeOver = () => !signal.aborted && operator.current && token === getGatewayToken()
    const takeOver = async (force: boolean) => {
      if (!canTakeOver()) return
      try {
        // 已提交的请求可能在收起侧栏后才返回，保留短暂的收尾时间以取得并释放租约。
        const { leaseEpoch: acquired } = await gatewayClient.takeOverManagedBrowser({ clientId, force }, AbortSignal.timeout(10_000))
        if (canTakeOver()) {
          leaseRef.current = acquired
          setLease(acquired)
        } else if (token === getGatewayToken()) {
          void gatewayClient.releaseManagedBrowser({ clientId, leaseEpoch: acquired }).catch(() => undefined)
        }
      } catch (cause) {
        if (cause instanceof GatewayConnectionError && cause.code === 'BROWSER_BUSY') {
          if (canTakeOver()) setError('浏览器正在被其他用户操作或交接，已保持观看。')
          return
        }
        throw cause
      }
    }
    if ('start' in options) {
      await startAndTakeOverBrowser(
        () => gatewayClient.openManagedBrowser(options.viewport ? { viewport: options.viewport } : {}, signal),
        canTakeOver,
        takeOver,
      )
    } else {
      await takeOver(options.force)
    }
  })
  const release = () => request(async signal => {
    if (lease === undefined) return
    await gatewayClient.releaseManagedBrowser({ clientId, leaseEpoch: lease }, signal)
    leaseRef.current = undefined
    if (!signal.aborted) setLease(undefined)
  })

  return {
    state, connected, busy: busy || checking, writer, canPlay, canvas,
    painted: video.painted?.pageEpoch === state?.page.epoch ? video.painted : undefined,
    hasVideo: video.hasVideo,
    videoSize: video.videoSize,
    readVideoCounters: video.readCounters,
    error: captureError || error || clientError || video.decoderError,
    dismissError: !captureError && !clientError && !video.decoderError && Boolean(error) ? () => setError('') : undefined,
    canReconnect: !state || Boolean(clientError || video.decoderError) || (running && !connected && !captureError),
    cursor: writer && connected ? cursor : null,
    detect: () => request(signal => gatewayClient.detectManagedBrowser(signal)),
    select: (input: UpdateBrowserSelectionInput) => request(signal => gatewayClient.updateManagedBrowserSelection(input, signal)),
    install: (input?: InstallManagedBrowserInput) => request(signal => gatewayClient.installManagedBrowser(input, signal)),
    cancelInstall: () => request(signal => gatewayClient.cancelManagedBrowserInstall(signal)),
    uninstall: () => request(signal => gatewayClient.uninstallManagedBrowser(signal)),
    startAndTakeOver: (viewport?: BrowserViewport) => acquireControl({ start: true, viewport }),
    stop: () => request(signal => gatewayClient.stopManagedBrowser(signal)),
    takeOver: (force: boolean) => acquireControl({ force }),
    release,
    reconnect() {
      setError('')
      setChecking(false)
      setPlaybackError(undefined)
      probed.current = false
      statusRetries.current = 0
      setRetry(value => value + 1)
    },
    send(action: BrowserControlAction, pageEpoch = state?.page.epoch): boolean {
      if (!connected || !pageEpoch || !connection.current) return false
      return connection.current.input.send({ pageEpoch, action })
    },
    setError,
  }
}
