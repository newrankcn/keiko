import { createContext, useContext, type ReactNode, type Ref } from 'react'
import { useNavigate } from 'react-router'
import { ArrowLeft, PanelLeft, ShieldAlert } from 'lucide-react'
import { useAuth, usePermission } from '../auth/usePermission.js'
import { isAutomationsAvailable } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'

export interface AutomationsWorkbenchLayout {
  isNarrow: boolean
  /** 关闭共用导航抽屉后恢复焦点的入口。 */
  sidebarButtonRef?: Ref<HTMLButtonElement>
  onOpenSidebar?: () => void
}

/** 由工作台宿主注入窄屏状态与左侧栏抽屉触发器，使自动化页面留在主内容区且不占用左侧导航。 */
export const AutomationsWorkbenchLayoutContext = createContext<AutomationsWorkbenchLayout>({
  isNarrow: false,
})

export interface AutomationsShellProps {
  title: string
  subtitle?: string
  backTo?: string
  backLabel?: string
  actions?: ReactNode
  footer?: ReactNode
  /** `fill` 模式让主区域铺满剩余高度（适合双栏编辑页），默认 `scroll` 为纵向居中滚动容器。 */
  layout?: 'scroll' | 'fill'
  /** 页面底色层次；表单页可使用 `subtle` 衬托白色编辑卡片。 */
  surface?: 'default' | 'subtle'
  children: ReactNode
}

/** 自动化模块统一主区页面壳，保留工作台左侧导航并内置窄屏抽屉入口、桌面拖拽区与真实用户/权限守卫。 */
export function AutomationsShell({
  title,
  subtitle,
  backTo,
  backLabel = '返回列表',
  actions,
  footer,
  layout = 'scroll',
  surface = 'default',
  children,
}: AutomationsShellProps) {
  const navigate = useNavigate()
  const { principal } = useAuth()
  const canManage = usePermission('automation:manage')
  const available = isAutomationsAvailable()
  const { isNarrow, sidebarButtonRef, onOpenSidebar } = useContext(AutomationsWorkbenchLayoutContext)

  const isRealUser = principal?.kind === 'user'
  const isBlocked = !available || !isRealUser || !canManage
  const isSubtle = surface === 'subtle'

  const blockedView = !available ? (
    <AccessBlockedNotice
      title="当前服务不支持自动化"
      description="已连接的 Gateway 版本未启用自动化能力，请升级服务端后再使用。"
      onBack={() => navigate('/')}
    />
  ) : !isRealUser ? (
    <AccessBlockedNotice
      title="自动化仅支持真实登录账号"
      description="当前使用的是应急 Gateway Token 凭据。为保障无人值守定时任务的可审计性与权限控制，请先初始化并使用真实账号登录。"
      onBack={() => navigate('/')}
    />
  ) : (
    <AccessBlockedNotice
      title="缺少自动化管理权限"
      description="当前账号未授予 automation:manage 权限，请联系管理员在角色权限中开启。"
      onBack={() => navigate('/')}
    />
  )

  return (
    <main
      className={`relative flex h-full min-w-0 flex-1 flex-col overflow-hidden text-foreground ${
        isSubtle ? 'bg-muted/45 dark:bg-background' : 'bg-background'
      }`}
    >
      <header
        className={`desktop-drag-region relative z-10 flex min-h-[56px] shrink-0 items-center justify-between gap-3 px-4 py-3 sm:px-6 ${
          isSubtle
            ? 'border-b border-transparent bg-transparent'
            : 'border-b border-border/70 bg-background/90 backdrop-blur-md'
        } ${isNarrow ? 'desktop-mac-left-inset' : ''} desktop-win-right-inset`}
      >
        <div data-desktop-no-drag className="flex min-w-0 items-center gap-2.5">
          {isNarrow && onOpenSidebar && (
            <IconButton
              ref={sidebarButtonRef}
              aria-label="打开侧栏导航"
              aria-haspopup="dialog"
              tooltip="打开侧栏导航"
              size="icon-sm"
              onClick={onOpenSidebar}
            >
              <PanelLeft className="h-4 w-4" />
            </IconButton>
          )}
          {backTo && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-1.5 text-muted-foreground hover:text-foreground"
              onClick={() => navigate(backTo)}
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{backLabel}</span>
            </Button>
          )}
          <div className={`min-w-0 ${backTo ? 'border-l border-border/70 pl-3' : ''}`}>
            <h1 className="truncate text-[16px] font-semibold leading-tight text-foreground">{title}</h1>
            {subtitle && (
              <p className="mt-0.5 truncate text-[12px] text-muted-foreground">{subtitle}</p>
            )}
          </div>
        </div>
        {actions && (
          <div data-desktop-no-drag className="flex shrink-0 items-center gap-2">
            {actions}
          </div>
        )}
      </header>

      {isBlocked || layout === 'scroll' ? (
        <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto w-full max-w-5xl">
            {isBlocked ? blockedView : children}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-4 pt-1 sm:px-6 lg:overflow-hidden">
          {children}
        </div>
      )}

      {!isBlocked && footer && (
        <footer
          className={`shrink-0 px-4 py-3 sm:px-6 ${
            isSubtle
              ? 'border-t border-border/60 bg-muted/35 dark:bg-background/95'
              : 'border-t border-border/70 bg-background/90 backdrop-blur-md'
          }`}
        >
          {footer}
        </footer>
      )}
    </main>
  )
}

function AccessBlockedNotice({
  title,
  description,
  onBack,
}: {
  title: string
  description: string
  onBack: () => void
}) {
  return (
    <div
      role="alert"
      className="mx-auto mt-12 flex max-w-md flex-col items-center rounded-2xl border border-border bg-card p-8 text-center shadow-[var(--shadow-keiko-sm)]"
    >
      <div className="flex h-11 w-11 items-center justify-center rounded-full bg-warning-muted text-warning">
        <ShieldAlert className="h-5 w-5" aria-hidden="true" />
      </div>
      <h2 className="mt-4 text-[16px] font-semibold text-foreground">{title}</h2>
      <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">{description}</p>
      <Button type="button" variant="outline" className="mt-5" onClick={onBack}>
        返回工作台
      </Button>
    </div>
  )
}
