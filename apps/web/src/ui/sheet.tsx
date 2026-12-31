import * as React from 'react'
import * as SheetPrimitive from '@radix-ui/react-dialog'
import { cva, type VariantProps } from 'class-variance-authority'
import { X } from 'lucide-react'
import { cn } from './utils.js'

export const Sheet = SheetPrimitive.Root
export const SheetTrigger = SheetPrimitive.Trigger
export const SheetClose = SheetPrimitive.Close
export const SheetPortal = SheetPrimitive.Portal

export const SheetOverlay = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Overlay
    className={cn(
      'fixed inset-0 z-50 bg-overlay backdrop-blur-[3px] data-[state=closed]:pointer-events-none! data-[state=open]:animate-keiko-overlay-in data-[state=closed]:animate-keiko-overlay-out',
      className
    )}
    {...props}
    ref={ref}
  />
))
SheetOverlay.displayName = SheetPrimitive.Overlay.displayName

const sheetVariants = cva(
  'fixed z-50 flex flex-col gap-4 bg-card p-4 shadow-[var(--shadow-keiko-float)] data-[state=closed]:pointer-events-none',
  {
    variants: {
      side: {
        top: 'inset-x-0 top-0 rounded-b-2xl border-b border-border data-[state=closed]:animate-keiko-sheet-out-top data-[state=open]:animate-keiko-sheet-in-top',
        bottom:
          'inset-x-0 bottom-0 rounded-t-2xl border-t border-border data-[state=closed]:animate-keiko-sheet-out-bottom data-[state=open]:animate-keiko-sheet-in-bottom',
        left: 'inset-y-0 left-0 h-full w-3/4 rounded-r-2xl border-r border-border data-[state=closed]:animate-keiko-sheet-out-left data-[state=open]:animate-keiko-sheet-in-left sm:max-w-xs overflow-hidden',
        right:
          'inset-y-0 right-0 h-full w-3/4 rounded-l-2xl border-l border-border data-[state=closed]:animate-keiko-sheet-out-right data-[state=open]:animate-keiko-sheet-in-right sm:max-w-sm overflow-hidden',
      },
    },
    defaultVariants: {
      side: 'right',
    },
  }
)

interface SheetContentProps
  extends React.ComponentPropsWithoutRef<typeof SheetPrimitive.Content>,
    VariantProps<typeof sheetVariants> {
  /** 内容区自行排版关闭按钮时隐藏默认右上角悬浮关闭键，避免与顶栏控件重叠。 */
  hideCloseButton?: boolean
}

export const SheetContent = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Content>,
  SheetContentProps
>(({ side = 'right', hideCloseButton = false, className, children, ...props }, ref) => (
  <SheetPortal>
    <SheetOverlay />
    <SheetPrimitive.Content
      ref={ref}
      className={cn(sheetVariants({ side }), className)}
      {...props}
    >
      {children}
      {!hideCloseButton && (
        <SheetPrimitive.Close className="absolute right-3.5 top-3.5 inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-[scale,background-color,color] duration-[var(--duration-keiko-fast)] ease-[var(--ease-keiko-out)] hover:bg-accent hover:text-foreground motion-safe:active:scale-95 motion-reduce:transition-none focus:outline-none focus:ring-2 focus:ring-ring/30 cursor-pointer">
          <X className="h-4 w-4" />
          <span className="sr-only">关闭抽屉</span>
        </SheetPrimitive.Close>
      )}
    </SheetPrimitive.Content>
  </SheetPortal>
))
SheetContent.displayName = SheetPrimitive.Content.displayName

export const SheetHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn('flex flex-col space-y-1 text-left', className)}
    {...props}
  />
)
SheetHeader.displayName = 'SheetHeader'

export const SheetTitle = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Title>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Title
    ref={ref}
    className={cn('text-[15px] font-semibold text-foreground', className)}
    {...props}
  />
))
SheetTitle.displayName = SheetPrimitive.Title.displayName

export const SheetDescription = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Description>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Description
    ref={ref}
    className={cn('text-[12px] text-muted-foreground', className)}
    {...props}
  />
))
SheetDescription.displayName = SheetPrimitive.Description.displayName
