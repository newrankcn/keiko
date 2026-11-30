import React from 'react'
import { RefreshCw, PanelLeft, PanelRight, Plus, Settings, Plug, LogOut } from 'lucide-react'
import { IconButton } from '../../ui/icon-button.js'
import { Button } from '../../ui/button.js'

interface GlobalHeaderProps {
  isGatewayHealthy: boolean
  onRetryHealthCheck: () => void
  isCheckingHealth?: boolean
  /** 清除客户端凭据并返回连接页，不停止 Gateway 或任务。 */
  onDisconnect?: () => void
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
 * 遵循规格第 6.1 节约束：高度 48px，展示产品身份、当前任务台与服务连接状态，严禁使用 Emoji。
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
          {/* Keiko 品牌标识 */}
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

      {/* 右侧：服务健康状态与检查 */}
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1.5 px-2 py-1 rounded-[4px] bg-secondary text-[12px]">
          <span
            className={`h-2 w-2 rounded-full ${
              isGatewayHealthy ? 'bg-brand-accent' : 'bg-destructive'
            }`}
          />
          <span className="hidden text-foreground font-medium sm:inline">
            {isGatewayHealthy ? '本地服务正常' : '服务未连接'}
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

        {onOpenSettings ? (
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
        ) : (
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
        )}

        {onDisconnect && (
          <IconButton
            aria-label="退出连接"
            tooltip="退出连接"
            size="icon-sm"
            onClick={onDisconnect}
          >
            <LogOut className="h-4 w-4" />
          </IconButton>
        )}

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
    </header>
  )
}
