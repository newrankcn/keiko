import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { BrowserFrame } from '@keiko/gateway-client'
import type { BrowserFrameHeader } from '@keiko/protocol/gateway'

/** 将视图坐标映射到已绘制画面的 CSS viewport，拖到边界外时保留合法的末端坐标。 */
export function browserPagePoint(
  rect: { left: number; top: number; width: number; height: number }, viewport: Pick<BrowserFrameHeader, 'width' | 'height'>,
  clientX: number, clientY: number,
): { x: number; y: number } | undefined {
  if (rect.width <= 0 || rect.height <= 0) return undefined
  return {
    x: Math.min(viewport.width - 1, Math.max(0, (clientX - rect.left) * viewport.width / rect.width)),
    y: Math.min(viewport.height - 1, Math.max(0, (clientY - rect.top) * viewport.height / rect.height)),
  }
}

/** 一个 Canvas 只保留最新待解码帧，旧页面或旧连接的解码结果不能覆写当前画面。 */
export function useBrowserCanvas() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [painted, setPainted] = useState<BrowserFrameHeader>()
  const state = useRef({
    generation: 0, pageEpoch: undefined as number | undefined, tabId: undefined as string | null | undefined,
    pending: undefined as BrowserFrame | undefined, drawing: false, sequence: 0,
  })
  const paint = useCallback(async function paintLatest(): Promise<void> {
    const render = state.current
    const frame = render.pending
    if (!frame || render.drawing || !canvas.current || frame.pageEpoch !== render.pageEpoch) return
    render.pending = undefined
    if (frame.sequence <= render.sequence) return
    const generation = render.generation
    render.drawing = true
    try {
      const image = await createImageBitmap(new Blob([new Uint8Array(frame.jpeg)], { type: 'image/jpeg' }))
      try {
        const node = canvas.current
        if (!node || generation !== render.generation || frame.pageEpoch !== render.pageEpoch) return
        const context = node.getContext('2d')
        if (!context) return
        if (node.width !== image.width || node.height !== image.height) {
          node.width = image.width
          node.height = image.height
        }
        context.drawImage(image, 0, 0)
        const first = render.sequence === 0
        render.sequence = frame.sequence
        if (first) {
          const { pageEpoch, width, height, sequence } = frame
          setPainted({ pageEpoch, width, height, sequence })
        }
      } finally { image.close() }
    } catch { /* 解码失败时等待下一张完整帧。 */ }
    finally {
      render.drawing = false
      if (render.pending) void paintLatest()
    }
  }, [])

  const onFrame = useCallback((frame: BrowserFrame) => {
    const render = state.current
    const old = render.pending
    if (render.pageEpoch !== undefined && frame.pageEpoch < render.pageEpoch) return
    if (old && (old.pageEpoch > frame.pageEpoch || old.pageEpoch === frame.pageEpoch && old.sequence >= frame.sequence)) return
    render.pending = frame
    void paint()
  }, [paint])

  const setPage = useCallback((pageEpoch: number | undefined, tabId?: string | null) => {
    const render = state.current
    const tabChanged = tabId !== render.tabId
    if (render.pageEpoch === pageEpoch && !tabChanged) return
    render.generation++
    render.pageEpoch = pageEpoch
    render.tabId = tabId
    render.sequence = 0
    if (pageEpoch === undefined || render.pending && render.pending.pageEpoch < pageEpoch) render.pending = undefined
    if (pageEpoch === undefined || tabChanged) {
      const node = canvas.current
      node?.getContext('2d')?.clearRect(0, 0, node.width, node.height)
      setPainted(undefined)
    }
    void paint()
  }, [paint])

  useLayoutEffect(() => () => {
    state.current.generation++
    state.current.pending = undefined
  }, [])

  return { canvas, painted, onFrame, setPage }
}
