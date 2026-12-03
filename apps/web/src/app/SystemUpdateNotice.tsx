import { Link, useLocation } from 'react-router'
import { ArrowUpCircle } from 'lucide-react'
import { shouldNotifyUpdate, skipSystemUpdate } from '../models/gateway/system-updates.js'
import { useSystemUpdates } from './useSystemUpdates.js'
import { Button } from '../ui/button.js'

/** 全局非模态提示只导航到设置；跳过版本不影响手动更新入口，居中避开顶栏操作区。 */
export function SystemUpdateNotice() {
  const state = useSystemUpdates()
  const location = useLocation()
  if (location.pathname === '/connect' || location.pathname === '/setup' || location.pathname === '/settings/system') return null
  if (!state.status?.active && !shouldNotifyUpdate()) return null
  const topClass = location.pathname.startsWith('/settings') ? 'top-[104px]' : 'top-14'
  return (
    <aside className={`fixed left-1/2 ${topClass} z-50 flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-[13px] shadow-md`} aria-label="版本更新提示" role="status">
      <ArrowUpCircle className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
      <span>{state.status?.active ? state.settings?.product === 'desktop'
        ? 'Keiko 应用正在更新，暂时无法开始新任务。' : 'Gateway 正在更新，暂时无法开始新任务。' : '发现新版本 ' + state.result?.latestVersion}</span>
      <Link className="font-medium text-primary underline underline-offset-2" to="/settings/system">查看更新</Link>
      {!state.status?.active && <Button type="button" variant="ghost" size="sm" onClick={skipSystemUpdate}>跳过此版本</Button>}
    </aside>
  )
}

