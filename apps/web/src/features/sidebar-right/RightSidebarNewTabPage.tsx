import { Activity, FolderGit2, FolderTree, Globe, Info, Puzzle, type LucideIcon } from 'lucide-react'
import {
  getBuiltinTabId,
  getExtensionTabId,
  type BuiltinSidebarPageId,
  type RightSidebarExtensionDescriptor,
  type SelectableRightSidebarPage,
} from '../../models/layout/right-sidebar.js'
import { Badge } from '../../ui/badge.js'

interface BuiltinPageOption {
  readonly pageId: BuiltinSidebarPageId
  readonly title: string
  readonly description: string
  readonly icon: LucideIcon
}

const BUILTIN_PAGE_OPTIONS: readonly BuiltinPageOption[] = [
  {
    pageId: 'file-manager',
    title: '文件管理器',
    description: '浏览全部文件夹、跨目录搜索，以及新建、编辑、重命名和删除文件',
    icon: FolderTree,
  },
  {
    pageId: 'git',
    title: 'Git',
    description: '查看工作区未提交更改、文件差异与提交推送',
    icon: FolderGit2,
  },
  {
    pageId: 'trace',
    title: '执行链路',
    description: '查看当前会话各轮任务、模型响应与工具执行记录',
    icon: Activity,
  },
  {
    pageId: 'context',
    title: '上下文',
    description: '审查智能体配置、工作目录、权限策略与运行标识',
    icon: Info,
  },
  { pageId: 'browser', title: '浏览器', description: '观看或接管 Gateway 上的共享网页', icon: Globe },
]

export interface RightSidebarNewTabPageProps {
  openTabIds: ReadonlySet<string>
  fileManagerAvailable: boolean
  fileManagerUnavailableReason?: 'no-permission' | 'no-root'
  gitAvailable: boolean
  browserAvailable?: boolean
  hideWorkspacePages?: boolean
  extensions: readonly RightSidebarExtensionDescriptor[]
  onSelectPage: (page: SelectableRightSidebarPage) => void
}

/** 「新建标签页」内容视图：以卡片列表展示可手动添加的内置页面与已启用扩展页面。 */
export function RightSidebarNewTabPage({
  openTabIds,
  fileManagerAvailable,
  fileManagerUnavailableReason,
  gitAvailable,
  browserAvailable,
  hideWorkspacePages,
  extensions,
  onSelectPage,
}: RightSidebarNewTabPageProps) {
  return (
    <div className="h-full min-h-0 w-full overflow-y-auto bg-background p-5">
      <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5">
        <section aria-label="内置功能页面" className="space-y-3">
          <h2 className="text-[14px] font-semibold text-foreground">选择功能页面</h2>
          <div className="flex flex-col gap-2.5">
            {BUILTIN_PAGE_OPTIONS.filter(({ pageId }) => (pageId !== 'browser' || browserAvailable) &&
              (!hideWorkspacePages || pageId === 'trace' || pageId === 'context')).map((option) => {
              const Icon = option.icon
              const tabId = getBuiltinTabId(option.pageId)
              const alreadyOpen = openTabIds.has(tabId)
              const disabled =
                ((option.pageId === 'git' && !gitAvailable) || (option.pageId === 'file-manager' && !fileManagerAvailable)) &&
                !alreadyOpen

              return (
                <button
                  key={option.pageId}
                  type="button"
                  disabled={disabled}
                  onClick={() => onSelectPage({ kind: 'builtin', pageId: option.pageId })}
                  className="group flex w-full items-center gap-3 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:border-foreground/20 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:border-border disabled:hover:bg-card"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground/80">
                    <Icon aria-hidden="true" className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-medium text-foreground">
                      {option.title}
                    </span>
                    <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">
                      {disabled
                        ? option.pageId === 'file-manager'
                          ? fileManagerUnavailableReason === 'no-permission'
                            ? '当前账号缺少文件管理器查看权限，暂不可用'
                            : '当前暂无可浏览的目录，暂不可用'
                          : '当前会话未选择工作目录，暂不可用'
                        : option.description}
                    </span>
                  </span>
                  {alreadyOpen && (
                    <Badge variant="secondary" className="shrink-0 text-[11px]">
                      已打开
                    </Badge>
                  )}
                  {disabled && (
                    <Badge variant="outline" className="shrink-0 text-[11px]">
                      {option.pageId === 'file-manager'
                        ? fileManagerUnavailableReason === 'no-permission'
                          ? '无权限'
                          : '无目录'
                        : '需工作目录'}
                    </Badge>
                  )}
                </button>
              )
            })}
          </div>
        </section>

        {extensions.length > 0 && (
          <section aria-label="扩展页面" className="space-y-2.5">
            <h3 className="text-[12px] font-medium text-muted-foreground">扩展页面</h3>
            <div className="flex flex-col gap-2.5">
              {extensions.map((item) => {
                const tabId = getExtensionTabId(item.extensionId, item.contributionId)
                const alreadyOpen = openTabIds.has(tabId)
                return (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() =>
                      onSelectPage({
                        kind: 'extension',
                        extensionId: item.extensionId,
                        contributionId: item.contributionId,
                        title: item.title,
                      })
                    }
                    className="group flex w-full items-center gap-3 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:border-foreground/20 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground/80">
                      <Puzzle aria-hidden="true" className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px] font-medium text-foreground">
                        {item.title}
                      </span>
                      <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">
                        {item.extensionId}
                      </span>
                    </span>
                    {alreadyOpen && (
                      <Badge variant="secondary" className="shrink-0 text-[11px]">
                        已打开
                      </Badge>
                    )}
                  </button>
                )
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
