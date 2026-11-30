import { useEffect, useState } from 'react'
import { KEIKO_UPDATE_STAGES } from '@keiko/protocol/gateway'
import type { KeikoUpdateOperation, KeikoUpdateStage } from '@keiko/protocol/gateway'
import { AlertCircle, CheckCircle2, Circle, Loader2 } from 'lucide-react'

const stageLabels: Record<KeikoUpdateStage, string> = {
  preparing: '准备更新', checking: '检查版本', installing: '下载并安装',
  staging: '校验更新文件', restarting: '切换并重启服务', verifying: '确认更新结果',
}

/** 只显示实际经过的时间，不以阶段数推算剩余时间。 */
function elapsed(start: string, end: number): string {
  const seconds = Math.max(0, Math.floor((end - Date.parse(start)) / 1000))
  if (!Number.isFinite(seconds)) return '未知'
  if (seconds < 60) return `${seconds} 秒`
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}

/** 按产品展示执行器记录的阶段与耗时；断线保留最后进度，结束或卸载后停止计时。 */
export function SystemUpdateProgress({ operation, active, connectionLost }: {
  operation: KeikoUpdateOperation
  active: boolean
  connectionLost: boolean
}) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active || operation.finishedAt) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active, operation.id, operation.finishedAt])

  const desktop = operation.candidate?.manifest.kind === 'desktop'
  const labels = desktop ? { ...stageLabels, checking: '下载并校验更新包', installing: '准备应用文件',
    staging: '等待原应用退出', restarting: '替换并重新打开应用' } : stageLabels
  const progress = operation.progress
  const latest = progress.at(-1)
  const latestIndex = latest ? KEIKO_UPDATE_STAGES.indexOf(latest.stage) : -1
  const end = operation.finishedAt ? Date.parse(operation.finishedAt) : now
  const failed = operation.state === 'failed' || operation.state === 'interrupted'
  const running = active && operation.state === 'running'
  return <div className="space-y-3">
    <p className="text-muted-foreground" aria-live="off">
      {operation.finishedAt ? '总耗时' : '已用时'} <span className="font-mono tabular-nums">{elapsed(operation.startedAt, end)}</span>
    </p>
    {latest && <>
      <p className="font-medium">
        {connectionLost ? '断线前进度：' : running ? '当前步骤：' : '最后步骤：'}{labels[latest.stage]}
      </p>
      <ol className="grid gap-2 sm:grid-cols-2">
        {KEIKO_UPDATE_STAGES.map((stage, index) => {
          const recordIndex = progress.findIndex((item) => item.stage === stage)
          const record = progress[recordIndex]
          const current = latest.stage === stage
          const completed = Boolean(record && (!current || operation.state === 'succeeded'))
          const unrecorded = !record && (index < latestIndex || operation.state !== 'running')
          const Icon = completed ? CheckCircle2 : current && failed ? AlertCircle :
            current && running && !connectionLost ? Loader2 : Circle
          const label = completed ? '已完成' : unrecorded ? '未执行或未记录' : current ?
            failed ? '未完成' : connectionLost ? '待重连确认' : running ? '进行中' : '收尾中' : '等待'
          const stageEnd = progress[recordIndex + 1]?.startedAt
          return <li key={stage} aria-current={current && running ? 'step' : undefined}
            className={'flex items-center gap-2 rounded-md border p-2.5 ' + (current ? 'border-primary/30 bg-primary/5' : 'border-border')}>
            <Icon aria-hidden="true" className={'h-4 w-4 shrink-0 ' + (current && failed ? 'text-destructive' :
              completed || current ? 'text-primary' : 'text-muted-foreground') + (Icon === Loader2 ? ' animate-spin' : '')} />
            <div className="min-w-0 flex-1">
              <p>{labels[stage]}</p>
              <p className="text-[11px] text-muted-foreground">{label}</p>
            </div>
            {record && <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground" aria-live="off">
              {connectionLost && !stageEnd && !operation.finishedAt ? '待确认' : elapsed(record.startedAt, stageEnd ? Date.parse(stageEnd) : end)}
            </span>}
          </li>
        })}
      </ol>
      {running && latest.stage === 'installing' && <p className="text-muted-foreground">
        {desktop ? '正在准备已校验的应用文件，耗时取决于磁盘速度。' : '此步骤包含下载、解压和安装，耗时取决于网络与磁盘速度。'}
      </p>}
      {running && desktop && latest.stage === 'staging' && <p className="text-muted-foreground">
        正在等待原应用及其后台服务正常退出，完成后才会替换程序。
      </p>}
    </>}
    {connectionLost && <p className="text-muted-foreground">服务连接已中断，正在自动重连；恢复连接后刷新进度。</p>}
  </div>
}
