import { useLayoutEffect, useRef, useState } from 'react'
import type { BrowserFrameHeader, BrowserPageView } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'
import { playBrowserVideo } from './browser-webrtc.js'

type Playback = ReturnType<typeof playBrowserVideo>

/** 先建立 Keiko 页面连接再申请媒体票据。仅切页或断线时重建 peer，普通导航等待下一个实际显示帧。 */
export function useBrowserWebRtc(
  clientId: string, connection: { leaseEpoch?: number; retry: number } | undefined, page: BrowserPageView | undefined, publicPort: number | undefined,
) {
  const video = useRef<HTMLVideoElement>(null)
  const [playback, setPlayback] = useState<Playback>()
  const [painted, setPainted] = useState<BrowserFrameHeader>()
  const [error, setError] = useState('')
  const attempts = useRef(0)
  const tabId = page?.dialog ? null : page?.activeTabId
  const epoch = page?.epoch
  const width = page?.viewport?.width
  const height = page?.viewport?.height

  useLayoutEffect(() => {
    const node = video.current
    setPainted(undefined)
    setPlayback(undefined)
    setError('')
    if (!node || !connection || !tabId || !width || !height || !publicPort) return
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
  }, [clientId, connection, tabId, width, height, publicPort])

  useLayoutEffect(() => {
    const node = video.current
    if (!node || !playback || !epoch || !width || !height || !tabId) return
    let cancelled = false
    let callback: number | undefined
    let refresh: ReturnType<typeof setTimeout> | undefined
    const presented = () => {
      if (cancelled || !node.srcObject || !node.videoWidth || !node.videoHeight) return
      clearTimeout(refresh)
      playback.presented()
      attempts.current = 0
      setError('')
      setPainted({ pageEpoch: epoch, width, height, sequence: 1 })
    }
    const waitForFrame = () => {
      if (cancelled) return
      callback = node.requestVideoFrameCallback(presented)
    }
    if (typeof node.requestVideoFrameCallback === 'function') {
      if (node.srcObject) waitForFrame()
      else node.addEventListener('loadedmetadata', waitForFrame, { once: true })
    } else {
      node.addEventListener('loadeddata', presented, { once: true })
      node.addEventListener('timeupdate', presented, { once: true })
    }
    // 静态页可能已在 SSE 前完成精修，必要时重连以索取新关键帧。
    if (node.readyState >= 2) refresh = setTimeout(playback.refresh, 1800)
    return () => {
      cancelled = true
      clearTimeout(refresh)
      if (callback !== undefined) node.cancelVideoFrameCallback(callback)
      node.removeEventListener('loadedmetadata', waitForFrame)
      node.removeEventListener('loadeddata', presented)
      node.removeEventListener('timeupdate', presented)
    }
  }, [playback, epoch, tabId, width, height])

  return { video, peer: playback?.peer, error, painted: painted?.pageEpoch === epoch ? painted : undefined }
}
