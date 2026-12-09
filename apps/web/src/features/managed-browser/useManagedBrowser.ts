import { useEffect, useRef, useState } from 'react'
import type { BrowserFrame, BrowserFrameConnection } from '@keiko/gateway-client'
import { getGatewayHttpError, type BrowserControlAction, type BrowserStateView } from '@keiko/protocol/gateway'
import { gatewayClient, getGatewayToken } from '../../models/gateway/api.js'
import { createUuid } from '../../ui/uuid.js'

/** 连接和租约以工作台页面为单位。改变面板位置只移动界面，不更换连接。 */
export function useManagedBrowser(canOperate: boolean, onFrame: (frame: BrowserFrame) => void) {
  const [clientId] = useState(createUuid)
  const [state, setState] = useState<BrowserStateView>()
  const [lease, setLease] = useState<number>()
  const [connected, setConnected] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const leaseRef = useRef<number>(undefined)
  const connection = useRef<BrowserFrameConnection>(undefined)
  const lifetime = useRef<AbortController>(undefined)
  const probed = useRef(false)
  const statusConnection = useRef(false)
  const operation = useRef(false)
  const writer = canOperate && state?.status === 'running' && state.owner.kind === 'user' && state.owner.epoch === lease
  const leaseEpoch = writer ? lease : undefined
  const running = state?.status === 'running'

  useEffect(() => {
    const controller = new AbortController()
    const token = getGatewayToken()
    lifetime.current = controller
    return () => {
      controller.abort()
      connection.current?.close()
      if (leaseRef.current !== undefined && token === getGatewayToken()) {
        void gatewayClient.releaseManagedBrowser({ clientId, leaseEpoch: leaseRef.current }).catch(() => undefined)
      }
    }
  }, [clientId])

  useEffect(() => {
    const controller = new AbortController()
    statusConnection.current = true
    void gatewayClient.consumeManagedBrowser((next) => {
      if (controller.signal.aborted) return
      setState(next)
      if (!probed.current && next.status === 'stopped' && next.environment === null) {
        probed.current = true
        setBusy(true)
        void gatewayClient.detectManagedBrowser(controller.signal).catch(error => {
          if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '浏览器探测失败')
        }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
      }
    }, controller.signal).then(() => {
      if (!controller.signal.aborted) setError('浏览器状态连接已断开，请重新连接。')
    }).catch(error => {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '读取浏览器状态失败')
    }).finally(() => {
      if (!controller.signal.aborted) {
        statusConnection.current = false
        connection.current?.close()
        setConnected(false)
        setState(undefined)
      }
    })
    return () => { controller.abort(); statusConnection.current = false }
  }, [retry])

  useEffect(() => {
    setConnected(false)
    if (!running) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const input = leaseEpoch === undefined ? { mode: 'view' as const, clientId } : { mode: 'control' as const, clientId, leaseEpoch }
    const reconnect = () => {
      if (!statusConnection.current || controller.signal.aborted) return
      if (++attempts <= 3) timer = setTimeout(connect, attempts * 500)
      else setError('画面连接已断开，请重新连接。')
    }
    const connect = () => {
      void gatewayClient.connectManagedBrowser(input, {
        onOpen: () => {
          if (controller.signal.aborted) return
          setError('')
          setConnected(true)
        },
        onFrame: frame => { if (!controller.signal.aborted) onFrame(frame) },
        onClose: () => {
          if (controller.signal.aborted) return
          connection.current = undefined
          setConnected(false)
          reconnect()
        },
        onError: result => {
          if (!controller.signal.aborted && result.code !== 'BROWSER_PAGE_CHANGED' && result.code !== 'BROWSER_BUSY') {
            setError(getGatewayHttpError(result.code).message)
          }
        },
      }, controller.signal).then(value => {
        if (controller.signal.aborted) value.close()
        else connection.current = value
      }).catch(error => {
        if (controller.signal.aborted) return
        if (error instanceof Error) setError(error.message)
        reconnect()
      })
    }
    connect()
    return () => { clearTimeout(timer); controller.abort(); connection.current = undefined }
  }, [clientId, leaseEpoch, onFrame, retry, running])

  /** 页面共享命令等待 SSE 发布同一结果，避免 HTTP 迟到响应覆盖较新的页面代际。 */
  const request = async (call: (signal: AbortSignal) => Promise<unknown>) => {
    const signal = lifetime.current?.signal
    if (!signal || operation.current) return
    operation.current = true
    setBusy(true)
    setError('')
    try { await call(signal) }
    catch (cause) { if (!signal.aborted) setError(cause instanceof Error ? cause.message : '浏览器操作失败') }
    finally { operation.current = false; if (!signal.aborted) setBusy(false) }
  }
  const takeOver = (force: boolean) => request(async signal => {
    const next = await gatewayClient.takeOverManagedBrowser({ clientId, force }, signal)
    if (!signal.aborted) {
      leaseRef.current = next.leaseEpoch
      setLease(next.leaseEpoch)
    }
  })
  const release = () => request(async signal => {
    if (lease === undefined) return
    await gatewayClient.releaseManagedBrowser({ clientId, leaseEpoch: lease }, signal)
    leaseRef.current = undefined
    if (!signal.aborted) setLease(undefined)
  })

  return {
    state, connected, busy, error, writer,
    detect: () => request(signal => gatewayClient.detectManagedBrowser(signal)),
    open: () => request(signal => gatewayClient.openManagedBrowser(signal)),
    stop: () => request(signal => gatewayClient.stopManagedBrowser(signal)),
    takeOver, release,
    reconnect() { setError(''); setBusy(false); probed.current = false; setRetry(value => value + 1) },
    send(action: BrowserControlAction, pageEpoch = state?.page.epoch): boolean {
      return Boolean(writer && pageEpoch && connection.current?.send({ pageEpoch, action }))
    },
    setError,
  }
}
