import { Loader2, Plug, RefreshCw, Sparkles, Terminal, X } from 'lucide-react'
import type { useSlashCommands } from './useSlashCommands.js'

/** 与输入框共享焦点的 / 菜单；按来源分组，禁用的 MCP 保留原因并跳过键盘选择。 */
export function SlashCommandMenu({ menu }: { menu: ReturnType<typeof useSlashCommands> }) {
  if (!menu.open) return null
  const groups = menu.groups.filter((kind) => !menu.scope || kind === menu.scope)
  return (
    <div
      className="absolute bottom-full left-0 z-30 mb-2 flex max-h-[min(400px,45dvh)] w-full flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-[var(--shadow-keiko-float)] [transform-origin:bottom_center] motion-safe:animate-keiko-popover-in"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-xs">
        <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="min-w-0 flex-1 font-medium">{menu.title}</span>
        {menu.groups.length > 1 && <button type="button" tabIndex={-1} aria-label="刷新列表" disabled={menu.loading}
          onClick={menu.retry} className="rounded p-1 hover:bg-secondary disabled:opacity-40"><RefreshCw className={`size-3.5 ${menu.loading ? 'motion-safe:animate-spin' : ''}`} /></button>}
        <button type="button" tabIndex={-1} aria-label="关闭指令菜单" onClick={menu.close} className="rounded p-1 hover:bg-secondary"><X className="h-3.5 w-3.5" /></button>
      </div>
      <div id={menu.listId} role="listbox" aria-label={menu.title} aria-busy={menu.loading} className="min-h-0 overflow-y-auto overscroll-contain p-1.5">
        {!groups.length && <p role="status" className="px-3 py-2 text-xs text-muted-foreground">当前会话不支持此类指令</p>}
        {groups.map((kind) => {
          const entries = menu.entries.filter((entry) => entry.kind === kind)
          const label = kind === 'command' ? '内部指令' : kind === 'skill' ? '技能' : 'MCP'
          const loading = kind !== 'command' && menu.loading
          const error = kind === 'skill' ? menu.skillError : kind === 'mcp' ? menu.mcpError : null
          const Icon = kind === 'command' ? Terminal : kind === 'skill' ? Sparkles : Plug
          return (
            <div key={kind} role="group" aria-label={label}>
              <div className="px-3 py-1.5 text-[11px] font-medium text-muted-foreground">{label}</div>
              {loading ? <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"><Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />正在加载{label}…</div>
                : error ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{error}</p>
                  : entries.length === 0 ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">没有匹配的{label}</p>
                    : entries.map((entry) => {
                      const index = menu.entries.indexOf(entry)
                      const name = kind === 'command' ? entry.name : `/${kind}:${entry.name}`
                      return (
                        <button key={entry.id} id={`${menu.listId}-${index}`} type="button" role="option" tabIndex={-1}
                          aria-selected={entry.id === menu.activeEntry?.id} aria-disabled={Boolean(entry.disabledReason)} disabled={Boolean(entry.disabledReason)}
                          title={`${name}\n${entry.disabledReason ?? entry.description}`} onClick={() => menu.select(entry)}
                          className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-xs hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50 ${entry.id === menu.activeEntry?.id ? 'bg-secondary' : ''}`}>
                          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{name}</span>
                            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{entry.disabledReason ?? entry.description}</span>
                          </span>
                        </button>
                      )
                    })}
            </div>
          )
        })}
      </div>
      <div className="shrink-0 border-t border-border px-3 py-2 text-[10px] text-muted-foreground">
        ↑↓ 选择 · Enter / Tab 填入 · Esc 关闭
      </div>
    </div>
  )
}
