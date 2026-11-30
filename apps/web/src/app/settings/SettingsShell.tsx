import React, { lazy, Suspense, useState } from 'react'
import type { AgentSummary } from '@keiko/protocol/gateway'
import { Archive, ArrowLeft, Bot, Brain, KeyRound, Loader2, MessageSquare, Plug, Search, ServerCog, Settings2, Sparkles } from 'lucide-react'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'

// 各设置分类独立分块，只下载当前打开的管理功能。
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

const VaultSettingsView = lazy(() => import('./VaultSettingsView.js').then((module) => ({ default: module.VaultSettingsView })))
const BackupSettingsView = lazy(() => import('./BackupSettingsView.js').then((module) => ({ default: module.BackupSettingsView })))
const SystemSettingsView = lazy(() => import('./SystemSettingsView.js').then((module) => ({ default: module.SystemSettingsView })))

export type SettingsTab = 'agents' | 'providers' | 'mcp' | 'channels' | 'memory' | 'skills' | 'extensions' | 'vault' | 'backup' | 'system'

interface SettingsNavItem {
  id: SettingsTab
  label: string
  icon: React.ComponentType<{ className?: string }>
}

export const SETTINGS_NAV_ITEMS: readonly [SettingsNavItem, ...SettingsNavItem[]] = [
  { id: 'agents', label: '智能体管理', icon: Bot },
  {
    id: 'providers',
    label: '提供商管理',
    icon: ServerCog,
  },
  {
    id: 'mcp',
    label: 'MCP 服务',
    icon: Plug,
  },
  { id: 'channels', label: '渠道配置', icon: MessageSquare },
  { id: 'memory', label: 'Agent 记忆', icon: Brain },
  { id: 'skills', label: '技能管理', icon: Sparkles },
  { id: 'extensions', label: '扩展中心', icon: Plug },
  { id: 'vault', label: '密码保险库', icon: KeyRound },
  { id: 'backup', label: '数据备份', icon: Archive },
  { id: 'system', label: '系统设置', icon: Settings2 },
]

/** 设置页默认选中的选项卡，始终与左侧导航列表首项保持一致。 */
export const DEFAULT_SETTINGS_TAB: SettingsTab = SETTINGS_NAV_ITEMS[0].id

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

  const filteredNavItems = SETTINGS_NAV_ITEMS.filter((item) =>
    item.label.toLowerCase().includes(searchQuery.trim().toLowerCase()),
  )

  return (
    <div className="flex h-full w-full overflow-hidden bg-background text-foreground">
      {/* 最左侧：设置一级导航栏 */}
      <aside className="flex w-[216px] shrink-0 flex-col border-r border-border bg-sidebar select-none">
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

        {/* 菜单导航列表 */}
        <nav className="min-h-0 flex-1 overflow-y-auto px-2.5 py-1 space-y-1">
          {filteredNavItems.length === 0 ? (
            <div className="px-3 py-4 text-center text-[12px] text-muted-foreground">
              未找到相关设置项
            </div>
          ) : (
            filteredNavItems.map((item) => {
              const Icon = item.icon
              const isActive = activeTab === item.id

              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onTabChange(item.id)}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] font-medium transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.98] motion-reduce:active:scale-100 cursor-pointer ${
                    isActive
                      ? 'bg-card text-foreground font-semibold shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70 dark:bg-accent dark:ring-border'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                  }`}
                >
                  <Icon className={`h-4 w-4 shrink-0 ${isActive ? 'text-foreground' : 'text-muted-foreground'}`} />
                  <span className="truncate">{item.label}</span>
                </button>
              )
            })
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
          {activeTab === 'vault' && <VaultSettingsView onAuthenticationRequired={onAuthenticationRequired} />}
          {activeTab === 'backup' && <BackupSettingsView onAuthenticationRequired={onAuthenticationRequired} />}
          {activeTab === 'system' && <SystemSettingsView onAuthenticationRequired={onAuthenticationRequired} />}
        </Suspense>
      </main>
    </div>
  )
}
