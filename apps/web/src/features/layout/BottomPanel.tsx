import { useState, type ReactNode } from 'react'
import { ChevronDown, Maximize2, Minimize2 } from 'lucide-react'
import { IconButton } from '../../ui/icon-button.js'

export const BOTTOM_PANEL_ID = 'workbench-bottom-panel'
const DEFAULT_HEIGHT = 260
const MIN_HEIGHT = 144

export interface BottomPanelProps {
  open: boolean
  maximized: boolean
  onClose: () => void
  onToggleMaximized: () => void
  /** 工具把布局按钮放在自己的工具栏末尾；收起时仍保留工具内容。 */
  renderContent: (layoutActions: ReactNode) => ReactNode
}

/** 工作台中间列下方的布局区域，负责分隔条与面板操作，不管理其中的工具会话。 */
export function BottomPanel({ open, maximized, onClose, onToggleMaximized, renderContent }: BottomPanelProps) {
  const [height, setHeight] = useState(DEFAULT_HEIGHT)
  const layoutActions = <>
    <IconButton type="button" size="icon-sm" aria-label={maximized ? '还原底部面板' : '最大化底部面板'} onClick={onToggleMaximized}>
      {maximized ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
    </IconButton>
    <IconButton type="button" size="icon-sm" aria-label="收起底部面板" onClick={onClose}><ChevronDown className="size-4" /></IconButton>
  </>

  return <section id={BOTTOM_PANEL_ID} aria-label="底部面板" hidden={!open}
    className={`${open ? 'flex' : 'hidden'} ${maximized ? 'absolute inset-0 z-20' : 'relative shrink-0'} min-h-0 flex-col border-t border-border bg-background`}
    style={maximized ? undefined : { height, maxHeight: `min(100%, max(${MIN_HEIGHT}px, calc(100% - 200px)))` }}>
    {open && !maximized && <div role="separator" aria-label="调整底部面板高度" aria-orientation="horizontal" tabIndex={0}
      aria-controls={BOTTOM_PANEL_ID} aria-valuenow={height} aria-valuemin={MIN_HEIGHT}
      className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize touch-none hover:bg-primary/20 focus-visible:bg-primary/20"
      onDoubleClick={() => setHeight(DEFAULT_HEIGHT)}
      onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId) }}
      onPointerMove={event => {
        const handle = event.currentTarget
        if (!handle.hasPointerCapture(event.pointerId) || !handle.parentElement) return
        const { bottom } = handle.parentElement.getBoundingClientRect()
        setHeight(Math.max(MIN_HEIGHT, Math.round(bottom - event.clientY)))
      }}
      onKeyDown={event => {
        const panel = event.currentTarget.parentElement
        if (!panel || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
        event.preventDefault()
        setHeight(Math.max(MIN_HEIGHT, panel.offsetHeight + (event.key === 'ArrowUp' ? 24 : -24)))
      }} />}
    {renderContent(layoutActions)}
  </section>
}
