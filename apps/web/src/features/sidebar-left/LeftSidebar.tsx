import type { ReactNode } from 'react'
import { Search, Settings, LogOut, X, Plus } from 'lucide-react'
import { LEFT_SIDEBAR_DEFAULT_WIDTH } from '../../models/layout/sidebar-width.js'
import { IconButton } from '../../ui/icon-button.js'
import { ScrollArea } from '../../ui/scroll-area.js'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../../ui/sheet.js'
import { ThemeToggleButton } from '../../ui/ThemeToggle.js'

/** 搜索词、项目区和智能体对话在两种布局中共用，底栏始终由宿主提供；宽屏下支持传入动态宽度与拖拽手柄。 */
export function LeftSidebar({
  narrow,
  open,
  onOpenChange,
  width = LEFT_SIDEBAR_DEFAULT_WIDTH,
  resizeHandle,
  searchQuery,
  setSearchQuery,
  onOpenSettings,
  onCreateSession,
  onDisconnect,
  children,
}: {
  narrow: boolean; open: boolean; onOpenChange: (open: boolean) => void
  width?: number; resizeHandle?: ReactNode
  searchQuery: string; setSearchQuery: (query: string) => void; children: ReactNode
  onOpenSettings: () => void; onCreateSession: () => void; onDisconnect?: () => void
}) {
  const content = (
      <nav
        data-rail-sort-root
        aria-label="会话列表"
        style={narrow ? undefined : { width }}
        className={`relative border-r border-border bg-sidebar flex flex-col h-full select-none shrink-0 ${narrow ? 'w-full' : ''}`}
      >
        {!narrow && resizeHandle}
        {/* 1. 顶部搜索框 */}
        <div className="px-3 pt-3 pb-2 shrink-0">
          <div className="relative flex items-center">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-3 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索"
              aria-label="搜索项目与会话"
              className="w-full h-8 rounded-full border border-border/80 bg-card/80 pl-8.5 pr-7 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:bg-card focus:border-border-strong focus:ring-2 focus:ring-ring/15 transition-[border-color,background-color,box-shadow] duration-200 ease-[var(--ease-keiko-out)]"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* 使用块布局约束滚动内容，避免长标题撑宽默认表格布局并挤出右侧按钮。 */}
        <ScrollArea className="flex-1 min-h-0 px-2.5 py-1 [&_[data-radix-scroll-area-viewport]>div]:block!">
          <div className="space-y-5 pb-4">{children}</div>
        </ScrollArea>
        <div className="h-[48px] px-3 border-t border-border/80 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex items-center gap-2 px-2.5 py-1.5 rounded-full text-[13px] font-medium text-foreground/80 hover:text-foreground hover:bg-accent/70 active:scale-[0.97] motion-reduce:active:scale-100 transition-[transform,background-color,color] duration-150 ease-[var(--ease-keiko-out)] cursor-pointer"
          >
            <Settings className="h-4 w-4 text-muted-foreground" />
            <span>设置</span>
          </button>

          <div className="flex items-center gap-1">
            <ThemeToggleButton />
            <IconButton aria-label="新建会话选项" tooltip="选择会话配置" size="icon-sm" onClick={onCreateSession}>
              <Plus className="h-3.5 w-3.5" />
            </IconButton>
            {onDisconnect && (
              <IconButton
                aria-label="退出连接"
                size="icon-sm"
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                onClick={onDisconnect}
              >
                <LogOut className="h-3.5 w-3.5" />
              </IconButton>
            )}
          </div>
        </div>
      </nav>
  )
  return narrow ? <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="left" className="p-0 w-[280px]">
      <SheetTitle className="sr-only">侧栏导航</SheetTitle>
      <SheetDescription className="sr-only">浏览项目和会话</SheetDescription>
      {content}
    </SheetContent>
  </Sheet> : content
}
