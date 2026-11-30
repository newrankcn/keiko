import type { ReactNode } from 'react'
import { TooltipProvider } from '../../ui/tooltip.js'
import { Toaster } from '../../ui/sonner.js'

/** 工作台唯一根布局，业务区域及浮层由装配根提供。 */
export function AppFrame({ left, main, right, overlay }: { left: ReactNode; main: ReactNode; right: ReactNode; overlay: ReactNode }) {
  return <TooltipProvider delayDuration={200}>
    <div className="flex h-dvh w-full overflow-hidden bg-background text-foreground font-sans antialiased">
      {left}{main}{right}{overlay}
      <Toaster />
    </div>
  </TooltipProvider>
}
