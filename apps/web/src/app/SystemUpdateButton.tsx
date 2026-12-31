import { ArrowUpCircle, Loader2 } from 'lucide-react'
import { useNavigate } from 'react-router'
import { usePermission } from '../features/auth/usePermission.js'
import { useDesktopUpdateState } from '../models/desktop/bridge.js'
import { getSystemUpdateActivity } from '../models/gateway/system-update-presentation.js'
import { shouldNotifyUpdate } from '../models/gateway/system-updates.js'
import { IconButton } from '../ui/icon-button.js'
import { SYSTEM_UPDATE_PATH } from './settings/settings-routes.js'
import { useSystemUpdates } from './useSystemUpdates.js'

const ringColors = {
  pending: 'text-muted-foreground/40',
  completed: 'text-primary',
  current: 'text-brand-accent',
  failed: 'text-destructive',
}

/** 有系统管理权限时才显示可提醒的版本或进行中的更新。点击只定位详情，保留原会话。 */
export function SystemUpdateButton({ returnTo, onOpen, tooltipSide = 'top' }: {
  returnTo: string
  onOpen?: () => void
  tooltipSide?: 'top' | 'bottom'
}) {
  const canManageSystem = usePermission('system:manage')
  const state = useSystemUpdates()
  const desktopUpdate = useDesktopUpdateState()
  const navigate = useNavigate()
  if (!canManageSystem) return null

  if (desktopUpdate) {
    const downloading = desktopUpdate.status === 'downloading'
    const installing = desktopUpdate.status === 'installing'
    const hasUpdate = desktopUpdate.status === 'available' || desktopUpdate.status === 'downloaded' || downloading || installing
    if (!hasUpdate) return null
    const description = installing
      ? '正在准备安装桌面更新'
      : desktopUpdate.status === 'downloaded'
        ? `v${desktopUpdate.latestVersion ?? ''} 已就绪，点击重启安装`
        : downloading
          ? `正在下载桌面更新（${desktopUpdate.progressPercent ?? 0}%）`
          : `发现桌面新版本 v${desktopUpdate.latestVersion ?? ''}`
    return (
      <IconButton
        type="button"
        size="icon-sm"
        aria-label={`查看桌面更新 · ${description}`}
        tooltip={description}
        tooltipSide={tooltipSide}
        className="text-primary hover:text-primary"
        onClick={() => {
          navigate(SYSTEM_UPDATE_PATH, { state: { returnTo } })
          onOpen?.()
        }}
      >
        {downloading || installing ? <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" /> : <ArrowUpCircle className="size-4" aria-hidden="true" />}
      </IconButton>
    )
  }

  const activity = getSystemUpdateActivity(state)
  const version = !activity && shouldNotifyUpdate(state) ? state.result?.latestVersion : undefined
  if (!activity && !version) return null

  const description = activity?.label ?? `发现新版本 ${version}`
  return (
    <IconButton
      type="button"
      size="icon-sm"
      aria-label={`查看更新 · ${description}`}
      tooltip={`${description} · 查看更新`}
      tooltipSide={tooltipSide}
      className="text-primary hover:text-primary"
      onClick={() => {
        navigate(SYSTEM_UPDATE_PATH, { state: { returnTo } })
        onOpen?.()
      }}
    >
      {!activity ? <ArrowUpCircle className="size-4" aria-hidden="true" />
        : activity.kind === 'indeterminate' ? <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
        : <svg viewBox="0 0 20 20" className="size-5" fill="none" aria-hidden="true">
          {activity.stages.map(({ stage, state: stageState }, index, stages) => (
            <circle
              key={stage}
              cx={10} cy={10} r={8}
              pathLength={stages.length}
              transform={`rotate(${index * 360 / stages.length - 90} 10 10)`}
              stroke="currentColor"
              strokeWidth={stageState === 'current' || stageState === 'failed' ? 2.5 : 1.8}
              strokeLinecap="round"
              strokeDasharray={`0.62 ${stages.length - 0.62}`}
              className={ringColors[stageState]}
            />
          ))}
        </svg>}
    </IconButton>
  )
}
