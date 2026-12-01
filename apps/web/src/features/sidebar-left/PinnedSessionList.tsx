import type { ReactNode } from 'react'
import type { SidebarProjectSnapshot } from '@keiko/protocol/extension'
import { groupSidebarSessions, type SidebarPinnedSession } from '../../models/workspace/sidebar.js'

/** 侧栏顶部独立的「置顶会话」区域；无匹配置顶会话时自动隐藏，避免占用空间。 */
export function PinnedSessionList({
  snapshot,
  renderPinnedSessionItem,
}: {
  snapshot: SidebarProjectSnapshot
  renderPinnedSessionItem: (item: SidebarPinnedSession) => ReactNode
}) {
  const { pinnedSessions } = groupSidebarSessions(snapshot)
  if (pinnedSessions.length === 0) return null

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between px-1.5 py-1 text-[12px] text-muted-foreground font-medium">
        <span>置顶会话</span>
      </div>
      <div className="space-y-1">
        {pinnedSessions.map((item) => renderPinnedSessionItem(item))}
      </div>
    </div>
  )
}
