import React, { lazy, Suspense, useState } from 'react'
import type { AgentSummary, PermissionCode } from '@keiko/protocol/gateway'
import { Archive, ArrowLeft, Bell, Bot, Brain, Globe, KeyRound, Loader2, MessageSquare, Palette, Plug, Puzzle, Search, ServerCog, Settings2, Shield, Sparkles, Users } from 'lucide-react'
import { useAuth } from '../../features/auth/usePermission.js'
import { canAccessBrowserSettings } from '../../models/gateway/settings-access.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { AppearanceSettingsView } from './AppearanceSettingsView.js'
import { NotificationsSettingsView } from './NotificationsSettingsView.js'

// 各管理设置分类独立分块，只下载当前打开的管理功能。
const AgentSettingsView = lazy(() => import('./AgentSettingsView.js')
  .then((module) => ({ default: module.AgentSettingsView })))
const ProviderSettingsView = lazy(() => import('./ProviderSettingsView.js')
  .then((module) => ({ default: module.ProviderSettingsView })))
const McpSettingsView = lazy(() => import('./McpSettingsView.js')
  .then((module) => ({ default: module.McpSettingsView })))
const ChannelSettingsView = lazy(() => import('./ChannelSettingsView.js')
  .then((module) => ({ default: module.ChannelSettingsView })))
const MemorySettingsView = lazy(() => import('./MemorySettingsView.js')
  .then((module) => ({ default: module.MemorySettingsView })))
const SkillSettingsView = lazy(() => import('./SkillSettingsView.js')
  .then((module) => ({ default: module.SkillSettingsView })))
const ExtensionSettingsView = lazy(() => import('./ExtensionSettingsView.js').then((module) => ({ default: module.ExtensionSettingsView })))
const BrowserSettingsView = lazy(() => import('./BrowserSettingsView.js').then((module) => ({ default: module.BrowserSettingsView })))

const VaultSettingsView = lazy(() => import('./VaultSettingsView.js').then((module) => ({ default: module.VaultSettingsView })))
const BackupSettingsView = lazy(() => import('./BackupSettingsView.js').then((module) => ({ default: module.BackupSettingsView })))
const SystemSettingsView = lazy(() => import('./SystemSettingsView.js').then((module) => ({ default: module.SystemSettingsView })))
const UserSettingsView = lazy(() => import('./UserSettingsView.js').then((module) => ({ default: module.UserSettingsView })))
const RoleSettingsView = lazy(() => import('./RoleSettingsView.js').then((module) => ({ default: module.RoleSettingsView })))

export type SettingsTab = 'agents' | 'providers' | 'mcp' | 'channels' | 'memory' | 'skills' | 'extensions' | 'browser' | 'vault' | 'backup' | 'system' | 'users' | 'roles' | 'appearance' | 'notifications'

export type SettingsNavGroupId = 'agent' | 'integrations' | 'access' | 'system' | 'app'

/** 设置分类同时服务于导航和路由；仅本地偏好可以显式省去 Gateway 权限要求。 */
export interface SettingsNavItem {
  id: SettingsTab
  label: string
  icon: React.ComponentType<{ className?: string }>
  requiredPermission: PermissionCode | null
}

export interface SettingsNavGroup {
  id: SettingsNavGroupId
  label: string
  items: readonly [SettingsNavItem, ...SettingsNavItem[]]
}

/** 设置侧栏的分组导航目录；分组间以分隔线和小标题区分，空分组会在权限或搜索过滤后自动隐藏。 */
export const SETTINGS_NAV_GROUPS: readonly [SettingsNavGroup, ...SettingsNavGroup[]] = [
  {
    id: 'agent',
    label: '智能体与能力',
    items: [
      { id: 'agents', label: '智能体管理', icon: Bot, requiredPermission: 'agent:manage' },
      { id: 'providers', label: '提供商管理', icon: ServerCog, requiredPermission: 'provider:manage' },
      { id: 'skills', label: '技能管理', icon: Sparkles, requiredPermission: 'agent:manage' },
      { id: 'memory', label: 'Agent 记忆', icon: Brain, requiredPermission: 'memory:manage' },
    ],
  },
  {
    id: 'integrations',
    label: '连接与扩展',
    items: [
      { id: 'mcp', label: 'MCP 服务', icon: Plug, requiredPermission: 'mcp:manage' },
      { id: 'channels', label: '渠道配置', icon: MessageSquare, requiredPermission: 'channel:manage' },
      { id: 'extensions', label: '扩展中心', icon: Puzzle, requiredPermission: 'extension:manage' },
      { id: 'browser', label: '浏览器', icon: Globe, requiredPermission: 'browser:view' },
    ],
  },
  {
    id: 'access',
    label: '安全与访问',
    items: [
      { id: 'users', label: '用户管理', icon: Users, requiredPermission: 'user:manage' },
      { id: 'roles', label: '角色权限', icon: Shield, requiredPermission: 'role:manage' },
      { id: 'vault', label: '密码保险库', icon: KeyRound, requiredPermission: 'vault:manage' },
    ],
  },
  {
    id: 'system',
    label: '系统运维',
    items: [
      { id: 'system', label: '系统设置', icon: Settings2, requiredPermission: 'system:manage' },
      { id: 'backup', label: '数据备份', icon: Archive, requiredPermission: 'system:manage' },
    ],
  },
  {
    id: 'app',
    label: '应用',
    items: [
      { id: 'appearance', label: '外观', icon: Palette, requiredPermission: null },
      { id: 'notifications', label: '消息通知', icon: Bell, requiredPermission: null },
    ],
  },
]

const settingsNavItems = SETTINGS_NAV_GROUPS.flatMap((group) => group.items)

/** 直达路由与侧栏搜索共用设置分类的访问判定。 */
function canAccessSettingsNavItem(item: SettingsNavItem, hasPermission: (code: PermissionCode) => boolean): boolean {
  if (item.id === 'browser') return canAccessBrowserSettings(hasPermission)
  return item.requiredPermission === null || hasPermission(item.requiredPermission)
}

/** 在已连接工作台内解析直达页；缺失或越权时按既有导航顺序回退到首个可访问项。 */
export function resolveSettingsTab(tab: string | undefined, hasPermission: (code: PermissionCode) => boolean): SettingsTab {
  const allowed = settingsNavItems.filter((item) => canAccessSettingsNavItem(item, hasPermission))
  return allowed.find((item) => item.id === tab)?.id ?? allowed[0]?.id ?? 'appearance'
}

export interface SettingsShellProps {
  activeTab: SettingsTab
  onTabChange: (tab: SettingsTab) => void
  agents: readonly AgentSummary[]
  defaultAgentId: string
  agentsLoading: boolean
  agentsError: string
  onRefreshAgents: () => void
  onAgentUpdated: (agent: AgentSummary) => void
  onAgentDeleted: (agentId: string) => void
  onClose: () => void
  onAuthenticationRequired: () => void
  onAgentBindingsChanged: () => void | Promise<void>
}

/**
 * 现代设置中心外壳容器（三栏结构基底）
 *
 * 按需加载智能体、提供商、MCP 服务、消息渠道与 Agent 文件记忆管理。
 *
 * 布局：
 * [最左侧设置导航] -> [中间实体列表] -> [右侧详情配置]
 */
export function SettingsShell({
  activeTab,
  onTabChange,
  agents,
  defaultAgentId,
  agentsLoading,
  agentsError,
  onRefreshAgents,
  onAgentUpdated,
  onAgentDeleted,
  onClose,
  onAuthenticationRequired,
  onAgentBindingsChanged,
}: SettingsShellProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const { hasPermission } = useAuth()
  const normalizedQuery = searchQuery.trim().toLowerCase()

  const filteredNavGroups = SETTINGS_NAV_GROUPS
    .map((group) => {
      const groupMatched = normalizedQuery.length > 0 && group.label.toLowerCase().includes(normalizedQuery)
      const items = group.items.filter(
        (item) =>
          canAccessSettingsNavItem(item, hasPermission) &&
          (!normalizedQuery || groupMatched || item.label.toLowerCase().includes(normalizedQuery)),
      )
      return { ...group, items }
    })
    .filter((group) => group.items.length > 0)

  return (
    <div className="flex h-full w-full overflow-hidden bg-background text-foreground">
      {/* 最左侧：设置一级导航栏 */}
      <aside className="flex w-[min(40vw,216px)] shrink-0 flex-col border-r border-border bg-sidebar select-none">
        {/* 顶部：返回任务台与标题 */}
        <div className="flex h-[48px] shrink-0 items-center gap-2 border-b border-border/70 px-3">
          <IconButton
            aria-label="返回任务台"
            tooltip="返回任务台 (Esc)"
            size="icon-sm"
            onClick={onClose}
          >
            <ArrowLeft className="h-4 w-4" />
          </IconButton>
          <span className="text-[13px] font-semibold tracking-wide text-foreground">设置</span>
        </div>

        {/* 搜索框 */}
        <div className="p-3 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              type="search"
              placeholder="搜索设置..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-8 rounded-full pl-8.5 text-[12px] bg-card/85"
            />
          </div>
        </div>

        {/* 分组菜单导航列表 */}
        <nav aria-label="设置导航" className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4 pt-1">
          {filteredNavGroups.length === 0 ? (
            <div className="px-3 py-4 text-center text-[12px] text-muted-foreground">
              未找到相关设置项
            </div>
          ) : (
            filteredNavGroups.map((group, groupIndex) => (
              <section
                key={group.id}
                aria-labelledby={`settings-nav-group-${group.id}`}
                className={groupIndex > 0 ? 'mt-3 border-t border-border/70 pt-3' : 'pt-1'}
              >
                <div
                  id={`settings-nav-group-${group.id}`}
                  className="px-3 pb-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground/85"
                >
                  {group.label}
                </div>
                <div className="space-y-0.5">
                  {group.items.map((item) => {
                    const Icon = item.icon
                    const isActive = activeTab === item.id

                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-current={isActive ? 'page' : undefined}
                        onClick={() => onTabChange(item.id)}
                        className={`relative flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] font-medium transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.98] motion-reduce:active:scale-100 cursor-pointer ${
                          isActive
                            ? 'bg-card text-foreground font-semibold shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70 dark:bg-accent dark:ring-border'
                            : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                        }`}
                      >
                        <Icon className={`h-4 w-4 shrink-0 ${isActive ? 'text-foreground' : 'text-muted-foreground'}`} />
                        <span className="truncate">{item.label}</span>
                      </button>
                    )
                  })}
                </div>
              </section>
            ))
          )}
        </nav>
      </aside>

      {/* 右侧主区域：由具体的设置分类组件提供中间栏与右侧栏 */}
      <main className="min-w-0 flex-1 flex overflow-hidden">
        <Suspense fallback={
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />正在加载设置…
          </div>
        }>
          {activeTab === 'agents' && (
            <AgentSettingsView
              agents={agents}
              defaultAgentId={defaultAgentId}
              loading={agentsLoading}
              error={agentsError}
              onRefresh={onRefreshAgents}
              onAgentUpdated={onAgentUpdated}
              onAgentDeleted={onAgentDeleted}
            />
          )}
          {activeTab === 'providers' && (
            <ProviderSettingsView
              agents={agents}
              onAgentBindingsChanged={onAgentBindingsChanged}
              searchQuery={searchQuery}
            />
          )}
          {activeTab === 'mcp' && (
            <McpSettingsView searchQuery={searchQuery} />
          )}
          {activeTab === 'channels' && (
            <ChannelSettingsView agents={agents} defaultAgentId={defaultAgentId} />
          )}
          {activeTab === 'memory' && (
            <MemorySettingsView agents={agents} searchQuery={searchQuery} />
          )}
          {activeTab === 'skills' && (
            <SkillSettingsView
              agents={agents}
              defaultAgentId={defaultAgentId}
              searchQuery={searchQuery}
            />
          )}
          {activeTab === 'extensions' && <ExtensionSettingsView />}
          {activeTab === 'browser' && <BrowserSettingsView
            onAuthenticationRequired={onAuthenticationRequired}
            onOpenRoleSettings={hasPermission('role:manage') ? () => onTabChange('roles') : undefined}
          />}
          {activeTab === 'vault' && <VaultSettingsView onAuthenticationRequired={onAuthenticationRequired} />}
          {activeTab === 'backup' && <BackupSettingsView onAuthenticationRequired={onAuthenticationRequired} />}
          {activeTab === 'system' && (
            <SystemSettingsView
              onAuthenticationRequired={onAuthenticationRequired}
              onRefreshAgents={onRefreshAgents}
              onOpenUserSettings={hasPermission('user:manage') ? () => onTabChange('users') : undefined}
            />
          )}
          {activeTab === 'users' && (
            <UserSettingsView
              searchQuery={searchQuery}
              onAuthenticationRequired={onAuthenticationRequired}
              onOpenSystemSettings={hasPermission('system:manage') ? () => onTabChange('system') : undefined}
            />
          )}
          {activeTab === 'roles' && (
            <RoleSettingsView searchQuery={searchQuery} onAuthenticationRequired={onAuthenticationRequired} />
          )}
          {activeTab === 'appearance' && <AppearanceSettingsView />}
          {activeTab === 'notifications' && <NotificationsSettingsView onOpenWorkbench={onClose} />}
        </Suspense>
      </main>
    </div>
  )
}
