import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import type { BrowserFrame, BrowserFrameConnection } from '@keiko/gateway-client'
import { getGatewayHttpError } from '@keiko/protocol/gateway'
import type { BrowserControlAction, BrowserStateView, UpdateBrowserSelectionInput } from '@keiko/protocol/gateway'
import { gatewayClient, getGatewayToken } from '../../models/gateway/api.js'
import { createUuid } from '../../ui/uuid.js'
import { startAndTakeOverBrowser } from './browser-takeover.js'

/** 浏览器标签可见期间持有状态订阅、画面连接和接管租约，卸载时关闭并释放。 */
export function useManagedBrowser(canOperate: boolean, onFrame: (frame: BrowserFrame) => void) {
  const [clientId] = useState(createUuid)
  const [state, setState] = useState<BrowserStateView>()
  const [lease, setLease] = useState<number>()
  const [connectedStream, setConnectedStream] = useState<{ leaseEpoch: number | undefined; retry: number }>()
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const leaseRef = useRef<number>(undefined)
  const latestState = useRef<BrowserStateView>(undefined)
  const connection = useRef<{ frames: BrowserFrameConnection; leaseEpoch: number | undefined }>(undefined)
  const lifetime = useRef<AbortController>(undefined)
  const operator = useRef(canOperate)
  const probed = useRef(false)
  const statusConnection = useRef(false)
  const operation = useRef(false)
  const running = state?.status === 'running'
  const writer = canOperate && running && state.owner.kind === 'user' && state.owner.epoch === lease
  const leaseEpoch = writer ? lease : undefined
  const connected = running && connectedStream?.retry === retry && connectedStream.leaseEpoch === leaseEpoch

  useLayoutEffect(() => { operator.current = canOperate }, [canOperate])
  useLayoutEffect(() => {
    const controller = new AbortController()
    const token = getGatewayToken()
    lifetime.current = controller
    return () => {
      controller.abort()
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
    statusConnection.current = true
    void gatewayClient.consumeManagedBrowser((next) => {
      if (controller.signal.aborted) return
      latestState.current = next
      setState(next)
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
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '读取浏览器状态失败')
    }).finally(() => {
      if (!controller.signal.aborted) {
        statusConnection.current = false
        latestState.current = undefined
        connection.current?.frames.close()
        setConnectedStream(undefined)
        setState(undefined)
      }
    })
    return () => { controller.abort(); statusConnection.current = false }
  }, [retry])

  useEffect(() => {
    setConnectedStream(undefined)
    if (!running) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const input = leaseEpoch === undefined ? { mode: 'view' as const, clientId } : { mode: 'control' as const, clientId, leaseEpoch }
    const reconnect = (cause?: unknown) => {
      if (!statusConnection.current || controller.signal.aborted) return
      if (cause instanceof GatewayConnectionError && cause.code === 'FORBIDDEN_CORS') {
        setError(`Gateway 未授权当前页面来源（${window.location.origin}）。请核对 gateway.controlUi.allowedOrigins。`)
        return
      }
      if (cause instanceof Error) setError(cause.message)
      if (++attempts <= 3) timer = setTimeout(connect, attempts * 500)
      else if (!(cause instanceof Error)) setError('画面连接已断开，请重新连接。')
    }
    const connect = () => {
      void gatewayClient.connectManagedBrowser(input, {
        onOpen: () => {
          if (controller.signal.aborted) return
          setError('')
          setConnectedStream({ leaseEpoch, retry })
        },
        onFrame: frame => { if (!controller.signal.aborted) onFrame(frame) },
        onClose: () => {
          if (controller.signal.aborted) return
          connection.current = undefined
          setConnectedStream(undefined)
          reconnect()
        },
        onError: result => {
          if (!controller.signal.aborted && result.code !== 'BROWSER_PAGE_CHANGED' && result.code !== 'BROWSER_BUSY') {
            setError(getGatewayHttpError(result.code).message)
          }
        },
      }, controller.signal).then(value => {
        if (controller.signal.aborted) value.close()
        else connection.current = { frames: value, leaseEpoch }
      }).catch(reconnect)
    }
    connect()
    return () => { clearTimeout(timer); controller.abort(); connection.current = undefined }
  }, [clientId, leaseEpoch, onFrame, retry, running])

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

  const acquireControl = (options: { start: true } | { force: boolean }) => request(async signal => {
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
      await startAndTakeOverBrowser(() => gatewayClient.openManagedBrowser(signal), canTakeOver, takeOver)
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
    state, connected, busy: busy || checking, error, writer,
    detect: () => request(signal => gatewayClient.detectManagedBrowser(signal)),
    select: (input: UpdateBrowserSelectionInput) => request(signal => gatewayClient.updateManagedBrowserSelection(input, signal)),
    startAndTakeOver: () => acquireControl({ start: true }),
    stop: () => request(signal => gatewayClient.stopManagedBrowser(signal)),
    takeOver: (force: boolean) => acquireControl({ force }),
    release,
    reconnect() { setError(''); setChecking(false); probed.current = false; setRetry(value => value + 1) },
    send(action: BrowserControlAction, pageEpoch = state?.page.epoch): boolean {
      const current = latestState.current
      const heldLease = leaseRef.current
      const stream = connection.current
      if (!operator.current || !stream || heldLease === undefined || stream.leaseEpoch !== heldLease) return false
      if (current?.status !== 'running' || current.owner.kind !== 'user' || current.owner.epoch !== heldLease) return false
      if (!pageEpoch || current.page.epoch !== pageEpoch) return false
      return stream.frames.send({ pageEpoch, action })
    },
    setError,
  }
}
