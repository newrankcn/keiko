import { Monitor, Moon, Sun } from 'lucide-react'
import { useTheme, type ThemeMode } from '../models/theme/theme-store.js'
import { IconButton } from './icon-button.js'
import { cn } from './utils.js'

const THEME_OPTIONS: readonly {
  value: ThemeMode
  label: string
  description: string
  icon: typeof Sun
}[] = [
  { value: 'light', label: '浅色', description: '冰川白昼', icon: Sun },
  { value: 'dark', label: '深色', description: '深海暗黑', icon: Moon },
  { value: 'system', label: '跟随系统', description: '自动同步系统外观', icon: Monitor },
]

const NEXT_LABEL: Record<ThemeMode, string> = {
  light: '深色',
  dark: '跟随系统',
  system: '浅色',
}

/**
 * 紧凑型双主题循环切换按钮，供左侧栏底栏与连接页右上角复用。
 */
export function ThemeToggleButton({
  className,
  tooltipSide = 'top',
}: {
  className?: string
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
}) {
  const { mode, resolvedTheme, cycleMode } = useTheme()
  const current = THEME_OPTIONS.find((item) => item.value === mode) ?? THEME_OPTIONS[2]
  const Icon = current.icon
  const tooltip = `外观：${current.label}${mode === 'system' ? `（当前${resolvedTheme === 'dark' ? '深色' : '浅色'}）` : ''} · 点击切换为${NEXT_LABEL[mode]}`

  return (
    <IconButton
      type="button"
      size="icon-sm"
      tooltipSide={tooltipSide}
      aria-label={`切换外观主题，当前为${current.label}`}
      tooltip={tooltip}
      onClick={cycleMode}
      className={cn('h-7 w-7 text-muted-foreground hover:text-foreground', className)}
    >
      <Icon
        key={mode}
        aria-hidden="true"
        className="h-3.5 w-3.5 transition-transform duration-200 ease-[var(--ease-keiko-spring)]"
      />
    </IconButton>
  )
}

/**
 * 三段圆润胶囊外观选择器，用于系统设置页显式切换浅色、深色或跟随系统。
 */
export function ThemeModeSelector({ className }: { className?: string }) {
  const { mode, setMode } = useTheme()

  return (
    <div
      role="radiogroup"
      aria-label="外观主题模式"
      className={cn(
        'inline-grid grid-cols-3 gap-1 rounded-2xl border border-border bg-secondary/70 p-1',
        className,
      )}
    >
      {THEME_OPTIONS.map((option) => {
        const Icon = option.icon
        const active = mode === option.value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => setMode(option.value)}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-medium transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
              active
                ? 'bg-card text-foreground shadow-[var(--shadow-keiko-sm)]'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}
