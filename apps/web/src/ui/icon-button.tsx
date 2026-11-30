import * as React from 'react'
import { Button, type ButtonProps } from './button.js'
import { Tooltip, TooltipContent, TooltipTrigger } from './tooltip.js'
import { cn } from './utils.js'

export interface IconButtonProps extends ButtonProps {
  /** 可访问名称（强制必填，无障碍访问） */
  'aria-label': string
  /** 悬停提示文案（若不传则默认展示 aria-label） */
  tooltip?: string
  /** 提示展开方向，默认在上方；靠近裁切容器边缘时可改为朝内展开。 */
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
  /** 图标按钮尺寸，默认 32x32px，满足规格约束 */
  size?: 'icon' | 'icon-sm' | 'icon-lg'
}

/**
 * 规范图标按钮组件
 *
 * 强制绑定 aria-label 与 Tooltip，固定尺寸，无视觉文字挤压风险。
 */
export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      'aria-label': ariaLabel,
      tooltip,
      tooltipSide,
      size = 'icon',
      variant = 'ghost',
      className,
      children,
      ...props
    },
    ref
  ) => {
    const tipText = tooltip || ariaLabel

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            ref={ref}
            aria-label={ariaLabel}
            size={size}
            variant={variant}
            className={cn('shrink-0 rounded-full', className)}
            {...props}
          >
            {children}
          </Button>
        </TooltipTrigger>
        <TooltipContent side={tooltipSide}>{tipText}</TooltipContent>
      </Tooltip>
    )
  }
)
IconButton.displayName = 'IconButton'
