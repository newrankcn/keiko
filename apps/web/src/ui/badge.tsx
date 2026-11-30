import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from './utils.js'

export const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors duration-150 border select-none',
  {
    variants: {
      variant: {
        default:
          'border-transparent bg-primary-muted text-primary',
        secondary:
          'border-transparent bg-secondary text-secondary-foreground',
        outline:
          'border-border text-muted-foreground bg-card',
        destructive:
          'border-destructive/20 bg-destructive-muted text-destructive',
        warning:
          'border-warning/20 bg-warning-muted text-warning',
        success:
          'border-success/20 bg-success-muted text-success',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

/**
 * 离散状态徽章组件
 *
 * 遵循规格第 8 节约束：只用于离散业务状态展示，统一使用语义 token。
 */
export function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />
}
