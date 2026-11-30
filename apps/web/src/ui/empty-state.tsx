import React from 'react'
import type { LucideIcon } from 'lucide-react'
import { cn } from './utils.js'

interface EmptyStateProps {
  icon: LucideIcon
  title: string
  description?: string
  action?: React.ReactNode
  className?: string
}

/**
 * 统一空白状态引导组件
 *
 * 遵循规格第 8 节约束：一个图标、标题、简短说明和至多一个主要动作。
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center p-8 text-center select-none',
        className
      )}
    >
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-border/60 bg-secondary/80 text-muted-foreground shadow-[var(--shadow-keiko-sm)] mb-3.5">
        <Icon className="h-5 w-5" />
      </div>
      <h4 className="text-[14px] font-semibold text-foreground mb-1">
        {title}
      </h4>
      {description && (
        <p className="max-w-xs text-[12px] text-muted-foreground leading-relaxed mb-4">
          {description}
        </p>
      )}
      {action && <div className="mt-1">{action}</div>}
    </div>
  )
}
