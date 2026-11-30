import { Toaster as Sonner } from 'sonner'
import { useTheme } from '../models/theme/theme-store.js'

type ToasterProps = React.ComponentProps<typeof Sonner>

const DEFAULT_TOAST_OFFSET: ToasterProps['offset'] = { top: 56 }

/**
 * 全局非阻塞 Toast 通知组件
 *
 * 遵循规格约束：替代原生 alert()，仅用于轻量、非阻塞操作反馈；默认居中置于顶栏下方，避免遮挡右上角操作区。
 */
export const Toaster = ({
  position = 'top-center',
  offset = DEFAULT_TOAST_OFFSET,
  mobileOffset = DEFAULT_TOAST_OFFSET,
  ...props
}: ToasterProps) => {
  const { resolvedTheme } = useTheme()

  return (
    <Sonner
      theme={resolvedTheme}
      position={position}
      offset={offset}
      mobileOffset={mobileOffset}
      className="toaster group"
      toastOptions={{
        classNames: {
          toast:
            'group toast group-[.toaster]:bg-popover/95 group-[.toaster]:backdrop-blur-md group-[.toaster]:text-popover-foreground group-[.toaster]:border-border group-[.toaster]:shadow-[var(--shadow-keiko-float)] group-[.toaster]:rounded-2xl group-[.toaster]:text-[13px]',
          description: 'group-[.toast]:text-muted-foreground group-[.toast]:text-[12px]',
          actionButton:
            'group-[.toast]:bg-primary group-[.toast]:text-primary-foreground group-[.toast]:rounded-full group-[.toast]:text-[12px]',
          cancelButton:
            'group-[.toast]:bg-secondary group-[.toast]:text-secondary-foreground group-[.toast]:rounded-full group-[.toast]:text-[12px]',
          error: 'group-[.toast]:border-destructive/40 group-[.toast]:text-destructive',
          success: 'group-[.toast]:border-success/40 group-[.toast]:text-success',
        },
      }}
      {...props}
    />
  )
}
