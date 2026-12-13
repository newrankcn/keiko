import type { BrowserStateView, UpdateBrowserSelectionInput } from '@keiko/protocol/gateway'
import { Badge } from '../../ui/badge.js'

/** 默认浏览器选择组件，在面板未运行态与浏览器设置页复用；所有实例均以独立持久 Profile 托管启动。 */
export function BrowserSelector({
  state,
  canOperate,
  busy,
  compact = false,
  onSelect,
}: {
  state: BrowserStateView
  canOperate: boolean
  busy: boolean
  compact?: boolean
  onSelect: (input: UpdateBrowserSelectionInput) => void
}) {
  const browsers = state.environment?.browsers ?? []
  if (!browsers.length) return null

  const { selection, status, install } = state
  const isRunning = ['starting', 'running', 'stopping'].includes(status)
  const isInstalling = Boolean(install && ['downloading', 'verifying', 'extracting'].includes(install.status))
  const disabled = !canOperate || busy || isRunning || isInstalling
  const selected = browsers.find(item => item.id === selection.browserId) ?? browsers[0]!

  return (
    <div className={`w-full text-left ${compact ? 'max-w-md space-y-3' : 'space-y-4'}`}>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-foreground">默认浏览器</p>
          {isRunning && <span className="text-[11px] text-muted-foreground">请先停止当前浏览器再切换</span>}
        </div>
        <div className="grid gap-1.5" role="radiogroup" aria-label="默认浏览器">
          {browsers.map(candidate => {
            const active = candidate.id === selected.id
            return (
              <button
                key={candidate.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => {
                  if (!active) onSelect({ browserId: candidate.id })
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors ${
                  active
                    ? 'border-primary bg-primary/5 text-foreground'
                    : 'border-border bg-background/60 text-foreground hover:bg-accent/50'
                } disabled:cursor-default disabled:opacity-65 cursor-pointer`}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-xs font-medium">{candidate.name}</span>
                    {candidate.managed && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">内置托管</Badge>}
                    {candidate.isSystemDefault && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">系统默认</Badge>}
                  </div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">版本 {candidate.version}</p>
                </div>
              </button>
            )
          })}
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        始终以有界面方式启动独立的 {selected.name} 实例（Linux 无桌面环境自动启用私有 Xvfb 虚拟显示），默认 Profile 持久保存在 Gateway 数据目录中，重启后保留登录态。
      </p>
    </div>
  )
}
