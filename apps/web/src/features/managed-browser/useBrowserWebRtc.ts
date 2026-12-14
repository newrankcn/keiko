import { useLayoutEffect, useRef, useState } from 'react'
import type { BrowserPageView, BrowserViewport } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'
import { playBrowserVideo } from './browser-webrtc.js'

type Playback = ReturnType<typeof playBrowserVideo>

const RESIZE_SETTLE_TIMEOUT_MS = 800

/** 已在客户端呈现并校验的页面代际与 CSS 视口，用于将指针与滚轮精确映射到对应代际。 */
export interface PaintedBrowserViewport extends BrowserViewport {
  readonly pageEpoch: number
}

/** 先建立 Keiko 页面连接再申请媒体票据。切页或断线才重建 peer，同页缩放与导航保持连接并等待新帧。 */
export function useBrowserWebRtc(
  clientId: string,
  connection: { leaseEpoch?: number; retry: number } | undefined,
  page: BrowserPageView | undefined,
  publicPort: number | undefined,
  canResize = false,
) {
  const video = useRef<HTMLVideoElement>(null)
  const [playback, setPlayback] = useState<Playback>()
  const [painted, setPainted] = useState<PaintedBrowserViewport>()
  const [videoSize, setVideoSize] = useState<BrowserViewport>()
  const [error, setError] = useState('')
  const attempts = useRef(0)
  const tabId = page?.dialog ? null : page?.activeTabId
  const epoch = page?.epoch
  const width = page?.viewport?.width
  const height = page?.viewport?.height
  const hasViewport = Boolean(width && height)

  useLayoutEffect(() => {
    const node = video.current
    setPainted(undefined)
    setVideoSize(undefined)
    setPlayback(undefined)
    setError('')
    if (!node || !connection || !tabId || !hasViewport || !publicPort) return
    let disposed = false
    let current: Playback | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    attempts.current = 0
    const start = () => {
      if (disposed) return
      try {
        current = playBrowserVideo(node, {
          publicPort,
          connect: (handlers, signal) => gatewayClient.connectManagedBrowserSignaling(clientId, handlers, signal),
          failed(message) {
            if (disposed) return
            setPainted(undefined)
            setVideoSize(undefined)
            setPlayback(undefined)
            const count = ++attempts.current
            if (count > 3) return setError(message)
            setError(message + ' 正在重连（' + count + '/3）…')
            timer = setTimeout(start, count * 500)
          },
        })
        setPlayback(current)
      } catch {
        setError('无法创建 WebRTC 连接，请检查浏览器支持。')
      }
    }
    start()
    return () => {
      disposed = true
      clearTimeout(timer)
      current?.close()
    }
  }, [clientId, connection, tabId, hasViewport, publicPort])

  // 仅控制端通过 Selkies WebRTC input 通道同步权威视口；建连后首次补发也是幂等对齐保障。
  useLayoutEffect(() => {
    if (!playback || !canResize || !width || !height) return
    playback.resize(width, height)
  }, [playback, canResize, width, height])

  useLayoutEffect(() => {
    const node = video.current
    if (!node || !playback || !epoch || !width || !height || !tabId) return
    let cancelled = false
    let callback: number | undefined
    let refresh: ReturnType<typeof setTimeout> | undefined
    let mismatchFallback: ReturnType<typeof setTimeout> | undefined

    const matchesTarget = () =>
      Math.abs(node.videoWidth - width) <= 2 && Math.abs(node.videoHeight - height) <= 2

    const commit = () => {
      if (cancelled || !node.srcObject || !node.videoWidth || !node.videoHeight) return
      clearTimeout(refresh)
      clearTimeout(mismatchFallback)
      playback.presented()
      attempts.current = 0
      setError('')
      setVideoSize(current =>
        current?.width === node.videoWidth && current.height === node.videoHeight
          ? current
          : { width: node.videoWidth, height: node.videoHeight },
      )
      setPainted({ pageEpoch: epoch, width, height })
    }

    const waitForFrame = () => {
      if (cancelled) return
      if (typeof node.requestVideoFrameCallback === 'function') {
        callback = node.requestVideoFrameCallback(checkFrame)
      }
    }

    const checkFrame = () => {
      if (cancelled) return
      if (!node.srcObject || !node.videoWidth || !node.videoHeight) {
        waitForFrame()
        return
      }
      setVideoSize(current =>
        current?.width === node.videoWidth && current.height === node.videoHeight
          ? current
          : { width: node.videoWidth, height: node.videoHeight },
      )
      if (matchesTarget()) {
        commit()
        return
      }
      // 分辨率切换瞬间仍可能解码到旧尺寸缓冲帧；先等待目标尺寸帧到达，超时后兜底提交防止交互卡死。
      if (mismatchFallback === undefined) {
        mismatchFallback = setTimeout(commit, RESIZE_SETTLE_TIMEOUT_MS)
      }
      waitForFrame()
    }

    const onResize = () => {
      if (cancelled || !node.srcObject || !node.videoWidth || !node.videoHeight) return
      setVideoSize(current =>
        current?.width === node.videoWidth && current.height === node.videoHeight
          ? current
          : { width: node.videoWidth, height: node.videoHeight },
      )
      if (matchesTarget()) commit()
    }

    node.addEventListener('resize', onResize)
    if (typeof node.requestVideoFrameCallback === 'function') {
      if (node.srcObject) waitForFrame()
      else node.addEventListener('loadedmetadata', waitForFrame, { once: true })
    } else {
      node.addEventListener('loadeddata', checkFrame, { once: true })
      node.addEventListener('timeupdate', checkFrame)
    }
    // 静态页可能已在 SSE 前完成精修，或 Wayland 缩放重启编码期间短暂停帧，超时后重连以索取新关键帧。
    if (node.readyState >= 2) refresh = setTimeout(playback.refresh, 2500)
    return () => {
      cancelled = true
      clearTimeout(refresh)
      clearTimeout(mismatchFallback)
      if (callback !== undefined) node.cancelVideoFrameCallback(callback)
      node.removeEventListener('resize', onResize)
      node.removeEventListener('loadedmetadata', waitForFrame)
      node.removeEventListener('loadeddata', checkFrame)
      node.removeEventListener('timeupdate', checkFrame)
    }
  }, [playback, epoch, tabId, width, height])

  return {
    video,
    peer: playback?.peer,
    error,
    videoSize,
    hasVideo: videoSize !== undefined,
    painted: painted?.pageEpoch === epoch ? painted : undefined,
  }
}
