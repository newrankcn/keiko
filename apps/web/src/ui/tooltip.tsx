import * as React from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { cn } from './utils.js'

export const TooltipProvider = TooltipPrimitive.Provider
export const Tooltip = TooltipPrimitive.Root
export const TooltipTrigger = TooltipPrimitive.Trigger

export const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        'z-50 overflow-hidden rounded-xl border border-border bg-popover/95 backdrop-blur-md px-2.5 py-1.5 text-[12px] text-popover-foreground shadow-[var(--shadow-keiko-md)] [transform-origin:var(--radix-tooltip-content-transform-origin)] data-[state=delayed-open]:animate-keiko-popover-in data-[state=instant-open]:animate-keiko-popover-in data-[state=closed]:animate-keiko-popover-out select-none pointer-events-none',
        className
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName
