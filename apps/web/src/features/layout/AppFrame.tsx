import { useState, type ReactNode } from 'react'
import { TooltipProvider } from '../../ui/tooltip.js'
import { Toaster } from '../../ui/sonner.js'
import { BottomPanel, type BottomPanelProps } from './BottomPanel.js'

/** 工作台根布局；底部面板只占中间列，最大化不覆盖顶栏或两侧栏。 */
export function AppFrame({ left, header, main, right, bottom, overlay }: {
  left: ReactNode; header?: ReactNode; main: ReactNode; right: ReactNode; overlay: ReactNode
  bottom?: Pick<BottomPanelProps, 'open' | 'onClose' | 'renderContent'>
}) {
  const [bottomMaximized, setBottomMaximized] = useState(false)

  return <TooltipProvider delayDuration={200}>
    <div className="flex h-dvh w-full overflow-hidden bg-background text-foreground font-sans antialiased">
      {left}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {header}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col" inert={bottom?.open && bottomMaximized}>{main}</div>
          {bottom && <BottomPanel {...bottom} maximized={bottomMaximized} onToggleMaximized={() => setBottomMaximized(value => !value)} />}
        </div>
      </div>
      {right}{overlay}
      <Toaster />
    </div>
  </TooltipProvider>
}
