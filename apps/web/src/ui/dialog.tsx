import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { cn } from './utils.js'

export const Dialog = DialogPrimitive.Root
export const DialogTrigger = DialogPrimitive.Trigger
export const DialogPortal = DialogPrimitive.Portal
export const DialogClose = DialogPrimitive.Close

export const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      'fixed inset-0 z-50 bg-overlay backdrop-blur-[3px] data-[state=closed]:pointer-events-none! data-[state=open]:animate-keiko-overlay-in data-[state=closed]:animate-keiko-dialog-overlay-out',
      className
    )}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

/** 在弹窗挂入 Portal 时记录打开前的焦点元素，供未声明 DialogTrigger 的受控弹窗关闭后恢复焦点。 */
const DialogContentBody = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, onOpenAutoFocus, onCloseAutoFocus, ...props }, ref) => {
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const [initialFocus] = React.useState<HTMLElement | null>(() => {
    if (typeof document === 'undefined') return null
    const active = document.activeElement
    return active instanceof HTMLElement && active !== document.body ? active : null
  })
  const previousFocusRef = React.useRef<HTMLElement | null>(initialFocus)

  const handleRef = React.useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node
    if (typeof ref === 'function') ref(node)
    else if (ref) ref.current = node
  }, [ref])

  const handleOpenAutoFocus = React.useCallback((event: Event) => {
    if (typeof document !== 'undefined') {
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== document.body && !contentRef.current?.contains(active)) {
        previousFocusRef.current = active
      }
    }
    onOpenAutoFocus?.(event)
  }, [onOpenAutoFocus])

  const handleCloseAutoFocus = React.useCallback((event: Event) => {
    onCloseAutoFocus?.(event)
    const previousFocus = previousFocusRef.current
    previousFocusRef.current = null
    if (event.defaultPrevented || !previousFocus || !previousFocus.isConnected) return
    if (contentRef.current?.contains(previousFocus)) return
    if (previousFocus.hasAttribute('disabled') || previousFocus.getAttribute('aria-disabled') === 'true') return
    event.preventDefault()
    previousFocus.focus({ preventScroll: true })
  }, [onCloseAutoFocus])

  return (
    <DialogPrimitive.Content
      ref={handleRef}
      onOpenAutoFocus={handleOpenAutoFocus}
      onCloseAutoFocus={handleCloseAutoFocus}
      className={cn(
        'fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 rounded-2xl border border-border bg-card p-6 shadow-[var(--shadow-keiko-float)] data-[state=closed]:pointer-events-none data-[state=open]:animate-keiko-dialog-in data-[state=closed]:animate-keiko-dialog-out',
        className
      )}
      {...props}
    >
      {children}
      <DialogPrimitive.Close className="absolute right-4 top-4 inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-[scale,background-color,color] duration-[var(--duration-keiko-fast)] ease-[var(--ease-keiko-out)] hover:bg-accent hover:text-foreground motion-safe:active:scale-95 motion-reduce:transition-none focus:outline-none focus:ring-2 focus:ring-ring/30 cursor-pointer">
        <X className="h-4 w-4" />
        <span className="sr-only">关闭</span>
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  )
})
DialogContentBody.displayName = 'DialogContentBody'

export const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, ...props }, ref) => (
  <DialogPortal>
    <DialogOverlay />
    <DialogContentBody ref={ref} className={className} {...props}>
      {children}
    </DialogContentBody>
  </DialogPortal>
))
DialogContent.displayName = DialogPrimitive.Content.displayName

export const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      'flex flex-col space-y-1.5 text-left',
      className
    )}
    {...props}
  />
)
DialogHeader.displayName = 'DialogHeader'

export const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      'flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2 pt-2',
      className
    )}
    {...props}
  />
)
DialogFooter.displayName = 'DialogFooter'

export const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      'text-[16px] font-semibold leading-none tracking-tight text-foreground',
      className
    )}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

export const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn('text-[12px] text-muted-foreground leading-relaxed', className)}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName
