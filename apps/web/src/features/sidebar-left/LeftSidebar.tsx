import { useState, type ReactNode } from 'react'
import { KeyRound, LogOut, Search, Settings, ShieldAlert, X } from 'lucide-react'
import { useAuth } from '../auth/usePermission.js'
import { ChangePasswordDialog } from '../auth/ChangePasswordDialog.js'
import { UserAvatar, getPrincipalDisplayMeta } from '../auth/UserAvatar.js'
import { LEFT_SIDEBAR_DEFAULT_WIDTH } from '../../models/layout/sidebar-width.js'
import { IconButton } from '../../ui/icon-button.js'
import { ScrollArea } from '../../ui/scroll-area.js'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from '../../ui/sheet.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js'

/** 搜索词、项目区和智能体对话在两种布局中共用，底栏始终由宿主提供；宽屏下支持传入动态宽度与拖拽手柄。 */
export function LeftSidebar({
  narrow,
  open,
  onOpenChange,
  onCloseAutoFocus,
  width = LEFT_SIDEBAR_DEFAULT_WIDTH,
  resizeHandle,
  searchQuery,
  setSearchQuery,
  automationsNav,
  updateAction,
  onOpenSettings,
  onDisconnect,
  children,
}: {
  narrow: boolean; open: boolean; onOpenChange: (open: boolean) => void
  /** 窄屏抽屉退场后由宿主决定焦点落点。 */
  onCloseAutoFocus?: (event: Event) => void
  width?: number; resizeHandle?: ReactNode
  searchQuery: string; setSearchQuery: (query: string) => void; children: ReactNode
  /** 宿主按能力与权限装配的可选「自动化」导航入口。 */
  automationsNav?: ReactNode
  /** 宿主按权限与更新状态装配的可选入口，放在设置按钮左侧。 */
  updateAction?: ReactNode
  onOpenSettings: () => void
  onDisconnect?: (options?: { revokeAll?: boolean }) => void
}) {
  const { principal } = useAuth()
  const [changePasswordOpen, setChangePasswordOpen] = useState(false)
  const displayMeta = principal ? getPrincipalDisplayMeta(principal) : null

  const content = (
      <nav
        data-rail-sort-root
        aria-label="会话列表"
        style={narrow ? undefined : { width }}
        className={`relative border-r border-border bg-sidebar flex flex-col h-full select-none shrink-0 ${narrow ? 'w-full' : ''}`}
      >
        {!narrow && resizeHandle}
        {/* macOS 桌面端预留与顶栏等高的交通灯安全区与窗口拖拽区，普通浏览器与 Windows 下隐藏。 */}
        <div className={`desktop-mac-sidebar-drag shrink-0 ${narrow ? '' : 'desktop-drag-region'}`} aria-hidden="true" />
        {/* 1. 顶部搜索框；窄屏抽屉内将关闭按钮放在搜索框右侧同行，避免悬浮按钮与输入及清空键重叠。 */}
        <div className="desktop-mac-sidebar-search shrink-0 px-3 pb-3 pt-3">
          <div className="flex items-center gap-2">
            <div className="group relative flex min-w-0 flex-1 items-center">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 size-4 text-muted-foreground group-focus-within:text-foreground" />
              <input
                type="text"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索"
                aria-label="搜索项目与会话"
                className="h-9 w-full rounded-xl border border-border bg-card/80 pl-9 pr-8 text-[13px] text-foreground transition-[border-color,background-color,box-shadow] duration-[var(--duration-keiko-fast)] ease-[var(--ease-keiko-out)] placeholder:text-muted-foreground focus:border-ring/55 focus:bg-card focus:ring-2 focus:ring-ring/15 focus:outline-none motion-reduce:transition-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring/40"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {narrow && (
              <SheetClose className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-[scale,background-color,color] duration-[var(--duration-keiko-fast)] ease-[var(--ease-keiko-out)] hover:bg-accent hover:text-foreground motion-safe:active:scale-95 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30">
                <X className="h-4 w-4" aria-hidden="true" />
                <span className="sr-only">关闭抽屉</span>
              </SheetClose>
            )}
          </div>
        </div>

        {/* 使用块布局约束滚动内容，避免长标题撑宽默认表格布局并挤出右侧按钮。 */}
        {automationsNav && <div className="px-2.5 pb-1.5 shrink-0">{automationsNav}</div>}
        <ScrollArea className="flex-1 min-h-0 px-2.5 py-1 [&_[data-radix-scroll-area-viewport]>div]:block!">
          <div className="space-y-5 pb-4">{children}</div>
        </ScrollArea>
        <div className="flex min-h-[56px] shrink-0 items-center justify-between gap-1.5 border-t border-border bg-card/35 px-2.5 py-2">
          <div className="flex min-w-0 flex-1 items-center">
            {principal && displayMeta && onDisconnect ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="当前账号"
                    className="workbench-nav-row flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-xl px-1.5 py-1 text-left hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-ring/40"
                  >
                    <UserAvatar principal={principal} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium leading-tight text-foreground">
                        {displayMeta.title}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] leading-tight text-muted-foreground">
                        {displayMeta.subtitle}
                      </div>
                    </div>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start" className="w-56">
                  <DropdownMenuLabel className="px-3 py-2">
                    <div className="text-sm font-semibold text-foreground truncate">{displayMeta.title}</div>
                    <div className="mt-0.5 text-xs font-mono text-muted-foreground truncate">
                      {principal.kind === 'user'
                        ? `${principal.userId} (@${principal.username})`
                        : '应急管理员凭据'}
                    </div>
                    {principal.roles.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {principal.roles.map((role) => (
                          <span key={role.id} className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {role.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {principal.kind === 'user' && (
                    <>
                      <DropdownMenuItem onSelect={() => setChangePasswordOpen(true)}>
                        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                        修改密码
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => onDisconnect({ revokeAll: true })}>
                        <ShieldAlert className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                        全部设备下线
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  <DropdownMenuItem
                    className="text-destructive data-highlighted:text-destructive"
                    onSelect={() => onDisconnect()}
                  >
                    <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                    {principal.kind === 'user' ? '退出登录' : '退出连接'}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : !principal && onDisconnect ? (
              <IconButton
                aria-label="退出连接"
                tooltip="退出连接"
                size="icon-sm"
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                onClick={() => onDisconnect()}
              >
                <LogOut className="h-3.5 w-3.5" />
              </IconButton>
            ) : null}
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            {updateAction}
            <IconButton
              aria-label="设置"
              tooltip="设置"
              size="icon-sm"
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              onClick={onOpenSettings}
            >
              <Settings className="h-4 w-4" />
            </IconButton>
          </div>
        </div>
        <ChangePasswordDialog open={changePasswordOpen} onOpenChange={setChangePasswordOpen} />
      </nav>
  )
  return narrow ? <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="left" hideCloseButton onCloseAutoFocus={onCloseAutoFocus} className="w-[min(280px,100vw)] p-0">
      <SheetTitle className="sr-only">侧栏导航</SheetTitle>
      <SheetDescription className="sr-only">浏览项目和会话</SheetDescription>
      {content}
    </SheetContent>
  </Sheet> : content
}
