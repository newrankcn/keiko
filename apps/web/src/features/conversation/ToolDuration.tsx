import { useEffect, useState } from 'react'
import type { ConversationToolView } from '@keiko/protocol/gateway'
import { formatToolDuration } from '../../models/conversation/tool-presentation.js'

/** 展示已确认执行耗时或本次观察后的等待时间；结束及卸载时清理计时器。 */
export function ToolDuration({ tool, active }: { tool: ConversationToolView; active: boolean }) {
  const [elapsed, setElapsed] = useState(0)
  const waiting = active && tool.status === 'running'
  useEffect(() => {
    if (!waiting) return
    const observedAt = performance.now()
    const update = () => setElapsed(performance.now() - observedAt)
    update()
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  }, [waiting, tool.toolCallId])
  const duration = waiting && elapsed < 60_000 ? `${Math.floor(elapsed / 1_000)}s`
    : formatToolDuration(waiting ? elapsed : tool.result?.durationMs)
  if (duration === null) return null
  return <span className="shrink-0 whitespace-nowrap text-muted-foreground tabular-nums"
    title={waiting ? '从本次观察到工具执行状态开始的等待时间，不代表最终执行耗时' : undefined}>
    {waiting ? `已等待约 ${duration}` : `耗时 ${duration}`}
  </span>
}
