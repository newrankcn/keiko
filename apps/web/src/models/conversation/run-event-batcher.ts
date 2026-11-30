import type { RunEvent } from '@keiko/protocol/domain'

/** 正文与思考按帧归并；执行、提交、审批及终态事件立即冲刷。 */
export function createRunEventBatcher(commit: (events: readonly RunEvent[]) => void) {
  let queued: RunEvent[] = []
  let frame: number | null = null
  const cancelFrame = () => {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
  }
  const flush = () => {
    cancelFrame()
    if (!queued.length) return
    const batch = queued
    queued = []
    commit(batch)
  }
  return {
    push(event: RunEvent) {
      queued.push(event)
      if (event.type !== 'model.text_delta' && event.type !== 'model.reasoning_delta') flush()
      else frame ??= requestAnimationFrame(flush)
    },
    flush,
    cancel() { cancelFrame(); queued = [] },
  }
}
