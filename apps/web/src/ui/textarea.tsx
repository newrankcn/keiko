import * as React from 'react'
import { cn } from './utils.js'

export interface TextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  error?: boolean
}

/**
 * 统一多行文本输入组件
 */
export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, error, ...props }, ref) => {
    return (
      <textarea
        className={cn(
          'flex min-h-[60px] w-full rounded-xl border bg-card px-3.5 py-2.5 text-[13px] text-foreground transition-[border-color,box-shadow,background-color] duration-200 ease-[var(--ease-keiko-out)] placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-50 resize-none leading-relaxed',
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
Textarea.displayName = 'Textarea'
