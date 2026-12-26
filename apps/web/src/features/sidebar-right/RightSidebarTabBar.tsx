import { useEffect, useRef, type KeyboardEvent } from 'react'
import {
  Activity,
  FileDiff,
  FileText,
  FolderGit2,
  FolderTree,
  Globe,
  Info,
  PanelRightClose,
  Plus,
  Puzzle,
  X,
} from 'lucide-react'
import {
  getSidebarPathFileName,
  type BuiltinSidebarPageId,
  type RightSidebarTab,
} from '../../models/layout/right-sidebar.js'
import { IconButton } from '../../ui/icon-button.js'

const BUILTIN_META: Record<BuiltinSidebarPageId, { title: string; tooltip: string }> = {
  'file-manager': { title: '文件管理器', tooltip: '文件管理器' },
  git: { title: 'Git', tooltip: 'Git 文件变更' },
  trace: { title: '执行链路', tooltip: '执行链路' },
  context: { title: '上下文', tooltip: '上下文审查' },
  browser: { title: '浏览器', tooltip: 'Gateway 共享网页' },
}

export interface RightSidebarTabBarProps {
  tabs: readonly RightSidebarTab[]
  activeTabId: string | null
  gitDirectory: string | null
  gitRootCount?: number
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onNewTab: () => void
  onCloseSidebar: () => void
}

/** 右侧栏多标签顶部栏：支持单标签切换/关闭、新建标签页以及独立的收起侧栏入口。 */
export function RightSidebarTabBar({
  tabs,
  activeTabId,
  gitDirectory,
  gitRootCount = 0,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onCloseSidebar,
}: RightSidebarTabBarProps) {
  const tabRefs = useRef(new Map<string, HTMLDivElement>())

  // 切换或新开标签时将激活项平滑滚入可视区域，避免尾部标签被裁切。
  useEffect(() => {
    if (!activeTabId) return
    tabRefs.current.get(activeTabId)?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [activeTabId, tabs.length])

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (tabs.length <= 1) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const target = tabs[nextIndex]
    if (!target) return
    onSelectTab(target.id)
    tabRefs.current.get(target.id)?.querySelector<HTMLButtonElement>('[role="tab"]')?.focus()
  }

  return (
    <div className="desktop-drag-region desktop-win-right-inset flex h-[48px] shrink-0 items-center border-b border-border/60 bg-background/85 backdrop-blur-md px-1.5 gap-1 select-none">
      <div className="flex min-w-0 flex-1 items-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div role="tablist" data-desktop-no-drag aria-label="右侧详情标签" className="flex items-center gap-1 py-1">
          {tabs.map((tab, index) => {
            const isActive = tab.id === activeTabId
            const closable = !(tabs.length === 1 && tab.kind === 'new-tab')
            const { label, tooltip } = resolveTabLabels(tab, gitDirectory, gitRootCount)

            return (
              <div
                key={tab.id}
                ref={(node) => {
                  if (node) tabRefs.current.set(tab.id, node)
                  else tabRefs.current.delete(tab.id)
                }}
                className={`group flex h-8 shrink-0 items-center rounded-xl transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] ${
                  isActive
                    ? 'bg-secondary text-foreground shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70'
                    : 'bg-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  id={getRightSidebarTabElementId(tab.id)}
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  title={tooltip}
                  onClick={() => onSelectTab(tab.id)}
                  onKeyDown={(event) => handleKeyDown(event, index)}
                  onMouseDown={(event) => {
                    if (event.button === 1 && closable) event.preventDefault()
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1 && closable) {
                      event.preventDefault()
                      onCloseTab(tab.id)
                    }
                  }}
                  className={`flex h-full items-center gap-1.5 rounded-xl py-0 text-[12px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 ${
                    closable ? 'pl-2.5 pr-1' : 'px-3'
                  } ${isActive ? 'font-medium text-foreground' : ''}`}
                >
                  <TabIcon tab={tab} />
                  <span className="max-w-[160px] truncate">{label}</span>
                  {tab.kind === 'file' && tab.dirty && (
                    <span
                      aria-label="未保存"
                      title="有未保存修改"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-accent"
                    />
                  )}
                </button>
                {closable && (
                  <button
                    type="button"
                    aria-label={`关闭标签：${label}`}
                    title={`关闭 ${label}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      onCloseTab(tab.id)
                    }}
                    className="mr-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/80 transition-[transform,background-color,color] duration-150 hover:bg-accent hover:text-foreground active:scale-90 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            )
          })}
        </div>

        <div className="flex shrink-0 items-center pl-1">
          <IconButton
            aria-label="新建标签页"
            tooltip="新建标签页"
            tooltipSide="bottom"
            size="icon-sm"
            onClick={onNewTab}
            className="text-muted-foreground hover:text-foreground"
          >
            <Plus className="h-4 w-4" />
          </IconButton>
        </div>
      </div>

      <div className="flex shrink-0 items-center border-l border-border/60 pl-1.5">
        <IconButton
          aria-label="收起右侧栏"
          tooltip="收起右侧栏"
          tooltipSide="bottom"
          size="icon-sm"
          onClick={onCloseSidebar}
          className="text-muted-foreground hover:text-foreground"
        >
          <PanelRightClose className="h-4 w-4" />
        </IconButton>
      </div>
    </div>
  )
}

function TabIcon({ tab }: { tab: RightSidebarTab }) {
  const className = 'h-3.5 w-3.5 shrink-0'
  switch (tab.kind) {
    case 'new-tab':
      return <Plus aria-hidden="true" className={className} />
    case 'builtin':
      if (tab.pageId === 'file-manager') return <FolderTree aria-hidden="true" className={className} />
      if (tab.pageId === 'git') return <FolderGit2 aria-hidden="true" className={className} />
      if (tab.pageId === 'trace') return <Activity aria-hidden="true" className={className} />
      if (tab.pageId === 'browser') return <Globe aria-hidden="true" className={className} />
      return <Info aria-hidden="true" className={className} />
    case 'extension':
      return <Puzzle aria-hidden="true" className={className} />
    case 'file':
      return <FileText aria-hidden="true" className={className} />
    case 'diff':
      return <FileDiff aria-hidden="true" className={className} />
  }
}

function resolveTabLabels(
  tab: RightSidebarTab,
  gitDirectory: string | null,
  gitRootCount: number,
): { label: string; tooltip: string } {
  switch (tab.kind) {
    case 'new-tab':
      return { label: '新建标签页', tooltip: '新建标签页 · 选择功能页面' }
    case 'builtin': {
      const meta = BUILTIN_META[tab.pageId]
      if (tab.pageId === 'git') {
        if (gitRootCount > 1) return { label: meta.title, tooltip: `${meta.tooltip} · ${gitRootCount} 个文件夹` }
        if (gitDirectory) return { label: meta.title, tooltip: `${meta.tooltip} · ${gitDirectory}` }
      }
      return { label: meta.title, tooltip: meta.tooltip }
    }
    case 'extension':
      return { label: tab.title, tooltip: `${tab.title}（${tab.extensionId}）` }
    case 'file': {
      if (tab.planId) {
        const label = tab.label?.trim() || '计划文档'
        return {
          label,
          tooltip: `${label}${tab.line ? ` · 第 ${tab.line} 行` : ''}`,
        }
      }
      const displayPath = tab.label || tab.path
      const label = tab.label ? getSidebarPathFileName(tab.label) : getSidebarPathFileName(tab.path)
      return {
        label,
        tooltip: `${displayPath}${tab.line ? ` · 第 ${tab.line} 行` : ''}`,
      }
    }
    case 'diff': {
      const fileName = getSidebarPathFileName(tab.path)
      return {
        label: `差异 · ${fileName}`,
        tooltip: `本轮修改差异 · ${tab.path}`,
      }
    }
  }
}

/** 生成标签按钮与内容面板共享的稳定 DOM ID，满足无障碍 aria-labelledby 关联。 */
export function getRightSidebarTabElementId(tabId: string): string {
  return `right-sidebar-tab-${encodeURIComponent(tabId).replaceAll('%', '_')}`
}
