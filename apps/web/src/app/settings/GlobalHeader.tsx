import React, { useState } from 'react'
import { RefreshCw, PanelLeft, PanelRight, Plus, Settings, Plug, LogOut, KeyRound, ShieldAlert } from 'lucide-react'
import type { PermissionCode } from '@keiko/protocol/gateway'
import { useAuth } from '../../features/auth/usePermission.js'
import { ChangePasswordDialog } from '../../features/auth/ChangePasswordDialog.js'
import { UserAvatar, getPrincipalDisplayMeta } from '../../features/auth/UserAvatar.js'
import { IconButton } from '../../ui/icon-button.js'
import { Button } from '../../ui/button.js'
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

interface GlobalHeaderProps {
  isGatewayHealthy: boolean
  onRetryHealthCheck: () => void
  isCheckingHealth?: boolean
  /** 清除客户端凭据并返回连接页，不停止 Gateway 或任务。 */
  onDisconnect?: (options?: { revokeAll?: boolean }) => void
  onCreateSession?: () => void
  onToggleSessionDrawer?: () => void
  onToggleInspectorDrawer?: () => void
  showSessionDrawerTrigger?: boolean
  showInspectorDrawerTrigger?: boolean
  onOpenSettings?: () => void
  isSettingsView?: boolean
  onOpenModelProviders?: () => void
  onOpenMcp?: () => void
  isModelProviderView?: boolean
  isMcpView?: boolean
}

/**
 * 全局产品 Header
 *
 * 高度 48px，展示产品身份、当前任务台、当前登录用户身份与服务连接状态，严禁使用 Emoji。
 */
export function GlobalHeader({
  isGatewayHealthy,
  onRetryHealthCheck,
  isCheckingHealth = false,
  onDisconnect,
  onCreateSession,
  onToggleSessionDrawer,
  onToggleInspectorDrawer,
  showSessionDrawerTrigger = false,
  showInspectorDrawerTrigger = false,
  onOpenSettings,
  isSettingsView = false,
  onOpenModelProviders,
  onOpenMcp,
  isModelProviderView = false,
  isMcpView = false,
}: GlobalHeaderProps) {
  const { authMode, principal, hasAnyPermission } = useAuth()
  const [changePasswordOpen, setChangePasswordOpen] = useState(false)
  const canOpenSettings = isSettingsView || hasAnyPermission(SETTINGS_ACCESS_PERMISSIONS)
  const displayMeta = principal ? getPrincipalDisplayMeta(principal, authMode?.initialized) : null

  return (
    <header className="h-[48px] border-b border-border bg-card px-4 flex items-center justify-between select-none shrink-0 z-20">
      {/* 左侧：抽屉触发与 Keiko 品牌 */}
      <div className="flex items-center gap-3">
        {showSessionDrawerTrigger && (
          <IconButton
            aria-label="打开会话列表"
            tooltip="打开会话列表"
            size="icon-sm"
            onClick={onToggleSessionDrawer}
          >
            <PanelLeft className="h-4 w-4" />
          </IconButton>
        )}

        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-[4px] bg-primary text-primary-foreground font-bold shadow-xs">
            <span className="text-[12px] leading-none">K</span>
          </div>
          <span className="font-bold text-[14px] tracking-wider text-foreground">
            KEIKO
          </span>
          <span className="text-[12px] text-muted-foreground ml-1 font-medium">
            / {isSettingsView ? '设置' : isModelProviderView ? '模型配置' : isMcpView ? 'MCP 管理' : '任务台'}
          </span>
        </div>
      </div>

      {/* 右侧：服务健康状态、设置入口与当前登录用户 */}
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1.5 px-2 py-1 rounded-[4px] bg-secondary text-[12px]">
          <span
            className={`h-2 w-2 rounded-full ${
              isGatewayHealthy ? 'bg-brand-accent' : 'bg-destructive'
            }`}
          />
          <span className="hidden text-foreground font-medium sm:inline">
            {isGatewayHealthy ? '服务正常' : '服务未连接'}
          </span>
        </div>

        {!isGatewayHealthy && (
          <Button
            size="sm"
            variant="outline"
            onClick={onRetryHealthCheck}
            disabled={isCheckingHealth}
            className="h-[28px] text-[12px] gap-1 text-primary hover:text-primary"
          >
            <RefreshCw
              className={`h-3 w-3 ${isCheckingHealth ? 'animate-spin' : ''}`}
            />
            重试连接
          </Button>
        )}

        {onCreateSession && (
          <Button
            size="sm"
            variant="outline"
            onClick={onCreateSession}
            disabled={!isGatewayHealthy}
            className="h-[28px] text-[12px] gap-1 shadow-xs hidden sm:flex"
          >
            <Plus className="h-3 w-3" />
            新建对话
          </Button>
        )}

        {onOpenSettings && canOpenSettings ? (
          <IconButton
            aria-label="设置"
            tooltip="设置"
            size="icon-sm"
            className={isSettingsView ? 'bg-accent text-primary' : undefined}
            onClick={onOpenSettings}
            disabled={!isGatewayHealthy}
          >
            <Settings className="h-4 w-4" />
          </IconButton>
        ) : !onOpenSettings ? (
          <>
            {onOpenModelProviders && (
              <IconButton
                aria-label="模型调用配置"
                tooltip="模型调用配置"
                size="icon-sm"
                className={isModelProviderView ? 'bg-accent text-primary' : undefined}
                onClick={onOpenModelProviders}
                disabled={!isGatewayHealthy}
              >
                <Settings className="h-4 w-4" />
              </IconButton>
            )}

            {onOpenMcp && (
              <IconButton
                aria-label="MCP 管理"
                tooltip="MCP 管理"
                size="icon-sm"
                className={isMcpView ? 'bg-accent text-primary' : undefined}
                onClick={onOpenMcp}
                disabled={!isGatewayHealthy}
              >
                <Plug className="h-4 w-4" />
              </IconButton>
            )}
          </>
        ) : null}

        {principal && displayMeta && onDisconnect ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex h-[28px] max-w-[180px] items-center gap-1.5 rounded-full border border-border bg-secondary/70 pl-1 pr-2.5 text-[12px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer"
                aria-label="当前账号菜单"
              >
                <UserAvatar principal={principal} size="xs" />
                <span className="truncate">{displayMeta.title}</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel className="px-3 py-2">
                <div className="text-sm font-semibold text-foreground truncate">{displayMeta.title}</div>
                <div className="mt-0.5 text-xs font-mono text-muted-foreground truncate">
                  {principal.kind === 'user'
                    ? `${principal.userId} (@${principal.username})`
                    : authMode && !authMode.initialized
                      ? 'Gateway Token · 未启用多用户'
                      : 'Gateway Token 超级凭据'}
                </div>
                {principal.roles.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {principal.roles.map((role) => (
                      <span
                        key={role.id}
                        className="inline-flex items-center rounded-md bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                      >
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
        ) : onDisconnect ? (
          <IconButton
            aria-label="退出连接"
            tooltip="退出连接"
            size="icon-sm"
            onClick={() => onDisconnect()}
          >
            <LogOut className="h-4 w-4" />
          </IconButton>
        ) : null}

        {showInspectorDrawerTrigger && (
          <IconButton
            aria-label="打开上下文审查"
            tooltip="打开上下文审查"
            size="icon-sm"
            onClick={onToggleInspectorDrawer}
          >
            <PanelRight className="h-4 w-4" />
          </IconButton>
        )}
      </div>

      <ChangePasswordDialog open={changePasswordOpen} onOpenChange={setChangePasswordOpen} />
    </header>
  )
}
