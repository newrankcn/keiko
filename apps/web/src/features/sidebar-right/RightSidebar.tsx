import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type {
  RightSidebarExtensionDescriptor,
  RightSidebarExtensionTab,
  RightSidebarNewTab,
  RightSidebarTab,
  SelectableRightSidebarPage,
} from '../../models/layout/right-sidebar.js'
import { ContributionView, useClientHost } from '../../runtime/slot-renderer.js'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../../ui/sheet.js'
import { RightSidebarNewTabPage } from './RightSidebarNewTabPage.js'
import { RightSidebarTabBar, getRightSidebarTabElementId } from './RightSidebarTabBar.js'

/** 宿主通过内部插槽渲染的右侧业务/文档标签类型。 */
export type RenderableRightSidebarTab = Exclude<
  RightSidebarTab,
  RightSidebarNewTab | RightSidebarExtensionTab
>

export interface RightSidebarProps {
  wide: boolean
  open: boolean
  tabs: readonly RightSidebarTab[]
  activeTabId: string | null
  fileManagerAvailable: boolean
  fileManagerUnavailableReason?: 'no-permission' | 'no-root'
  gitAvailable: boolean
  browserAvailable?: boolean
  /** 沙盒不在新建标签页提供宿主资源入口。 */
  hideWorkspacePages?: boolean
  gitDirectory: string | null
  gitRootCount?: number
  sessionId: string | null
  agentId: string | null
  width: number
  resizeHandle?: ReactNode
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onNewTab: () => void
  onSelectPage: (page: SelectableRightSidebarPage) => void
  onSyncExtensions: (extensions: readonly RightSidebarExtensionDescriptor[]) => void
  onCloseSidebar: () => void
  /** 窄屏抽屉释放焦点时，由触发关闭的操作决定是否指定新的焦点目标。 */
  onCloseAutoFocus?: (event: Event) => void
  renderTabContent: (tab: RenderableRightSidebarTab, active: boolean) => ReactNode
}

/** 宽屏侧栏与窄屏抽屉共用多标签容器，扩展卸载时自动同步清理失效扩展标签。 */
export function RightSidebar({
  wide,
  open,
  tabs,
  activeTabId,
  fileManagerAvailable,
  fileManagerUnavailableReason,
  gitAvailable,
  browserAvailable,
  hideWorkspacePages,
  gitDirectory,
  gitRootCount,
  sessionId,
  agentId,
  width,
  resizeHandle,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onSelectPage,
  onSyncExtensions,
  onCloseSidebar,
  onCloseAutoFocus,
  renderTabContent,
}: RightSidebarProps) {
  const host = useClientHost()
  const sheetContent = useRef<HTMLDivElement>(null)
  useEffect(() => { if (open) host?.visitView('onView:sidebar.right.tab') }, [host, open])
  const contributions = host?.slots.views('sidebar.right.tab') ?? []
  const extensionSignature = JSON.stringify(
    contributions.map(({ extensionId, contribution }) => [
      extensionId,
      contribution.id,
      contribution.title ?? contribution.id,
    ]),
  )

  const extensions = useMemo<readonly RightSidebarExtensionDescriptor[]>(
    () =>
      contributions.map(({ extensionId, contribution }) => ({
        extensionId,
        contributionId: contribution.id,
        title: contribution.title ?? contribution.id,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按序列化签名稳定扩展清单引用，避免无关重渲染反复触发同步。
    [extensionSignature],
  )

  // 即使右侧栏当前处于收起态，扩展卸载或标题变更也立即同步到内存标签列表。
  useEffect(() => {
    onSyncExtensions(extensions)
  }, [extensions, onSyncExtensions])

  const openTabIds = useMemo(() => new Set(tabs.map((tab) => tab.id)), [tabs])

  // 窄屏抽屉由 Sheet 保留到退场结束，以便完成动画和焦点恢复。
  if (wide && !open) return null

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null
  const resolvedActiveId = activeTab?.id ?? null

  const content = (
    <div className="flex h-full min-h-0 w-full flex-col bg-background">
      <RightSidebarTabBar
        tabs={tabs}
        activeTabId={resolvedActiveId}
        gitDirectory={gitDirectory}
        gitRootCount={gitRootCount}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onNewTab={onNewTab}
        onCloseSidebar={onCloseSidebar}
      />
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.length === 0 ? (
          <RightSidebarNewTabPage
            openTabIds={openTabIds}
            fileManagerAvailable={fileManagerAvailable}
            fileManagerUnavailableReason={fileManagerUnavailableReason}
            gitAvailable={gitAvailable}
            browserAvailable={browserAvailable}
            hideWorkspacePages={hideWorkspacePages}
            extensions={extensions}
            onSelectPage={onSelectPage}
          />
        ) : (
          tabs.map((tab) => {
            const isActive = tab.id === resolvedActiveId
            const isExtension = tab.kind === 'extension'
            return (
              <div
                key={tab.id}
                role="tabpanel"
                aria-labelledby={getRightSidebarTabElementId(tab.id)}
                hidden={!isActive}
                className={
                  isActive
                    ? `flex h-full min-h-0 w-full flex-col ${isExtension ? 'overflow-auto' : 'overflow-hidden'}`
                    : 'hidden'
                }
              >
                {tab.kind === 'new-tab' ? (
                  <RightSidebarNewTabPage
                    openTabIds={openTabIds}
                    fileManagerAvailable={fileManagerAvailable}
                    fileManagerUnavailableReason={fileManagerUnavailableReason}
                    gitAvailable={gitAvailable}
                    browserAvailable={browserAvailable}
                    hideWorkspacePages={hideWorkspacePages}
                    extensions={extensions}
                    onSelectPage={onSelectPage}
                  />
                ) : tab.kind === 'extension' ? (
                  <ContributionView
                    slot="sidebar.right.tab"
                    extensionId={tab.extensionId}
                    contributionId={tab.contributionId}
                    props={{ sessionId, agentId, onClose: () => onCloseTab(tab.id) }}
                  />
                ) : (
                  renderTabContent(tab, isActive)
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )

  if (wide) {
    return (
      <aside
        className="relative h-full min-w-0 shrink-0 border-l border-border"
        style={{ width }}
        aria-label="会话详情"
      >
        {resizeHandle}
        {content}
      </aside>
    )
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(value) => {
        if (!value) onCloseSidebar()
      }}
    >
      <SheetContent
        ref={sheetContent}
        side="right"
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(event) => {
          // 先由选区菜单处理 Escape，取消批注时不关闭整个方案抽屉。
          if (sheetContent.current?.querySelector('[data-selection-reference-menu]')) event.preventDefault()
        }}
        className="w-[min(560px,100vw)] gap-0 p-0 sm:max-w-[560px] [&>button]:hidden"
      >
        <SheetTitle className="sr-only">会话详情</SheetTitle>
        <SheetDescription className="sr-only">
          管理并切换文件管理器、文件编辑器、Git 变更、执行链路、上下文、浏览器与扩展标签页。
        </SheetDescription>
        {content}
      </SheetContent>
    </Sheet>
  )
}
