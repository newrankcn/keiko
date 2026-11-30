import * as React from 'react'
import { cn } from './utils.js'

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  error?: boolean
}

/**
 * 统一单行输入框组件
 *
 * 遵循规格约束：统一 36px 控件基准高度，清晰的聚焦环与错误态。
 */
export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, error, ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(
          'flex h-[36px] w-full rounded-xl border bg-card px-3.5 py-1 text-[13px] text-foreground transition-[border-color,box-shadow,background-color] duration-200 ease-[var(--ease-keiko-out)] placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-50',
          error
            ? 'border-destructive focus-visible:border-destructive focus-visible:ring-destructive/25'
            : 'border-input hover:border-border-strong',
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }
)
Input.displayName = 'Input'
