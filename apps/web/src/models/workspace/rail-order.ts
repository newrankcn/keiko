import type { SidebarOrderPreferences } from '@keiko/protocol/extension'

/** 置顶优先，其次使用手动顺序；未记录的新增项排在同区前面，彼此保留服务端顺序。 */
export function sortRailItems<T extends { id: string }>(
  items: readonly T[],
  preferences: SidebarOrderPreferences,
): T[] {
  const pinned = new Set(preferences.pinnedIds)
  const positions = new Map(preferences.orderedIds.map((id, index) => [id, index]))
  return [...items].sort((left, right) =>
    Number(pinned.has(right.id)) - Number(pinned.has(left.id)) ||
    (positions.get(left.id) ?? -1) - (positions.get(right.id) ?? -1),
  )
}

/** 切换置顶时记下完整显示顺序，新置顶项进入置顶区首位；取消置顶不改变其他项顺序。 */
export function toggleRailPin(
  items: readonly { id: string }[],
  preferences: SidebarOrderPreferences,
  id: string,
): SidebarOrderPreferences {
  const pinned = preferences.pinnedIds.includes(id)
  const orderedIds = sortRailItems(items, preferences).map((item) => item.id)
  return {
    pinnedIds: pinned
      ? preferences.pinnedIds.filter((itemId) => itemId !== id)
      : [id, ...preferences.pinnedIds],
    orderedIds: pinned ? orderedIds : [id, ...orderedIds.filter((itemId) => itemId !== id)],
  }
}

/** 只移动原分组及同一置顶状态内的项目，保留其他分组和折叠隐藏项的顺序。 */
export function moveRailItem(
  items: readonly { id: string }[],
  preferences: SidebarOrderPreferences,
  sourceId: string,
  targetId: string,
  placement: 'before' | 'after',
): SidebarOrderPreferences {
  const ids = sortRailItems(items, preferences).map((item) => item.id)
  if (sourceId === targetId || !ids.includes(sourceId) || !ids.includes(targetId)) return preferences
  const remaining = ids.filter((id) => id !== sourceId)
  remaining.splice(remaining.indexOf(targetId) + (placement === 'after' ? 1 : 0), 0, sourceId)
  if (remaining.every((id, index) => id === ids[index])) return preferences
  const groupIds = new Set(ids)
  return {
    ...preferences,
    orderedIds: [...preferences.orderedIds.filter((id) => !groupIds.has(id)), ...remaining],
  }
}
