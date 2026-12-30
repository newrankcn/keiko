import type { ConversationRunView } from '@keiko/protocol/gateway'
import { parseSessionPlanLink } from '../workspace/plan-link.js'

/** 右侧栏新建空白选择页的固定标签 ID，同一侧栏最多保留一个实例。 */
export const NEW_TAB_ID = 'new-tab'

/** 可从「选择功能页面」手动添加的内置单实例功能页标识。 */
export type BuiltinSidebarPageId = 'file-manager' | 'git' | 'trace' | 'context' | 'browser'

/** 新建标签页，用于呈现「选择功能页面」列表。 */
export interface RightSidebarNewTab {
  readonly id: typeof NEW_TAB_ID
  readonly kind: 'new-tab'
}

/** 单实例内置功能标签页。 */
export interface RightSidebarBuiltinTab {
  readonly id: string
  readonly kind: 'builtin'
  readonly pageId: BuiltinSidebarPageId
}

/** 扩展通过 `sidebar.right.tab` 注册的单实例功能标签页。 */
export interface RightSidebarExtensionTab {
  readonly id: string
  readonly kind: 'extension'
  readonly extensionId: string
  readonly contributionId: string
  readonly title: string
}

/**
 * 右侧栏文件或计划文档标签页：
 * - 普通文件标签（无 `planId`）独立于会话与工作区，按规范化路径去重并在切换会话时保持打开；
 * - 计划文档标签（含 `planId`）绑定到所属会话 `sessionId`。
 */
export interface RightSidebarFileTab {
  readonly id: string
  readonly kind: 'file'
  /** 仅计划文档标签绑定所属会话；普通文件标签省略。 */
  readonly sessionId?: string | null
  /** 仅计划文档标签记录所属 Agent；普通文件标签省略。 */
  readonly agentId?: string
  readonly path: string
  /** 文件管理器根目录路径；计划文档省略。 */
  readonly root?: string
  /** 相对链接固定读取根；path 仍保存绝对目标用于去重及文件树联动。 */
  readonly readRelative?: true
  readonly line?: number
  readonly planId?: string
  /** 显式再次打开计划时递增，复用标签实例但重新读取当前文档。 */
  readonly planReloadKey?: number
  /** 可选显示名称，计划标签加载后展示可读计划标题。 */
  readonly label?: string
  /** 编辑器是否存在尚未保存的修改。 */
  readonly dirty?: boolean
  /** 首次打开时的初始模式偏好（如新建文件默认直接进入编辑态）。 */
  readonly initialMode?: 'edit' | 'preview'
  /** 跨重命名保持稳定的组件实例键，防止重命名已打开文件时丢失未保存草稿。 */
  readonly instanceKey?: string
}

/** 绑定到特定会话的文件修改差异标签页，按目标文件与首轮 Run 去重并支持多开。 */
export interface RightSidebarDiffTab {
  readonly id: string
  readonly kind: 'diff'
  readonly sessionId: string
  readonly agentId: string
  readonly path: string
  readonly changeViews: readonly ConversationRunView[]
}

/** 右侧栏可承载的全部标签页联合类型。 */
export type RightSidebarTab =
  | RightSidebarNewTab
  | RightSidebarBuiltinTab
  | RightSidebarExtensionTab
  | RightSidebarFileTab
  | RightSidebarDiffTab

/** 右侧栏多标签内存态快照（不跨页面刷新持久化）。 */
export interface RightSidebarState {
  readonly open: boolean
  readonly tabs: readonly RightSidebarTab[]
  readonly activeTabId: string | null
}

/** 当前已激活的 `sidebar.right.tab` 扩展条目元数据。 */
export interface RightSidebarExtensionDescriptor {
  readonly extensionId: string
  readonly contributionId: string
  readonly title: string
}

/** 可在「选择功能页面」中选择打开的功能页目标。 */
export type SelectableRightSidebarPage =
  | { readonly kind: 'builtin'; readonly pageId: BuiltinSidebarPageId }
  | { readonly kind: 'extension'; readonly extensionId: string; readonly contributionId: string; readonly title: string }

/** 仅用于本地路径去重的纯字符串规范化，不访问文件系统。 */
export function normalizeSidebarPath(path: string): string {
  const value = path.replaceAll('\\', '/')
  const parts = value.split('/')
  const normalized: string[] = []
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..' && normalized.length && normalized.at(-1) !== '..' && normalized.at(-1) !== '') {
      normalized.pop()
    } else if (part !== '..' || normalized.at(-1) !== '') {
      normalized.push(part)
    }
  }
  return normalized.join('/')
}

/** 从本地路径或文件名提取用于标签栏展示的短文件名。 */
export function getSidebarPathFileName(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  return normalized.split('/').at(-1) || path
}

/** 生成内置功能页的稳定单实例标签 ID。 */
export function getBuiltinTabId(pageId: BuiltinSidebarPageId): string {
  return `builtin:${pageId}`
}

/** 生成扩展视图的稳定单实例标签 ID。 */
export function getExtensionTabId(extensionId: string, contributionId: string): string {
  return `ext:${JSON.stringify([extensionId, contributionId])}`
}

/**
 * 生成文件或计划文档标签的去重 ID：
 * - 计划文档按 `plan:<sessionId>:<planId>` 绑定会话；
 * - 普通文件按 `file:<normalizedPath>` 全局去重，与会话解耦。
 */
export function getFileTabId(
  path: string,
  options?: { sessionId?: string | null; planId?: string },
): string {
  if (options?.planId) {
    return `plan:${options.sessionId ?? 'draft'}:${options.planId}`
  }
  return `file:${normalizeSidebarPath(path)}`
}

/** 生成单文件修改差异标签的去重 ID。 */
export function getDiffTabId(sessionId: string, path: string, changeViews: readonly ConversationRunView[]): string {
  const firstRunId = changeViews[0]?.run.id ?? 'unknown'
  return `diff:${sessionId}:${firstRunId}:${normalizeSidebarPath(path)}`
}

/** 创建默认收起且无标签的右侧栏初始状态。 */
export function createInitialRightSidebarState(): RightSidebarState {
  return { open: false, tabs: [], activeTabId: null }
}

/** 创建「新建标签页」实例。 */
export function createNewTab(): RightSidebarNewTab {
  return { id: NEW_TAB_ID, kind: 'new-tab' }
}

/** 解析当前处于激活状态的标签页；若 `activeTabId` 失效则回退到首个标签。 */
export function getActiveRightSidebarTab(state: RightSidebarState): RightSidebarTab | null {
  if (!state.tabs.length) return null
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null
}

/** 返回当前展开且激活的内置功能页标识，供顶栏快捷按钮高亮与切换判断。 */
export function getActiveBuiltinPage(state: RightSidebarState): BuiltinSidebarPageId | null {
  if (!state.open) return null
  const active = getActiveRightSidebarTab(state)
  return active?.kind === 'builtin' ? active.pageId : null
}

/** 展开或收起右侧栏；收起保留内存中的标签页，空标签展开时自动打开「选择功能页面」。 */
export function toggleRightSidebarOpen(state: RightSidebarState): RightSidebarState {
  if (state.open) return { ...state, open: false }
  if (state.tabs.length > 0) {
    const activeTabId = state.tabs.some((tab) => tab.id === state.activeTabId)
      ? state.activeTabId
      : state.tabs[0]!.id
    return { ...state, open: true, activeTabId }
  }
  const newTab = createNewTab()
  return { open: true, tabs: [newTab], activeTabId: newTab.id }
}

/** 仅收起右侧栏，保留内存中的标签集合以便下次展开恢复。 */
export function closeRightSidebar(state: RightSidebarState): RightSidebarState {
  if (!state.open) return state
  return { ...state, open: false }
}

/** 切换当前激活标签；仅对已存在的标签生效。 */
export function setActiveRightSidebarTab(state: RightSidebarState, tabId: string): RightSidebarState {
  if (!state.tabs.some((tab) => tab.id === tabId)) return state
  if (state.open && state.activeTabId === tabId) return state
  return { ...state, open: true, activeTabId: tabId }
}

/** 打开或聚焦唯一的「新建标签页」。 */
export function openNewTab(state: RightSidebarState): RightSidebarState {
  if (state.tabs.some((tab) => tab.id === NEW_TAB_ID)) {
    if (state.open && state.activeTabId === NEW_TAB_ID) return state
    return { ...state, open: true, activeTabId: NEW_TAB_ID }
  }
  const newTab = createNewTab()
  return { open: true, tabs: [...state.tabs, newTab], activeTabId: newTab.id }
}

/**
 * 打开或聚焦指定业务/文档标签页。
 * - 若相同去重 ID 已存在，原地更新其最新参数并聚焦；
 * - 若不存在且当前仅剩一张「新建标签页」，直接就地替换；否则追加到末尾并激活。
 */
export function openOrFocusTab(
  state: RightSidebarState,
  incoming: Exclude<RightSidebarTab, RightSidebarNewTab>,
): RightSidebarState {
  const existingIndex = state.tabs.findIndex((tab) => tab.id === incoming.id)
  if (existingIndex >= 0) {
    const existing = state.tabs[existingIndex]!
    const merged = mergeTabPayload(existing, incoming)
    const tabs = merged === existing
      ? state.tabs
      : state.tabs.map((tab, index) => (index === existingIndex ? merged : tab))
    if (state.open && state.activeTabId === incoming.id && tabs === state.tabs) return state
    return { open: true, tabs, activeTabId: incoming.id }
  }
  if (state.tabs.length === 1 && state.tabs[0]?.kind === 'new-tab') {
    return { open: true, tabs: [incoming], activeTabId: incoming.id }
  }
  return { open: true, tabs: [...state.tabs, incoming], activeTabId: incoming.id }
}

/**
 * 在「新建标签页」选择功能页面后的状态转移：
 * - 单实例页面若已打开，聚焦原标签并关闭当前的「新建标签页」；
 * - 若尚未打开，在「新建标签页」原位就地替换为目标功能页并保持激活。
 */
export function selectPageFromNewTab(
  state: RightSidebarState,
  page: SelectableRightSidebarPage,
): RightSidebarState {
  const target: RightSidebarBuiltinTab | RightSidebarExtensionTab = page.kind === 'builtin'
    ? { id: getBuiltinTabId(page.pageId), kind: 'builtin', pageId: page.pageId }
    : {
        id: getExtensionTabId(page.extensionId, page.contributionId),
        kind: 'extension',
        extensionId: page.extensionId,
        contributionId: page.contributionId,
        title: page.title,
      }

  const existingIndex = state.tabs.findIndex((tab) => tab.id === target.id)
  if (existingIndex >= 0) {
    const tabs = state.tabs
      .filter((tab) => tab.id !== NEW_TAB_ID)
      .map((tab) => (tab.id === target.id ? mergeTabPayload(tab, target) : tab))
    return { open: true, tabs, activeTabId: target.id }
  }

  const newTabIndex = state.tabs.findIndex((tab) => tab.id === NEW_TAB_ID)
  const tabs = newTabIndex >= 0
    ? state.tabs.map((tab, index) => (index === newTabIndex ? target : tab))
    : [...state.tabs, target]
  return { open: true, tabs, activeTabId: target.id }
}

/** 更多操作菜单内置入口（文件管理器 / Git / 浏览器 / 执行链路）的切换动作：当前已展开且正激活该页时收起侧栏，否则打开或聚焦。 */
export function toggleBuiltinShortcutTab(
  state: RightSidebarState,
  pageId: BuiltinSidebarPageId,
): RightSidebarState {
  const targetId = getBuiltinTabId(pageId)
  if (state.open && state.activeTabId === targetId) {
    return { ...state, open: false }
  }
  return openOrFocusTab(state, { id: targetId, kind: 'builtin', pageId })
}

/**
 * 关闭指定标签页：
 * - 若它是当前唯一的「新建标签页」，保持不变；
 * - 若关闭最后一张业务/文件标签且侧栏处于展开态，保持侧栏展开并自动切回「新建标签页」；
 * - 若仍有其他标签且关闭的是激活项，优先聚焦右侧相邻标签，否则聚焦左侧相邻标签。
 */
export function closeRightSidebarTab(state: RightSidebarState, tabId: string): RightSidebarState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return state
  if (state.tabs.length === 1 && state.tabs[0]?.kind === 'new-tab') return state

  const remaining = state.tabs.filter((tab) => tab.id !== tabId)
  if (remaining.length === 0) {
    if (!state.open) return { open: false, tabs: [], activeTabId: null }
    const newTab = createNewTab()
    return { open: true, tabs: [newTab], activeTabId: newTab.id }
  }

  let nextActiveId = state.activeTabId
  if (state.activeTabId === tabId || !remaining.some((tab) => tab.id === nextActiveId)) {
    nextActiveId = remaining[Math.min(index, remaining.length - 1)]!.id
  }
  return { ...state, tabs: remaining, activeTabId: nextActiveId }
}

/**
 * 在已打开的文件或计划标签内点击相对文件链接或计划链接：
 * - 跨会话计划链接直接忽略；
 * - 从计划标签点击普通本地项目文件时，保留原计划标签并新开或聚焦目标文件标签；
 * - 若目标已有打开标签则更新行号并聚焦该标签，避免重复标签；
 * - 否则在当前标签内原地导航至新目标。
 */
export function navigateFileTab(
  state: RightSidebarState,
  tabId: string,
  target: Pick<RightSidebarFileTab, 'path' | 'line' | 'root' | 'readRelative'>,
  activeSessionId?: string | null,
): RightSidebarState {
  const { path, line, root, readRelative } = target
  const currentIndex = state.tabs.findIndex((tab) => tab.id === tabId)
  if (currentIndex < 0) return state
  const current = state.tabs[currentIndex]!
  if (current.kind !== 'file') return state

  // 已解析的相对文件目标不是会话计划地址，即使其绝对路径恰好形似该地址。
  const plan = readRelative ? null : parseSessionPlanLink(path)
  if (plan) {
    const allowedSessionId = current.sessionId ?? activeSessionId ?? null
    if (plan.sessionId !== allowedSessionId) return state
  }

  const nextId = getFileTabId(path, plan ? { sessionId: plan.sessionId, planId: plan.planId } : undefined)
  const nextTab: RightSidebarFileTab = plan
    ? {
        id: nextId,
        kind: 'file',
        sessionId: plan.sessionId,
        agentId: current.agentId,
        path,
        line,
        planId: plan.planId,
        instanceKey: nextId,
      }
    : {
        id: nextId,
        kind: 'file',
        path,
        root: root ?? current.root,
        readRelative,
        line,
        instanceKey: nextId,
      }

  // 在计划文档中查看参考项目文件时保留计划标签，方便对照评审。
  if (current.planId && !plan) {
    return openOrFocusTab(state, nextTab)
  }

  if (nextId !== tabId) {
    const duplicateIndex = state.tabs.findIndex((tab) => tab.id === nextId)
    if (duplicateIndex >= 0) {
      const merged = mergeTabPayload(state.tabs[duplicateIndex]!, nextTab)
      const tabs = state.tabs.map((tab, index) => (index === duplicateIndex ? merged : tab))
      return { open: true, tabs, activeTabId: nextId }
    }
  }

  const merged = nextId === tabId ? mergeTabPayload(current, nextTab) : nextTab
  const tabs = state.tabs.map((tab, index) => (index === currentIndex ? merged : tab))
  return { open: true, tabs, activeTabId: nextId }
}

/** 更新文件/计划预览标签的展示名称（例如计划加载完成后显示可读计划标题）。 */
export function updateFileTabLabel(state: RightSidebarState, tabId: string, label: string): RightSidebarState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return state
  const current = state.tabs[index]!
  if (current.kind !== 'file' || current.label === label) return state
  const tabs = state.tabs.map((tab, i) => (i === index ? { ...current, label } : tab))
  return { ...state, tabs }
}

/** 更新单个文件标签的未保存脏标记，供标签栏提示与关闭拦截使用。 */
export function setFileTabDirty(state: RightSidebarState, tabId: string, dirty: boolean): RightSidebarState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return state
  const current = state.tabs[index]!
  if (current.kind !== 'file' || Boolean(current.dirty) === dirty) return state
  const tabs = state.tabs.map((tab, i) => (i === index ? { ...current, dirty } : tab))
  return { ...state, tabs }
}

function isTabUnderPath(tab: RightSidebarTab, normalizedTarget: string, kind: 'file' | 'directory'): tab is RightSidebarFileTab {
  if (tab.kind !== 'file' || tab.planId) return false
  const tabPath = normalizeSidebarPath(tab.path)
  if (tabPath === normalizedTarget) return true
  return kind === 'directory' && tabPath.startsWith(`${normalizedTarget}/`)
}

/** 判断指定文件或目录下是否存在已打开且尚未保存的编辑器标签。 */
export function hasDirtyFileTabsUnderPath(
  state: RightSidebarState,
  targetAbsolutePath: string,
  kind: 'file' | 'directory',
): boolean {
  const normalizedTarget = normalizeSidebarPath(targetAbsolutePath)
  return state.tabs.some((tab) => isTabUnderPath(tab, normalizedTarget, kind) && Boolean(tab.dirty))
}

function rewritePathPrefix(
  value: string,
  oldNorm: string,
  newPath: string,
  kind: 'file' | 'directory',
): string | null {
  const norm = normalizeSidebarPath(value)
  if (norm === oldNorm) return newPath
  if (kind === 'directory' && norm.startsWith(`${oldNorm}/`)) {
    return `${newPath.replace(/[\\/]+$/, '')}${norm.slice(oldNorm.length)}`
  }
  return null
}

/** 文件或目录重命名后同步更新所有受影响的已打开文件标签路径、根目录与 ID，保留未保存草稿实例键。 */
export function renameFileTabsForPath(
  state: RightSidebarState,
  options: { oldPath: string; newPath: string; kind: 'file' | 'directory' },
): RightSidebarState {
  const oldNorm = normalizeSidebarPath(options.oldPath)
  const newNorm = normalizeSidebarPath(options.newPath)
  if (oldNorm === newNorm) return state

  let changed = false
  let nextActiveId = state.activeTabId
  const seenIds = new Set<string>()
  const nextTabs: RightSidebarTab[] = []

  for (const tab of state.tabs) {
    if (tab.kind !== 'file' || tab.planId) {
      if (!seenIds.has(tab.id)) {
        seenIds.add(tab.id)
        nextTabs.push(tab)
      }
      continue
    }
    const rewrittenPath = rewritePathPrefix(tab.path, oldNorm, options.newPath, options.kind)
    const rewrittenRoot = tab.root ? rewritePathPrefix(tab.root, oldNorm, options.newPath, options.kind) : null
    if (rewrittenPath === null && rewrittenRoot === null) {
      if (!seenIds.has(tab.id)) {
        seenIds.add(tab.id)
        nextTabs.push(tab)
      }
      continue
    }
    const updatedPath = rewrittenPath ?? tab.path
    const updatedRoot = rewrittenRoot ?? tab.root
    const updatedId = getFileTabId(updatedPath)
    changed = true
    if (nextActiveId === tab.id) nextActiveId = updatedId
    if (!seenIds.has(updatedId)) {
      seenIds.add(updatedId)
      nextTabs.push({
        ...tab,
        id: updatedId,
        path: updatedPath,
        ...(updatedRoot !== undefined ? { root: updatedRoot } : {}),
        label: rewrittenPath !== null ? undefined : tab.label,
        instanceKey: tab.instanceKey ?? tab.id,
      })
    }
  }

  if (!changed) return state
  return { ...state, tabs: nextTabs, activeTabId: nextActiveId }
}

/** 文件或目录删除后关闭所有对应的已打开文件标签。 */
export function closeFileTabsForPath(
  state: RightSidebarState,
  options: { path: string; kind: 'file' | 'directory' },
): RightSidebarState {
  const targetNorm = normalizeSidebarPath(options.path)
  const removed = state.tabs.some((tab) => isTabUnderPath(tab, targetNorm, options.kind))
  if (!removed) return state
  const remaining = state.tabs.filter((tab) => !isTabUnderPath(tab, targetNorm, options.kind))
  return finalizeReconciledTabs(state, remaining)
}

/**
 * 切换会话时仅清理属于旧会话的计划文档预览与修改差异标签；
 * 常驻功能标签及与会话解耦的本地文件编辑标签保持打开不丢失草稿。
 */
export function reconcileRightSidebarForSession(
  state: RightSidebarState,
  sessionId: string | null,
): RightSidebarState {
  const isStale = (tab: RightSidebarTab): boolean =>
    (tab.kind === 'file' && Boolean(tab.planId) && (tab.sessionId ?? null) !== sessionId) ||
    (tab.kind === 'diff' && tab.sessionId !== sessionId)

  if (!state.tabs.some(isStale)) return state
  const remaining = state.tabs.filter((tab) => !isStale(tab))
  return finalizeReconciledTabs(state, remaining)
}

/**
 * 当扩展热加载、禁用或卸载时，清理失效的扩展标签并同步存活扩展的最新标题。
 * 无实质变化时返回原对象引用，避免触发多余的 React 重渲染。
 */
export function reconcileRightSidebarExtensions(
  state: RightSidebarState,
  extensions: readonly RightSidebarExtensionDescriptor[],
): RightSidebarState {
  const available = new Map(
    extensions.map((item) => [getExtensionTabId(item.extensionId, item.contributionId), item] as const),
  )

  let changed = false
  const remaining: RightSidebarTab[] = []
  for (const tab of state.tabs) {
    if (tab.kind !== 'extension') {
      remaining.push(tab)
      continue
    }
    const matched = available.get(tab.id)
    if (!matched) {
      changed = true
      continue
    }
    if (matched.title !== tab.title) {
      changed = true
      remaining.push({ ...tab, title: matched.title })
    } else {
      remaining.push(tab)
    }
  }

  if (!changed) return state
  return finalizeReconciledTabs(state, remaining)
}

function mergeTabPayload(
  existing: RightSidebarTab,
  incoming: Exclude<RightSidebarTab, RightSidebarNewTab>,
): RightSidebarTab {
  if (existing.kind === 'file' && incoming.kind === 'file') {
    const nextLabel = incoming.label ?? (existing.path === incoming.path || existing.planId && existing.planId === incoming.planId ? existing.label : undefined)
    const nextRoot = incoming.root ?? existing.root
    const nextReadRelative = incoming.readRelative ??
      (existing.path === incoming.path && existing.root === nextRoot ? existing.readRelative : undefined)
    const nextInitialMode = incoming.initialMode ?? existing.initialMode
    const nextInstanceKey = existing.instanceKey ?? incoming.instanceKey
    const planReloadKey = incoming.planId ? (existing.planReloadKey ?? 0) + 1 : undefined
    if (
      existing.sessionId === incoming.sessionId &&
      existing.agentId === incoming.agentId &&
      existing.path === incoming.path &&
      existing.root === nextRoot &&
      existing.readRelative === nextReadRelative &&
      existing.line === incoming.line &&
      existing.planId === incoming.planId &&
      existing.planReloadKey === planReloadKey &&
      existing.label === nextLabel &&
      existing.initialMode === nextInitialMode
    ) {
      return existing
    }
    return {
      ...incoming,
      ...(planReloadKey !== undefined ? { planReloadKey } : {}),
      ...(nextRoot ? { root: nextRoot } : {}),
      ...(nextReadRelative ? { readRelative: nextReadRelative } : {}),
      ...(nextLabel ? { label: nextLabel } : {}),
      ...(existing.dirty !== undefined ? { dirty: existing.dirty } : {}),
      ...(nextInitialMode ? { initialMode: nextInitialMode } : {}),
      ...(nextInstanceKey ? { instanceKey: nextInstanceKey } : {}),
    }
  }
  if (existing.kind === 'diff' && incoming.kind === 'diff') {
    if (
      existing.agentId === incoming.agentId &&
      existing.path === incoming.path &&
      existing.changeViews === incoming.changeViews
    ) {
      return existing
    }
    return incoming
  }
  if (existing.kind === 'extension' && incoming.kind === 'extension') {
    return existing.title === incoming.title ? existing : incoming
  }
  return existing
}

function finalizeReconciledTabs(
  previous: RightSidebarState,
  remaining: readonly RightSidebarTab[],
): RightSidebarState {
  if (remaining.length === 0) {
    if (!previous.open) return { open: false, tabs: [], activeTabId: null }
    const newTab = createNewTab()
    return { open: true, tabs: [newTab], activeTabId: newTab.id }
  }

  if (previous.activeTabId && remaining.some((tab) => tab.id === previous.activeTabId)) {
    return { ...previous, tabs: remaining }
  }

  const prevActiveIndex = previous.tabs.findIndex((tab) => tab.id === previous.activeTabId)
  let fallbackId: string | null = null
  if (prevActiveIndex >= 0) {
    const remainingIds = new Set(remaining.map((tab) => tab.id))
    for (let i = prevActiveIndex + 1; i < previous.tabs.length; i++) {
      const candidate = previous.tabs[i]!.id
      if (remainingIds.has(candidate)) {
        fallbackId = candidate
        break
      }
    }
    if (!fallbackId) {
      for (let i = prevActiveIndex - 1; i >= 0; i--) {
        const candidate = previous.tabs[i]!.id
        if (remainingIds.has(candidate)) {
          fallbackId = candidate
          break
        }
      }
    }
  }
  return { ...previous, tabs: remaining, activeTabId: fallbackId ?? remaining[0]!.id }
}
