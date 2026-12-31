import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { Check, ChevronRight } from 'lucide-react'
import type { ComponentProps } from 'react'
import { cn } from './utils.js'

export const DropdownMenu = DropdownMenuPrimitive.Root
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger
export const DropdownMenuSub = DropdownMenuPrimitive.Sub
export const DropdownMenuGroup = DropdownMenuPrimitive.Group
export const DropdownMenuLabel = DropdownMenuPrimitive.Label
export const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup

const panelClassName = 'z-50 max-h-[min(22.5rem,var(--radix-dropdown-menu-content-available-height))] min-w-0 overflow-auto overscroll-contain rounded-2xl border border-border bg-popover/95 backdrop-blur-md p-1.5 text-popover-foreground shadow-[var(--shadow-keiko-float)] scrollbar-thin [transform-origin:var(--radix-dropdown-menu-content-transform-origin)] data-[state=closed]:pointer-events-none data-[state=open]:animate-keiko-popover-in data-[state=closed]:animate-keiko-popover-out'
const itemClassName = 'relative flex min-w-0 cursor-default select-none items-center gap-2 rounded-xl px-3 py-2 text-[13px] outline-none transition-colors duration-[var(--duration-keiko-fast)] motion-reduce:transition-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-50'

/** 由 Radix 管理移焦、视口避让和关闭，菜单沿最终定位点展开。 */
export function DropdownMenuContent({ className, sideOffset = 6, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.Content loop collisionPadding={8} sideOffset={sideOffset} className={cn(panelClassName, className)} {...props} />
  </DropdownMenuPrimitive.Portal>
}

/** 可滚动子菜单独立挂载到浮层，避免被父菜单和输入区裁切。 */
export function DropdownMenuSubContent({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.SubContent loop collisionPadding={8} sideOffset={4}
      className={cn(panelClassName, 'max-w-(--radix-dropdown-menu-content-available-width)', className)} {...props} />
  </DropdownMenuPrimitive.Portal>
}

/** 子菜单入口使用 Radix 的打开状态和键盘语义。 */
export function DropdownMenuSubTrigger({ children, className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.SubTrigger>) {
  return <DropdownMenuPrimitive.SubTrigger className={cn(itemClassName, 'data-[state=open]:bg-accent', className)} {...props}>
    {children}<ChevronRight aria-hidden="true" className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
  </DropdownMenuPrimitive.SubTrigger>
}

/** 选中标记与 RadioGroup 的受控值同步。 */
export function DropdownMenuRadioItem({ children, className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
  return <DropdownMenuPrimitive.RadioItem className={cn(itemClassName, 'pr-8 data-[state=checked]:bg-secondary', className)} {...props}>
    {children}
    <DropdownMenuPrimitive.ItemIndicator className="absolute right-2.5 inline-flex items-center">
      <Check aria-hidden="true" className="size-3.5" />
    </DropdownMenuPrimitive.ItemIndicator>
  </DropdownMenuPrimitive.RadioItem>
}

/** 标准下拉菜单项；支持 destructive 等自定义样式覆盖。 */
export function DropdownMenuItem({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Item>) {
  return <DropdownMenuPrimitive.Item className={cn(itemClassName, className)} {...props} />
}

/** 菜单分组分隔线。 */
export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return <DropdownMenuPrimitive.Separator className={cn('my-1 h-px bg-border', className)} {...props} />
}
