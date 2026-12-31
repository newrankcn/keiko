import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from './utils.js'

export const buttonVariants = cva(
  'inline-flex items-center justify-center whitespace-nowrap rounded-xl text-[13px] font-medium transition-[transform,scale,background-color,border-color,color,box-shadow,opacity] duration-[var(--duration-keiko-fast)] ease-[var(--ease-keiko-out)] motion-safe:active:scale-[0.97] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 select-none cursor-pointer',
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-[var(--shadow-keiko-sm)] hover:bg-primary/90 active:bg-primary/95',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-accent hover:text-accent-foreground',
        outline:
          'border border-border bg-card text-foreground shadow-[var(--shadow-keiko-sm)] hover:border-border-strong hover:bg-accent/70 hover:text-accent-foreground',
        ghost:
          'text-foreground hover:bg-accent/75 hover:text-accent-foreground',
        destructive:
          'bg-destructive text-destructive-foreground shadow-[var(--shadow-keiko-sm)] hover:bg-destructive/90',
        link: 'text-primary underline-offset-4 hover:underline p-0 h-auto motion-safe:active:scale-100',
      },
      size: {
        default: 'h-[36px] px-4 py-1.5',
        sm: 'h-[28px] px-3 text-[12px] rounded-lg',
        lg: 'h-[40px] px-5 text-[14px] rounded-xl',
        icon: 'h-[32px] w-[32px] p-0 rounded-full',
        'icon-sm': 'h-[28px] w-[28px] p-0 rounded-full',
        'icon-lg': 'h-[36px] w-[36px] p-0 rounded-full',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

/**
 * 统一基础按钮组件
 *
 * 遵循规格第 8 节约束：同一区域最多一个实心主按钮，控件默认高度 36px。
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => {
    return (
      <button
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = 'Button'
