import { useState } from 'react'
import { ClipboardList, Loader2, Play } from 'lucide-react'
import type { RunPlanChange } from '../../models/conversation/run-plans.js'
import { Button } from '../../ui/button.js'

/** 回复尾部保留当轮保存时的摘要；预览与实施由宿主按稳定计划 ID 定位当前文档。 */
export function RunPlanCard({ change, onPreview, onImplement }: {
  change: RunPlanChange
  onPreview: () => void
  onImplement?: () => Promise<boolean>
}) {
  const { plan, result } = change
  const [implementing, setImplementing] = useState(false)
  const implement = async () => {
    if (!onImplement || implementing) return
    setImplementing(true)
    try { await onImplement() } finally { setImplementing(false) }
  }
  return <section aria-label="本轮保存的方案" className="min-w-0 overflow-hidden rounded-xl border border-border bg-muted/30">
    <button type="button" aria-label={`查看方案：${plan.title}`} onClick={onPreview}
      className="block w-full min-w-0 cursor-pointer space-y-1 px-3.5 py-2.5 text-left hover:bg-accent/50 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-ring">
      <span className="flex items-center gap-2">
        <ClipboardList aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={plan.title}>{plan.title}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground">{result === 'created' ? '已创建' : '已更新'}</span>
      </span>
      <span className="block truncate pl-6 text-[12px] text-muted-foreground" title={plan.fileName}>{plan.fileName}</span>
    </button>
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3.5 pb-2.5">
      <span className="text-[11px] text-muted-foreground">随会话删除</span>
      <Button type="button" size="sm" className="ml-auto gap-1.5" disabled={!onImplement || implementing} onClick={() => void implement()}>
        {implementing ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : <Play aria-hidden="true" className="size-3.5" />}
        {implementing ? '正在发起…' : '实施'}
      </Button>
    </div>
  </section>
}
