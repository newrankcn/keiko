import { isThinkingLevel, type ThinkingLevel } from '@keiko/protocol/domain'
import { normalizeLeftSidebarWidth } from '../layout/sidebar-width.js'
import { getGatewayInstanceId } from './api.js'

/** 本地偏好的统一存储键；值是以持久实例 ID 为键的映射对象，每项各自带版本号。 */
export const DESKTOP_PREFERENCES_STORAGE_KEY = 'keiko.preferences'

/** Desktop 可替换的键值存储边界；浏览器使用 localStorage，原生壳可注入系统应用存储。 */
export interface DesktopPreferenceStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 侧栏单类资源的显示偏好；只保存 ID，不改变服务端归属或默认列表顺序。 */
export interface RailListPreferences {
  pinnedIds: string[]
  orderedIds: string[]
}

/**
 * 仅保存在当前设备的 UI 偏好。
 * 这里只记录资源选择和显示偏好，不缓存 Project、Session、Run 或 Message 实体。
 */
export interface DesktopPreferences {
  version: 1
  lastActiveSessionId?: string
  /** 新会话默认沿用上次选择或成功提交的可用模型。 */
  lastModelId?: string
  /** 按模型保存最近选择的思考等级，使用前仍须核对模型支持范围。 */
  thinkingSelections: Record<string, ThinkingLevel>
  /** 项目与会话分别排序；已置顶会话在顶部独立置顶区展示与排序，未置顶会话留在原项目或智能体列表内。 */
  rail: Record<'projects' | 'sessions', RailListPreferences>
  /** 宽屏模式下左侧边栏的用户偏好宽度（px）。 */
  leftSidebarWidth?: number
  /** 网页标签提示默认只展示站点；启用时展示完整网址。 */
  browserTabShowFullUrl: boolean
  /** 当前实例尚未启用内置用户时，是否已明确选择跳过初始化向导、暂以单机模式继续。 */
  setupSkipped?: boolean
}

const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  version: 1,
  browserTabShowFullUrl: false,
  thinkingSelections: {},
  rail: {
    projects: { pinnedIds: [], orderedIds: [] },
    sessions: { pinnedIds: [], orderedIds: [] },
  },
}

/** 加载当前实例的本地偏好；尚未认证、存储不可用或内容损坏时返回空偏好。 */
export function loadDesktopPreferences(
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
  instanceId: string | undefined = getGatewayInstanceId(),
): DesktopPreferences {
  if (!storage || !instanceId) return createDefaultPreferences()

  const map = readPreferencesMap(storage)
  const parsed = Object.hasOwn(map, instanceId) ? map[instanceId] : undefined
  if (!isRecord(parsed) || parsed.version !== 1) return createDefaultPreferences()

  const thinkingSelections: Record<string, ThinkingLevel> = {}
  if (isRecord(parsed.thinkingSelections)) {
    for (const [modelId, level] of Object.entries(parsed.thinkingSelections)) {
      if (modelId && isThinkingLevel(level)) thinkingSelections[modelId] = level
    }
  }

  return {
    version: 1,
    lastModelId:
      typeof parsed.lastModelId === 'string' && parsed.lastModelId.trim() && parsed.lastModelId.trim() === parsed.lastModelId
        ? parsed.lastModelId
        : undefined,
    thinkingSelections,
    lastActiveSessionId:
      typeof parsed.lastActiveSessionId === 'string' && parsed.lastActiveSessionId.length > 0
        ? parsed.lastActiveSessionId
        : undefined,
    rail: {
      projects: normalizeRailListPreferences(isRecord(parsed.rail) ? parsed.rail.projects : undefined),
      sessions: normalizeRailListPreferences(isRecord(parsed.rail) ? parsed.rail.sessions : undefined),
    },
    leftSidebarWidth: normalizeLeftSidebarWidth(parsed.leftSidebarWidth),
    browserTabShowFullUrl: parsed.browserTabShowFullUrl === true,
    setupSkipped: parsed.setupSkipped === true ? true : undefined,
  }
}

/** 记录全局当前活跃的 Session ID。 */
export function rememberActiveSessionSelection(
  sessionId: string | null,
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
): void {
  if (!storage) return
  const preferences = loadDesktopPreferences(storage)
  if (sessionId) {
    preferences.lastActiveSessionId = sessionId
  } else {
    delete preferences.lastActiveSessionId
  }
  saveDesktopPreferences(preferences, storage)
}

/** 保存新会话的默认模型和该模型最近使用的思考等级；不改写已有会话的模型。 */
export function rememberLastModelSelection(
  modelId: string,
  thinkingLevel?: ThinkingLevel,
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
): void {
  if (!storage || !modelId) return
  const preferences = loadDesktopPreferences(storage)
  preferences.lastModelId = modelId
  if (thinkingLevel !== undefined) preferences.thinkingSelections[modelId] = thinkingLevel
  saveDesktopPreferences(preferences, storage)
}

/** 保存侧栏显示偏好，保留同一设备的新会话模型偏好。 */
export function rememberRailListPreferences(
  kind: 'projects' | 'sessions',
  selection: RailListPreferences,
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
): void {
  if (!storage) return
  const preferences = loadDesktopPreferences(storage)
  preferences.rail[kind] = selection
  saveDesktopPreferences(preferences, storage)
}

/** 保存当前设备的左侧边栏宽度偏好，忽略非法数值。 */
export function rememberLeftSidebarWidth(
  width: number,
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
): void {
  const normalized = normalizeLeftSidebarWidth(width)
  if (!storage || normalized === undefined) return
  const preferences = loadDesktopPreferences(storage)
  preferences.leftSidebarWidth = normalized
  saveDesktopPreferences(preferences, storage)
}

/** 记录或清除当前实例「跳过管理员初始化、以单机模式继续」的本地偏好。 */
export function rememberSetupSkipped(
  skipped: boolean,
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
  instanceId: string | undefined = getGatewayInstanceId(),
): void {
  if (!storage || !instanceId) return
  const preferences = loadDesktopPreferences(storage, instanceId)
  if (skipped) {
    preferences.setupSkipped = true
  } else {
    delete preferences.setupSkipped
  }
  saveDesktopPreferences(preferences, storage, instanceId)
}

/** 保存当前实例的标签提示偏好，返回本地存储是否写入成功。 */
export function rememberBrowserTabShowFullUrl(
  show: boolean,
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
  instanceId: string | undefined = getGatewayInstanceId(),
): boolean {
  if (!storage || !instanceId) return false
  const preferences = loadDesktopPreferences(storage, instanceId)
  preferences.browserTabShowFullUrl = show
  return saveDesktopPreferences(preferences, storage, instanceId)
}

/** 删除 Session 后清理侧栏偏好和失效的活跃选择。 */
export function forgetSessionPreferences(
  sessionId: string,
  storage: DesktopPreferenceStorage | undefined = resolveBrowserStorage(),
): void {
  if (!storage || !sessionId) return
  const preferences = loadDesktopPreferences(storage)
  preferences.rail.sessions.pinnedIds = preferences.rail.sessions.pinnedIds.filter((id) => id !== sessionId)
  preferences.rail.sessions.orderedIds = preferences.rail.sessions.orderedIds.filter((id) => id !== sessionId)
  if (preferences.lastActiveSessionId === sessionId) {
    delete preferences.lastActiveSessionId
  }
  saveDesktopPreferences(preferences, storage)
}

function readPreferencesMap(storage: DesktopPreferenceStorage): Record<string, unknown> {
  try {
    const raw = storage.getItem(DESKTOP_PREFERENCES_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function saveDesktopPreferences(
  preferences: DesktopPreferences,
  storage: DesktopPreferenceStorage,
  instanceId: string | undefined = getGatewayInstanceId(),
): boolean {
  if (!instanceId) return false
  try {
    const nextMap: Record<string, unknown> = {
      ...readPreferencesMap(storage),
      [instanceId]: preferences,
    }
    storage.setItem(DESKTOP_PREFERENCES_STORAGE_KEY, JSON.stringify(nextMap))
    return true
  } catch {
    // 本地偏好写入失败不得阻断 Gateway 业务操作。
    return false
  }
}

function resolveBrowserStorage(): DesktopPreferenceStorage | undefined {
  try {
    return typeof globalThis.localStorage === 'undefined' ? undefined : globalThis.localStorage
  } catch {
    return undefined
  }
}

function createDefaultPreferences(): DesktopPreferences {
  return {
    ...DEFAULT_DESKTOP_PREFERENCES,
    thinkingSelections: {},
    rail: {
      projects: { pinnedIds: [], orderedIds: [] },
      sessions: { pinnedIds: [], orderedIds: [] },
    },
  }
}

/** 未设置排序偏好时使用空列表；忽略损坏、空白和重复 ID。 */
function normalizeRailListPreferences(value: unknown): RailListPreferences {
  const normalizeIds = (ids: unknown): string[] => Array.isArray(ids)
    ? [...new Set(ids.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())))]
    : []
  return {
    pinnedIds: normalizeIds(isRecord(value) ? value.pinnedIds : undefined),
    orderedIds: normalizeIds(isRecord(value) ? value.orderedIds : undefined),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
