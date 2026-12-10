import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Link2, Shield } from 'lucide-react'
import type { BrowserConnectionMode, BrowserStateView, UpdateBrowserSelectionInput } from '@keiko/protocol/gateway'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { browserRemoteDebuggingUrl } from './BrowserDiagnostics.js'

/** 默认浏览器与接入模式选择组件，在面板未运行态与浏览器设置页复用；零复制直连时提供精准开启引导。 */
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
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => {
    if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current)
  }, [])

  const browsers = state.environment?.browsers ?? []
  if (!browsers.length) return null

  const { selection, status } = state
  const isRunning = ['starting', 'running', 'stopping'].includes(status)
  const disabled = !canOperate || busy || isRunning
  const selected = browsers.find(item => item.id === selection.browserId) ?? browsers[0]!
  const inspectUrl = browserRemoteDebuggingUrl(selected.product)
  const supportsAttach = selected.id !== 'custom'

  const copyInspectUrl = async () => {
    try {
      await navigator.clipboard.writeText(inspectUrl)
    } catch {
      /* 剪贴板不可用时保留页面内明文代码供手动复制。 */
    }
    setCopied(true)
    if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current)
    copiedTimer.current = setTimeout(() => setCopied(false), 1800)
  }

  const pickMode = (mode: BrowserConnectionMode) => {
    if (disabled || selection.mode === mode) return
    onSelect({ browserId: selected.id, mode })
  }

  return (
    <div className={`w-full text-left ${compact ? 'max-w-md space-y-3' : 'space-y-4'}`}>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-foreground">默认浏览器</p>
          {isRunning && <span className="text-[11px] text-muted-foreground">请先断开或停止当前浏览器再切换</span>}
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
                    {candidate.isSystemDefault && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">系统默认</Badge>}
                  </div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">版本 {candidate.version}</p>
                </div>
                {selection.mode === 'attach' && candidate.id !== 'custom' && (
                  <Badge variant={candidate.attachReady ? 'success' : 'secondary'} className="shrink-0 text-[10px]">
                    {candidate.attachReady
                      ? '调试已就绪'
                      : candidate.attachIssue === 'permission-denied'
                        ? '无读取权限'
                        : '未开启调试'}
                  </Badge>
                )}
              </button>
            )
          })}
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium text-foreground">数据与接入方式</p>
        <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="浏览器接入方式">
          <button
            type="button"
            role="radio"
            aria-checked={selection.mode === 'attach'}
            disabled={disabled || !supportsAttach}
            onClick={() => pickMode('attach')}
            className={`rounded-xl border p-2.5 text-left transition-colors ${
              selection.mode === 'attach'
                ? 'border-primary bg-primary/5'
                : 'border-border bg-background/60 hover:bg-accent/50'
            } disabled:cursor-default disabled:opacity-60 cursor-pointer`}
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
              <span>复用当前浏览器</span>
            </div>
            <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
              不复制数据，直连当前运行浏览器复用登录态。
            </p>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={selection.mode === 'managed'}
            disabled={disabled || !selected.managedReady}
            onClick={() => pickMode('managed')}
            className={`rounded-xl border p-2.5 text-left transition-colors ${
              selection.mode === 'managed'
                ? 'border-primary bg-primary/5'
                : 'border-border bg-background/60 hover:bg-accent/50'
            } disabled:cursor-default disabled:opacity-60 cursor-pointer`}
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Shield className="size-3.5 shrink-0" aria-hidden="true" />
              <span>独立托管实例</span>
            </div>
            <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
              使用 Keiko 默认持久 Profile，登录态自动保留，与日常浏览器隔离。
            </p>
          </button>
        </div>
      </div>

      {selection.mode === 'attach' && !isRunning && !selected.attachReady && selected.attachIssue === 'permission-denied' && (
        <div className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs">
          <p className="font-medium text-foreground">无法读取 {selected.name} 调试端口（macOS 权限受限）</p>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            即使已在浏览器中开启远程调试，macOS 应用数据保护也会阻止未授权的终端（如 VS Code 内置终端）读取浏览器的 <code className="text-foreground">DevToolsActivePort</code> 文件。
          </p>
          <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-muted-foreground">
            <li>打开 macOS「系统设置 → 隐私与安全性 → 完全磁盘访问权限」（或「来自其他 App 的数据」）；</li>
            <li>允许启动 Keiko Gateway 的终端应用（如 Visual Studio Code / Terminal），重启该终端并重开 Gateway 后点击「重新检测」。</li>
          </ol>
          {canOperate && selected.managedReady && (
            <div className="pt-0.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => pickMode('managed')}
                className="text-[11px] text-primary underline underline-offset-2 hover:opacity-80 disabled:opacity-50 cursor-pointer"
              >
                暂不调整系统权限，改用独立托管实例
              </button>
            </div>
          )}
        </div>
      )}

      {selection.mode === 'attach' && !isRunning && !selected.attachReady && selected.attachIssue !== 'permission-denied' && (
        <div className="space-y-2 rounded-xl border border-border bg-muted/40 p-3 text-xs">
          <p className="font-medium text-foreground">开启 {selected.name} 远程调试（零复制直连）</p>
          <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-muted-foreground">
            <li>在正在运行的 {selected.name} 地址栏打开下方页面并勾选允许远程调试：</li>
            <li>完成后点击「重新检测」，再点「连接并接管」（首次连接请在浏览器弹窗中点击「允许」）。</li>
          </ol>
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-border bg-background px-2 py-1 text-[11px] text-foreground">
              {inspectUrl}
            </code>
            <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2 text-xs" onClick={() => void copyInspectUrl()}>
              {copied ? <Check className="mr-1 size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> : <Copy className="mr-1 size-3.5" aria-hidden="true" />}
              {copied ? '已复制' : '复制地址'}
            </Button>
          </div>
          {canOperate && selected.managedReady && (
            <div className="pt-0.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => pickMode('managed')}
                className="text-[11px] text-primary underline underline-offset-2 hover:opacity-80 disabled:opacity-50 cursor-pointer"
              >
                暂不开启远程调试，改用独立托管实例
              </button>
            </div>
          )}
        </div>
      )}

      {selection.mode === 'attach' && (
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          直连模式会复用宿主机当前 {selected.name} 的真实登录态与标签页，断开连接不会关闭本机浏览器。请仅在可信环境使用。
        </p>
      )}
      {selection.mode === 'managed' && (
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          托管模式始终以有界面方式运行 {selected.name}（Linux 无桌面环境自动启用私有 Xvfb 虚拟显示），默认 Profile 持久保存在 Gateway 数据目录中，重启后保留登录态。
        </p>
      )}
    </div>
  )
}
