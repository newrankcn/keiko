import { useState, type ReactNode } from 'react'
import { KeyRound, LogOut, Search, Settings, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import type { PermissionCode } from '@keiko/protocol/gateway'
import { useAuth } from '../auth/usePermission.js'
import { ChangePasswordDialog } from '../auth/ChangePasswordDialog.js'
import { UserAvatar, getPrincipalDisplayMeta } from '../auth/UserAvatar.js'
import { LEFT_SIDEBAR_DEFAULT_WIDTH } from '../../models/layout/sidebar-width.js'
import { IconButton } from '../../ui/icon-button.js'
import { ScrollArea } from '../../ui/scroll-area.js'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../../ui/sheet.js'
import { ThemeToggleButton } from '../../ui/ThemeToggle.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js'

const SETTINGS_ACCESS_PERMISSIONS: readonly PermissionCode[] = [
  'agent:manage',
  'provider:manage',
  'mcp:manage',
  'channel:manage',
  'memory:manage',
  'extension:manage',
  'vault:manage',
  'system:manage',
  'user:manage',
  'role:manage',
]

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
  onOpenSetup,
  onDisconnect,
  children,
}: {
  narrow: boolean; open: boolean; onOpenChange: (open: boolean) => void
  width?: number; resizeHandle?: ReactNode
  searchQuery: string; setSearchQuery: (query: string) => void; children: ReactNode
  onOpenSettings: () => void
  onOpenSetup?: () => void
  onDisconnect?: (options?: { revokeAll?: boolean }) => void
}) {
  const { authMode, principal, hasAnyPermission } = useAuth()
  const [changePasswordOpen, setChangePasswordOpen] = useState(false)
  const canOpenSettings = hasAnyPermission(SETTINGS_ACCESS_PERMISSIONS)
  const displayMeta = principal ? getPrincipalDisplayMeta(principal, authMode?.initialized) : null
  const isStandaloneGateway = Boolean(
    principal?.kind === 'gateway-token' && authMode && !authMode.initialized,
  )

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
        <div className="min-h-[56px] px-2.5 py-2 border-t border-border/80 flex items-center justify-between gap-1.5 shrink-0">
          <div className="flex min-w-0 flex-1 items-center">
            {principal && displayMeta && onDisconnect ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="当前账号"
                    className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-1.5 py-1 text-left hover:bg-accent/70 active:scale-[0.985] motion-reduce:active:scale-100 transition-[transform,background-color] duration-150 ease-[var(--ease-keiko-out)] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20"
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
                        : isStandaloneGateway
                          ? 'Gateway Token · 未启用多用户'
                          : 'Gateway Token 超级凭据'}
                    </div>
                    {!isStandaloneGateway && principal.roles.length > 0 && (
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
                  {isStandaloneGateway && onOpenSetup && (
                    <>
                      <DropdownMenuItem onSelect={onOpenSetup}>
                        <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                        初始化管理员账号…
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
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
            <ThemeToggleButton />
            {canOpenSettings && (
              <IconButton
                aria-label="设置"
                tooltip="设置"
                size="icon-sm"
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                onClick={onOpenSettings}
              >
                <Settings className="h-4 w-4" />
              </IconButton>
            )}
          </div>
        </div>
        <ChangePasswordDialog open={changePasswordOpen} onOpenChange={setChangePasswordOpen} />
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
