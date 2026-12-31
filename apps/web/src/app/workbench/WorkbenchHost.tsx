import React, { lazy, Suspense, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import type { AccessMode, SessionMode } from '@keiko/protocol'
import { getDefaultThinkingLevel, getModelThinkingLevels, isRunTerminalStatus } from '@keiko/protocol/domain'
import type { DeleteFileEntryResult, FileDocument, RenameFileEntryResult, SessionCapabilities, ModelProviderView, OrcaModelOption, ConversationRunView } from '@keiko/protocol/gateway'
import type { Project, Run, RunStatus } from '../../models/types.js'
import { appStore, selectCurrentAgent, selectSessionWorkingDirectory } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'
import {
  listProjects,
  createProject,
  getGatewayHomeDirectory,
  getGatewayStatus,
  listAgents,
  listSessions,
  deleteSession,
  updateSession,
  cancelRun,
  resumeRun,
  prepareGatewayConnection,
  isGatewayAuthenticationError,
  isAutomationsAvailable,
  isManagedBrowserAvailable,
  isPlanImplementationAvailable,
  isTerminalAvailable,
  listModelProviders, gatewayClient,
} from '../../models/gateway/api.js'
import { isVersionConflictError, notifyVersionConflict } from '../../models/gateway/version-conflict.js'
import { resolveSandboxSelectionState, useGatewayCapabilities } from '../../models/gateway/capabilities-store.js'
import { getNewSessionDraftKey, promptDraftStore } from '../../models/conversation/prompt-draft-store.js'
import { useConversation } from '../../features/conversation/useConversation.js'
import { useConversationSubmission } from '../../features/conversation/useConversationSubmission.js'
import { useSessionOverview } from '../../features/workspace/useSessionOverview.js'
import { ChannelReplyControl, useChannelReplies } from '../../features/conversation/ChannelReplyControl.js'
import { SessionInputQueue } from '../../features/conversation/SessionInputQueue.js'
import { ContextInspector } from '../../features/context-inspector/ContextInspector.js'
import { ExecutionTracePanel } from '../../features/execution-trace/ExecutionTracePanel.js'
import { GitChangesPanel } from '../../features/git/GitChangesPanel.js'
import { FileEditorPanel } from '../../features/file-manager/FileEditorPanel.js'
import { FileManagerPanel } from '../../features/file-manager/FileManagerPanel.js'
import {
  findMatchingFileRoot,
  localFileManagerAdapter,
  type FileRootDescriptor,
} from '../../features/file-manager/adapter.js'
import { FilePreviewPanel } from '../../features/file-preview/FilePreviewPanel.js'
import { RunFileChangePanel } from '../../features/conversation/RunFileChanges.js'
import { MessageTimeline } from '../../features/conversation/MessageTimeline.js'
import { SessionTodoList } from '../../features/conversation/SessionTodoList.js'
import { QuestionComposer, type QuestionDraft } from '../../features/conversation/QuestionComposer.js'
import { AutomationFollowupComposer } from '../../features/conversation/AutomationFollowupComposer.js'
import { PromptComposer } from '../../features/conversation/PromptComposer.js'
import { conversationModels, draftModelId, isOrcaSelection } from '../../features/conversation/conversation-models.js'
import type { PromptEditorHandle } from '../../features/conversation/PromptEditor.js'
import { ProjectManager } from '../../features/project/ProjectManager.js'
import { SystemDirectoryPicker } from '../../features/directory-picker/SystemDirectoryPicker.js'
import { ProjectWorktreePicker } from '../../features/project/ProjectWorktreePicker.js'
import { toast } from 'sonner'
import { getSessionSource } from '../../models/workspace/session-source.js'
import { parseLocalFileLink, resolveLocalFileTarget } from '../../ui/file-links.js'
import { parseSessionPlanLink } from '../../models/workspace/plan-link.js'

import type { SidebarProjectHostActions, SidebarProjectSnapshot } from '@keiko/protocol/extension'
import { CalendarClock, ExternalLink, FolderGit2, Loader2, Play, ShieldAlert, Square } from 'lucide-react'
import { notificationStore } from '../../models/notifications/notification-store.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { InternalRegion, ProjectSlot } from '../../runtime/slot-renderer.js'
import { AppFrame } from '../../features/layout/AppFrame.js'
import { BrowserPanelPortal } from '../../features/managed-browser/BrowserPanelPortal.js'
import { SidebarResizeHandle } from '../../features/layout/SidebarResizeHandle.js'
import { LeftSidebar } from '../../features/sidebar-left/LeftSidebar.js'
import { PinnedSessionList } from '../../features/sidebar-left/PinnedSessionList.js'
import { useSidebarRows } from '../../features/sidebar-left/useSidebarRows.js'
import { RightSidebar, type RenderableRightSidebarTab } from '../../features/sidebar-right/RightSidebar.js'
import { ProjectTree } from '../../features/project/ProjectTree.js'
import { SaveProjectDialog } from '../../features/project/SaveProjectDialog.js'
import { ConversationList } from '../../features/conversation/ConversationList.js'
import { ConversationHeader } from '../../features/conversation/ConversationHeader.js'
import { ConversationPane } from '../../features/conversation/ConversationPane.js'
import { SessionDialogs } from '../../features/conversation/SessionDialogs.js'
import {
  closeFileTabsForPath,
  closeRightSidebar,
  closeRightSidebarTab,
  createInitialRightSidebarState,
  getActiveBuiltinPage,
  getBuiltinTabId,
  getDiffTabId,
  getFileTabId,
  getSidebarPathFileName,
  hasDirtyFileTabsUnderPath,
  navigateFileTab,
  openNewTab,
  openOrFocusTab,
  reconcileRightSidebarExtensions,
  reconcileRightSidebarForSession,
  renameFileTabsForPath,
  selectPageFromNewTab,
  setActiveRightSidebarTab,
  setFileTabDirty,
  toggleBuiltinShortcutTab,
  toggleRightSidebarOpen,
  updateFileTabLabel,
  type BuiltinSidebarPageId,
  type RightSidebarExtensionDescriptor,
  type SelectableRightSidebarPage,
} from '../../models/layout/right-sidebar.js'
import { resolveFileManagerRoots, resolveWorkspaceRoots } from '../../models/workspace/workspace-roots.js'
import { subscribeViewport, getViewportWidth, LEFT_SIDEBAR_MIN_WIDTH, RIGHT_SIDEBAR_MIN_WIDTH } from '../../models/layout/viewport.js'
import { RIGHT_SIDEBAR_DEFAULT_WIDTH, resolveSidebarLayoutWidths } from '../../models/layout/sidebar-width.js'
import { useAnyPermission, useAuth, usePermission } from '../../features/auth/usePermission.js'
import { useTerminalWorkspace } from '../../features/terminal/TerminalPanel.js'
import { AutomationsWorkbenchLayoutContext } from '../../features/automations/AutomationsShell.js'
import { SystemUpdateButton } from '../SystemUpdateButton.js'

const AutomationsListPage = lazy(() => import('../../features/automations/AutomationsListPage.js')
  .then((module) => ({ default: module.AutomationsListPage })))
const AutomationFormPage = lazy(() => import('../../features/automations/AutomationFormPage.js')
  .then((module) => ({ default: module.AutomationFormPage })))
const AutomationDetailPage = lazy(() => import('../../features/automations/AutomationDetailPage.js')
  .then((module) => ({ default: module.AutomationDetailPage })))

export type WorkbenchAutomationView = 'list' | 'create' | 'detail' | 'edit'

/** 工作台路由装配入口，连接会话模型与各区域的固定操作。 */
export function WorkbenchHost({ onAuthenticationRequired, onDisconnect, automationView }: {
  /** 鉴权失效时先验证最新凭据，确认失效后卸载任务台并交回登录页。 */
  onAuthenticationRequired?: () => void | Promise<unknown>
  /** 仅退出客户端连接，服务端任务继续运行。 */
  onDisconnect?: (options?: { revokeAll?: boolean }) => void
  /** 传入时在主内容区渲染自动化管理视图，同时保持左侧导航区域可见。 */
  automationView?: WorkbenchAutomationView
}) {
  const isAutomationView = Boolean(automationView)
  const canWriteChat = usePermission('chat:write')
  const canReply = usePermission('channel:reply')
  const canFullAccess = usePermission('chat:full_access')
  const canWriteProjects = usePermission('project:write')
  const canManageAutomations = usePermission('automation:manage')
  const canReadFileManager = useAnyPermission(['file_manager:read', 'file_manager:write'])
  const canWriteFileManager = usePermission('file_manager:write')
  const canViewBrowser = usePermission('browser:view')
  const canOperateBrowser = usePermission('browser:operate')
  const isGatewayHealthy = useStore(appStore, (state) => state.isGatewayHealthy)
  const attentionBySession = useStore(notificationStore, (state) => state.attentionBySession)
  const automationAttentionCount = useMemo(
    () => Object.values(attentionBySession).filter((item) => Boolean(item.automationId)).length,
    [attentionBySession],
  )
  const browserAvailable = canViewBrowser && isGatewayHealthy && isManagedBrowserAvailable()
  const effectiveFileManagerAdapter = useMemo(
    () => (canWriteFileManager
      ? localFileManagerAdapter
      : {
          listDirectory: localFileManagerAdapter.listDirectory,
          searchFiles: localFileManagerAdapter.searchFiles,
          readFile: localFileManagerAdapter.readFile,
        }),
    [canWriteFileManager],
  )
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const location = useLocation()
  const navigate = useNavigate()
  const { sessionId, automationId } = useParams<{ sessionId: string; automationId: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const anchorRunId = searchParams.get('runId')
  const windowWidth = useSyncExternalStore(subscribeViewport, getViewportWidth)
  const isWide = windowWidth >= RIGHT_SIDEBAR_MIN_WIDTH
  const isNarrow = windowWidth < LEFT_SIDEBAR_MIN_WIDTH
  const [sessionDrawerOpen, setSessionDrawerOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [rightSidebar, setRightSidebar] = useState(createInitialRightSidebarState)
  const [browserExpanded, setBrowserExpanded] = useState(false)
  const [sidebarBrowserHost, setSidebarBrowserHost] = useState<HTMLDivElement | null>(null)
  const [expandedBrowserHost, setExpandedBrowserHost] = useState<HTMLDivElement | null>(null)
  const rightSidebarRef = useRef(rightSidebar)
  rightSidebarRef.current = rightSidebar
  const [gitRefreshKey, setGitRefreshKey] = useState(0)
  const [focusedGitRoot, setFocusedGitRoot] = useState<{ path: string; nonce: number } | null>(null)
  const [fileTreeRefreshKey, setFileTreeRefreshKey] = useState(0)
  const [customFileManagerRoot, setCustomFileManagerRoot] = useState<string | null>(null)
  const [lastFocusedFilePath, setLastFocusedFilePath] = useState<string | null>(null)
  const [draggingLeftWidth, setDraggingLeftWidth] = useState<number | null>(null)
  const [filePanelWidth, setFilePanelWidth] = useState(RIGHT_SIDEBAR_DEFAULT_WIDTH)
  const fileManagerRootsRef = useRef<readonly FileRootDescriptor[]>([])
  useEffect(() => {
    setRightSidebar((current) => reconcileRightSidebarForSession(current, sessionId ?? null))
  }, [sessionId])
  useEffect(() => {
    const active = rightSidebar.tabs.find((tab) => tab.id === rightSidebar.activeTabId)
    if (active?.kind === 'file' && !active.planId) {
      setLastFocusedFilePath(active.path)
    }
  }, [rightSidebar.tabs, rightSidebar.activeTabId])
  const previewDirectory = useStore(appStore, (state) => selectSessionWorkingDirectory(state, sessionId))
  const resolveLinkedFile = useCallback((href: string, root: string | null, documentRelativePath?: string) => {
    const link = parseLocalFileLink(href)
    if (!link) return null
    if (!canReadFileManager) {
      toast.error('当前账号缺少文件管理器查看权限（file_manager:read）')
      return null
    }
    const target = resolveLocalFileTarget(link, root, documentRelativePath)
    if ('error' in target) {
      toast.error(target.error)
      return null
    }
    return { ...target, root: target.root ?? findMatchingFileRoot(target.path, fileManagerRootsRef.current)?.path }
  }, [canReadFileManager])
  const handleOpenFile = useCallback((href: string, run: Run) => {
    const state = appStore.getState()
    const session = state.sessions.find((item) => item.id === run.sessionId)
    if (!session || state.currentSessionId !== session.id) return
    if (session.executionMode === 'sandbox') {
      toast.info('请从回复下方的文件卡片或标题栏的「会话文件」打开沙盒文件。')
      return
    }
    const plan = parseSessionPlanLink(href)
    if (plan) {
      if (plan.sessionId !== session.id) return
      setRightSidebar((current) =>
        openOrFocusTab(current, {
          id: getFileTabId(href, { sessionId: plan.sessionId, planId: plan.planId }),
          kind: 'file',
          sessionId: plan.sessionId,
          agentId: run.agentId,
          path: href,
          planId: plan.planId,
        }),
      )
      return
    }
    const target = resolveLinkedFile(href, selectSessionWorkingDirectory(state, session.id))
    if (!target) return
    setRightSidebar((current) =>
      openOrFocusTab(current, { id: getFileTabId(target.path), kind: 'file', ...target }),
    )
  }, [resolveLinkedFile])
  const handleOpenFileChange = useCallback((path: string, views: readonly ConversationRunView[]) => {
    const view = views[views.length - 1]
    if (!view) return
    setRightSidebar((current) =>
      openOrFocusTab(current, {
        id: getDiffTabId(view.run.sessionId, path, views),
        kind: 'diff',
        sessionId: view.run.sessionId,
        agentId: view.run.agentId,
        path,
        changeViews: views,
      }),
    )
  }, [])
  const handleSelectRightTab = useCallback((tabId: string) => {
    setRightSidebar((current) => setActiveRightSidebarTab(current, tabId))
  }, [])
  const handleCloseRightTab = useCallback((tabId: string) => {
    const target = rightSidebarRef.current.tabs.find((tab) => tab.id === tabId)
    if (
      target?.kind === 'file' &&
      target.dirty &&
      !window.confirm('该文件有未保存的修改，关闭标签将丢弃未保存内容，确定关闭？')
    ) {
      return
    }
    setRightSidebar((current) => closeRightSidebarTab(current, tabId))
  }, [])
  const handleNewRightTab = useCallback(() => {
    setRightSidebar(openNewTab)
  }, [])
  const handleSelectRightPage = useCallback((page: SelectableRightSidebarPage) => {
    if (page.kind === 'builtin' && page.pageId === 'browser' && !browserAvailable) return
    setRightSidebar((current) => selectPageFromNewTab(current, page))
  }, [browserAvailable])
  const handleSyncRightExtensions = useCallback((extensions: readonly RightSidebarExtensionDescriptor[]) => {
    setRightSidebar((current) => reconcileRightSidebarExtensions(current, extensions))
  }, [])
  const handleCloseRightSidebar = useCallback(() => {
    setRightSidebar(closeRightSidebar)
  }, [])
  const handleToggleBuiltinTab = useCallback((pageId: BuiltinSidebarPageId) => {
    setRightSidebar((current) => toggleBuiltinShortcutTab(current, pageId))
  }, [])
  const handleFocusGitRoot = useCallback((rootPath: string) => {
    setRightSidebar((current) =>
      openOrFocusTab(current, {
        id: getBuiltinTabId('git'),
        kind: 'builtin',
        pageId: 'git',
      }),
    )
    setFocusedGitRoot((current) => ({ path: rootPath, nonce: (current?.nonce ?? 0) + 1 }))
  }, [])
  const handleToggleRightSidebar = useCallback(() => {
    setRightSidebar(toggleRightSidebarOpen)
  }, [])
  const handleNavigateFileTab = useCallback((tabId: string, href: string, source?: Pick<FileDocument, 'root' | 'relativePath'>) => {
    const target = parseSessionPlanLink(href) ? { path: href } : resolveLinkedFile(
      href,
      source?.root ?? selectSessionWorkingDirectory(appStore.getState(), sessionId),
      source?.relativePath,
    )
    if (target) setRightSidebar((current) => navigateFileTab(current, tabId, target, sessionId ?? null))
  }, [resolveLinkedFile, sessionId])
  const handleFileTabTitleResolved = useCallback((tabId: string, label: string) => {
    setRightSidebar((current) => updateFileTabLabel(current, tabId, label))
  }, [])
  const handleFileTabDirtyChange = useCallback((tabId: string, dirty: boolean) => {
    setRightSidebar((current) => setFileTabDirty(current, tabId, dirty))
  }, [])
  const handleFileEntryRenamed = useCallback((result: RenameFileEntryResult) => {
    setRightSidebar((current) =>
      renameFileTabsForPath(current, { oldPath: result.oldPath, newPath: result.path, kind: result.kind }),
    )
    setLastFocusedFilePath((current) => (current === result.oldPath ? result.path : current))
  }, [])
  const handleFileRootRenamed = useCallback((result: RenameFileEntryResult) => {
    setCustomFileManagerRoot(result.path)
  }, [])
  const handleFileEntryDeleted = useCallback((result: DeleteFileEntryResult) => {
    setRightSidebar((current) =>
      closeFileTabsForPath(current, { path: result.path, kind: result.kind }),
    )
    setLastFocusedFilePath((current) => (current === result.path ? null : current))
  }, [])
  const handleFileRootDeleted = useCallback((_result: DeleteFileEntryResult, parentDirectory: string | null) => {
    setCustomFileManagerRoot(parentDirectory)
  }, [])
  const hasDirtyTabsUnderPath = useCallback((_rootPath: string, _relativePath: string, absolutePath: string) => (
    hasDirtyFileTabsUnderPath(rightSidebarRef.current, absolutePath, 'directory') ||
    hasDirtyFileTabsUnderPath(rightSidebarRef.current, absolutePath, 'file')
  ), [])
  const [modelProviders, setModelProviders] = useState<ModelProviderView[]>([])
  const [gatewayRecoveryTick, setGatewayRecoveryTick] = useState(0)
  const gatewayInitRequest = useRef<{ promise: Promise<void>; verified: boolean } | null>(null)
  const sessionListRequest = useRef<Promise<void> | null>(null)
  const sessionListRefreshAgain = useRef(false)
  const [isUpdatingPermission, setIsUpdatingPermission] = useState(false)
  const [draftAgentId, setDraftAgentId] = useState<string>('')
  const [draftPermissionMode, setDraftPermissionMode] = useState<AccessMode | null>(null)
  useEffect(() => { setDraftPermissionMode(null) }, [draftAgentId, sessionId])
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null)
  const [draftSessionMode, setDraftSessionMode] = useState<SessionMode>('normal')
  const [isUpdatingSessionMode, setIsUpdatingSessionMode] = useState(false)
  const [draftWorkDirectory, setDraftWorkDirectory] = useState<string | null>(null)
  const [isUpdatingWorktree, setIsUpdatingWorktree] = useState(false)
  useEffect(() => { setDraftWorkDirectory(null) }, [draftProjectId, draftAgentId, sessionId])
  const [isPickingRunDirectory, setIsPickingRunDirectory] = useState(false)
  const [projectManagerOpen, setProjectManagerOpen] = useState(false)
  const [projectToEdit, setProjectToEdit] = useState<Project | null>(null)
  const [projectAction, setProjectAction] = useState<'edit' | 'delete'>('edit')
  const [createProjectDialogOpen, setCreateProjectDialogOpen] = useState(false)
  const [newProjectName, setNewProjectName] = useState('')
  const [newProjectDescription, setNewProjectDescription] = useState('')
  const [isCreatingProject, setIsCreatingProject] = useState(false)
  const [workspaceBusyReason, setWorkspaceBusyReason] = useState<string | null>(null)
  const [hasLoadedSessions, setHasLoadedSessions] = useState(false)
  const [sessionCapabilities, setSessionCapabilities] = useState<Record<string, SessionCapabilities>>({})
  const [sessionRunStatuses, setSessionRunStatuses] = useState<Record<string, RunStatus | null>>({})
  // 从空白草稿首次创建会话时沿用当前时间线实例，避免滚动容器卸载导致首条消息闪动。
  const [draftTimelineSlot, setDraftTimelineSlot] = useState(0)
  const [promotedDraftSessionId, setPromotedDraftSessionId] = useState<string | null>(null)

  useEffect(() => {
    if (isNarrow) setDraggingLeftWidth(null)
  }, [isNarrow])

  // Zustand Store Selectors
  const activeRightPage = getActiveBuiltinPage(rightSidebar)
  const homeDirectory = useStore(appStore, (state) => state.homeDirectory)
  const sessions = useStore(appStore, (state) => state.sessions)
  const lastModelId = useStore(appStore, (state) => state.lastModelId)
  const thinkingSelections = useStore(appStore, (state) => state.thinkingSelections)
  const defaultAgentId = useStore(appStore, (state) => state.defaultAgentId)
  const projects = useStore(appStore, (state) => state.projects)
  const railPreferences = useStore(appStore, (state) => state.railPreferences)
  const setRailPreferences = useStore(appStore, (state) => state.setRailPreferences)
  const leftSidebarWidth = useStore(appStore, (state) => state.leftSidebarWidth)
  const setLeftSidebarWidth = useStore(appStore, (state) => state.setLeftSidebarWidth)

  // 为主对话区保留最小空间；视口缩小或双侧栏展开时动态限制实际渲染宽度，不覆盖用户偏好。
  const {
    leftMin: minLeftSidebarWidth,
    leftMax: maxLeftSidebarWidth,
    visibleLeftWidth,
    rightMin: minFilePanelWidth,
    rightMax: maxFilePanelWidth,
    visibleRightWidth: visibleFilePanelWidth,
  } = resolveSidebarLayoutWidths({
    windowWidth,
    isWide,
    rightOpen: !isAutomationView && rightSidebar.open,
    leftWidth: draggingLeftWidth ?? leftSidebarWidth,
    rightWidth: filePanelWidth,
  })

  const agents = useStore(appStore, (state) => state.agents)
  const selectedSessionId = useStore(appStore, (state) => state.currentSessionId)
  const currentSession = sessions.find((session) => session.id === sessionId) ?? null
  const currentSessionExpired = Boolean(currentSession?.expiresAt && Date.parse(currentSession.expiresAt) <= Date.now())
  const currentSessionSource = currentSession
    ? getSessionSource(currentSession.sessionKey)
    : null
  const currentSessionCapabilities = currentSession
    ? sessionCapabilities[currentSession.id]
    : undefined
  const isAutomationSession = Boolean(
    currentSession && (currentSessionCapabilities?.isAutomation || currentSessionSource?.isAutomation),
  )
  const automationRuleId = currentSessionCapabilities?.automationId
  const automationFollowup = currentSessionCapabilities?.automationFollowup
  const channelQueue = Boolean(currentSessionCapabilities?.canQueueWebInput)
  const canSubmitInput = Boolean(currentSessionCapabilities?.canStartRun || channelQueue || automationFollowup === 'ready')
  const currentAgent = useStore(appStore, selectCurrentAgent)
  const activeRun = useStore(appStore, (state) => state.activeRun)
  const conversationSessionId = useStore(appStore, (state) => state.conversationSessionId)
  const pendingApproval = useStore(appStore, (state) => state.pendingApproval)
  const pendingQuestion = useStore(appStore, (state) => state.conversationSessionId === state.currentSessionId ? state.pendingQuestion : null)
  const questionDrafts = useRef(new Map<string, QuestionDraft>())

  // 只同步当前已加载会话，切换时清空的快照不能清除上一会话的运行标记。
  useEffect(() => {
    if (!conversationSessionId || conversationSessionId !== currentSession?.id) return
    setSessionRunStatuses((current) => ({
      ...current,
      [conversationSessionId]: activeRun?.status ?? null,
    }))
  }, [conversationSessionId, currentSession?.id, activeRun?.status])

  const visibleSessionRunStatuses = useMemo(() => (
    conversationSessionId && conversationSessionId === currentSession?.id
      ? { ...sessionRunStatuses, [conversationSessionId]: activeRun?.status ?? null }
      : sessionRunStatuses
  ), [sessionRunStatuses, conversationSessionId, currentSession?.id, activeRun?.status])

  // Store Actions
  const setGatewayHealthy = useStore(appStore, (state) => state.setGatewayHealthy)
  const setHomeDirectory = useStore(appStore, (state) => state.setHomeDirectory)
  const setAgents = useStore(appStore, (state) => state.setAgents)
  const setProjects = useStore(appStore, (state) => state.setProjects)
  const setSessions = useStore(appStore, (state) => state.setSessions)
  const upsertSessionInStore = useStore(appStore, (state) => state.upsertSessionInStore)
  const updateSessionInStore = useStore(appStore, (state) => state.updateSessionInStore)
  const removeSession = useStore(appStore, (state) => state.removeSession)
  const selectStoredSession = useStore(appStore, (state) => state.selectSession)
  // URL 是会话选择的来源；相同 ID 不重置正在展示的 Run 与提交占位。
  useLayoutEffect(() => {
    const id = sessionId ?? null
    if (appStore.getState().currentSessionId !== id) selectStoredSession(id)
  }, [sessionId, selectStoredSession])
  useEffect(() => {
    const activeId = sessionId ?? null
    // 路由提交可能晚于 Store 中的新会话；过渡期间保留原时间线和滚动位置。
    if (promotedDraftSessionId && activeId !== promotedDraftSessionId && selectedSessionId !== promotedDraftSessionId) {
      setPromotedDraftSessionId(null)
      if (activeId === null) setDraftTimelineSlot((value) => value + 1)
    }
  }, [sessionId, selectedSessionId, promotedDraftSessionId])
  const selectSession = (id: string | null) => {
    if (promotedDraftSessionId && id !== promotedDraftSessionId) {
      setPromotedDraftSessionId(null)
      if (id === null) setDraftTimelineSlot((value) => value + 1)
    }
    if (appStore.getState().currentSessionId !== id) selectStoredSession(id)
    navigate(id ? `/sessions/${encodeURIComponent(id)}` : '/')
  }
  /** 持久化会话目录路径；失败保留服务端当前选择，冲突时提示一键刷新。 */
  const setWorkDirectory = async (id: string, workDirectory: string | null) => {
    setIsUpdatingWorktree(true)
    const expectedRevision = appStore.getState().sessions.find((item) => item.id === id)?.revision
    try {
      const updated = await updateSession(id, { workDirectory }, expectedRevision)
      if (alive.current) updateSessionInStore(updated)
    } catch (cause) {
      if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '会话配置', onRefresh: () => refreshSessionData() })
      } else {
        toast.error(`切换工作目录失败：${(cause as Error).message}`)
      }
    }
    finally { if (alive.current) setIsUpdatingWorktree(false) }
  }

  // 计算当前有效 Agent、项目与目录（支持会话态与未建会话的草稿态）
  const effectiveAgentId = currentSession ? currentSession.agentId : (draftAgentId || defaultAgentId || agents[0]?.id || '')
  const effectiveAgent = agents.find((a) => a.id === effectiveAgentId) || currentAgent || null
  const expectedExecutionMode = (currentSession ? currentSession.executionMode : effectiveAgent?.executionMode) ?? 'host'
  const isSandboxMode = expectedExecutionMode === 'sandbox'
  const browserMounted = !isSandboxMode && !isAutomationView && browserAvailable && activeRightPage === 'browser'
  useEffect(() => {
    if (!browserMounted && browserExpanded) setBrowserExpanded(false)
  }, [browserExpanded, browserMounted])
  const effectiveProjectId = currentSession ? currentSession.projectId : draftProjectId
  const effectiveProject = projects.find((p) => p.id === effectiveProjectId)
  const effectiveWorkDirectory = currentSession ? currentSession.workDirectory ?? null : draftWorkDirectory
  // 无 chat:full_access 权限且目标智能体默认 full 时，草稿默认降级为 auto，避免新会话首次发送被 403 拦截。
  const effectiveDraftPermissionMode: AccessMode | null =
    !canFullAccess && draftPermissionMode == null && effectiveAgent?.accessMode === 'full'
      ? 'auto'
      : draftPermissionMode

  // 选择器只服务于打开时的会话和权限上下文，切换后销毁并取消旧目录请求。
  useEffect(() => { setIsPickingRunDirectory(false) }, [
    effectiveAgentId, currentSession?.id, effectiveProjectId, currentSession?.permissionMode, effectiveDraftPermissionMode, isGatewayHealthy, isAutomationView, isSandboxMode,
  ])
  // 切换会话、项目、智能体或显式工作目录后，文件管理器回归对应上下文的默认起点（智能体对话默认回到 ~）。
  useEffect(() => { setCustomFileManagerRoot(null) }, [
    currentSession?.id, effectiveProject?.id, effectiveWorkDirectory, effectiveAgent?.id,
  ])

  const gatewayCapabilities = useGatewayCapabilities()
  const allowOrca = gatewayCapabilities.orcaTokenPlan && canWriteChat && isGatewayHealthy &&
    !isAutomationView && !isAutomationSession && !currentSessionSource?.isExternal
  const [orcaModels, setOrcaModels] = useState<OrcaModelOption[]>([])
  const [orcaLoading, setOrcaLoading] = useState(false)
  const orcaRequest = useRef<AbortController | null>(null)
  // 进入工作台和打开菜单时仅向 Gateway 读取本地目录，方便看到团队管理员的更新。
  const readOrcaModels = useCallback(() => {
    if (!allowOrca || orcaRequest.current) return
    const controller = new AbortController()
    orcaRequest.current = controller
    setOrcaLoading(true)
    void gatewayClient.listOrcaModels(controller.signal).then((items) => {
      if (!controller.signal.aborted) setOrcaModels(items)
    }).catch(() => {
      // 临时读取失败不清空已有选择；解除授权由成功返回的空目录反映。
    }).finally(() => {
      if (orcaRequest.current === controller) { orcaRequest.current = null; setOrcaLoading(false) }
    })
  }, [allowOrca])
  useEffect(() => {
    if (!allowOrca) { setOrcaModels([]); setOrcaLoading(false); return }
    readOrcaModels()
    return () => {
      orcaRequest.current?.abort()
      orcaRequest.current = null
    }
  }, [allowOrca, readOrcaModels])
  const availableModels = useMemo(() => conversationModels(modelProviders, allowOrca ? orcaModels : []),
    [allowOrca, modelProviders, orcaModels])

  // 已有会话使用服务端偏好，草稿才沿用设备上次使用的模型。
  const effectiveModelId = currentSession ? currentSession.modelId ?? effectiveAgent?.modelId
    : draftModelId(availableModels, lastModelId, effectiveAgent?.modelId, modelProviders)
  const effectiveModel = availableModels.find((model) => model.compositeId === effectiveModelId)
  const rememberedThinkingLevel = currentSession ? currentSession.thinkingLevel ?? undefined
    : effectiveModelId ? thinkingSelections[effectiveModelId] : undefined
  const effectiveThinkingLevel = effectiveModel
    ? rememberedThinkingLevel !== undefined && getModelThinkingLevels(effectiveModel).includes(rememberedThinkingLevel)
      ? rememberedThinkingLevel : getDefaultThinkingLevel(effectiveModel)
    : undefined

  /** 按需同步会话元数据；合并并发读取，写入及终态变化要求在途请求结束后重新读取。 */
  const refreshSessions = useCallback((invalidate = false): Promise<void> => {
    if (sessionListRequest.current) {
      sessionListRefreshAgain.current ||= invalidate
      return sessionListRequest.current
    }
    sessionListRequest.current = (async () => {
      do {
        sessionListRefreshAgain.current = false
        const items = await listSessions()
        if (!alive.current) return
        if (sessionListRefreshAgain.current) continue
        setSessions(items)
        setSessionRunStatuses(Object.fromEntries(
          items.map((session) => [session.id, session.activeRunStatus ?? null]),
        ))
        setSessionCapabilities(Object.fromEntries(
          items.map((session) => [session.id, session.capabilities]),
        ))
        setHasLoadedSessions(true)
      } while (sessionListRefreshAgain.current)
    })().catch((error: unknown) => {
      if (alive.current && isGatewayAuthenticationError(error)) onAuthenticationRequired?.()
      throw error
    }).finally(() => { sessionListRequest.current = null })
    return sessionListRequest.current
  }, [setSessions, onAuthenticationRequired])

  /**
   * 同步工作台基础配置与会话列表；合并同类在途请求，避免 StrictMode 重复挂载或连点触发冗余请求。
   * 首次进入已由 App 完成鉴权和状态校验时跳过前置 status 探测，重试连接时显式重新校验。
   */
  const initGatewayData = useCallback((options: { verifyGateway?: boolean } = {}): Promise<void> => {
    const verifyGateway = options.verifyGateway ?? true
    if (gatewayInitRequest.current && (!verifyGateway || gatewayInitRequest.current.verified)) {
      return gatewayInitRequest.current.promise
    }
    const request = { promise: Promise.resolve(), verified: verifyGateway }
    gatewayInitRequest.current = request
    request.promise = (async () => {
      try {
        if (verifyGateway) {
          const status = await getGatewayStatus()
          if (!alive.current || gatewayInitRequest.current !== request) return
          setHomeDirectory(status.homeDirectory ?? getGatewayHomeDirectory())
        } else {
          const cachedHome = getGatewayHomeDirectory()
          if (cachedHome) setHomeDirectory(cachedHome)
        }
        setGatewayHealthy(true)
        const [agentList, loadedProjects, loadedProviders] = await Promise.all([
          listAgents(),
          listProjects(),
          listModelProviders().catch(() => []),
          refreshSessions(verifyGateway),
        ])
        if (!alive.current || gatewayInitRequest.current !== request) return
        setAgents(agentList.agents, agentList.defaultAgentId)
        setProjects(loadedProjects)
        setModelProviders(loadedProviders)
      } catch (err) {
        if (!alive.current || gatewayInitRequest.current !== request) return
        if (isGatewayAuthenticationError(err)) {
          const recovery = onAuthenticationRequired?.()
          if (recovery && typeof (recovery as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(recovery).then((outcome) => {
              if (!alive.current) return
              const status = outcome && typeof outcome === 'object' ? (outcome as { status?: unknown }).status : undefined
              if (status === 'recovered' || status === 'ignored') {
                setGatewayHealthy(true)
                setGatewayRecoveryTick((value) => value + 1)
              }
            })
          }
          return
        }
        setGatewayHealthy(false)
        console.warn('Gateway health check / data sync error:', err)
      } finally {
        if (gatewayInitRequest.current === request) gatewayInitRequest.current = null
      }
    })()
    return request.promise
  }, [setGatewayHealthy, setHomeDirectory, setProjects, setAgents, refreshSessions, onAuthenticationRequired])

  const prepareGatewayAndInitialize = useCallback(async () => {
    try {
      await prepareGatewayConnection()
    } catch {
      setGatewayHealthy(false)
      return
    }
    await initGatewayData({ verifyGateway: true })
  }, [initGatewayData, setGatewayHealthy])

  useEffect(() => {
    void initGatewayData({ verifyGateway: false })
  }, [initGatewayData])

  useEffect(() => {
    if (gatewayRecoveryTick > 0) void initGatewayData({ verifyGateway: true })
  }, [gatewayRecoveryTick, initGatewayData])

  useSessionOverview({
    enabled: isGatewayHealthy,
    onSnapshot: (items) => {
      if (!alive.current) return
      setSessions([...items])
      setSessionRunStatuses(Object.fromEntries(
        items.map((session) => [session.id, session.activeRunStatus ?? null]),
      ))
      setSessionCapabilities(Object.fromEntries(
        items.map((session) => [session.id, session.capabilities]),
      ))
      setHasLoadedSessions(true)
    },
    onChanged: (session) => {
      if (!alive.current) return
      upsertSessionInStore(session)
      setSessionRunStatuses((current) => (
        current[session.id] === (session.activeRunStatus ?? null)
          ? current
          : { ...current, [session.id]: session.activeRunStatus ?? null }
      ))
      setSessionCapabilities((current) => (
        current[session.id]?.canStartRun === session.capabilities.canStartRun &&
        current[session.id]?.canQueueWebInput === session.capabilities.canQueueWebInput &&
        current[session.id]?.isAutomation === session.capabilities.isAutomation &&
        current[session.id]?.automationId === session.capabilities.automationId &&
        current[session.id]?.automationFollowup === session.capabilities.automationFollowup
          ? current
          : { ...current, [session.id]: session.capabilities }
      ))
    },
    onRemoved: (removedId) => {
      if (!alive.current) return
      removeSession(removedId)
      setSessionRunStatuses((current) => {
        if (!(removedId in current)) return current
        const next = { ...current }
        delete next[removedId]
        return next
      })
      setSessionCapabilities((current) => {
        if (!(removedId in current)) return current
        const next = { ...current }
        delete next[removedId]
        return next
      })
    },
    onAuthError: onAuthenticationRequired,
  })

  const conversation = useConversation(currentSession?.id ?? null, isGatewayHealthy, (sessionId, capabilities) => {
    setSessionCapabilities((current) =>
      current[sessionId]?.canStartRun === capabilities.canStartRun &&
      current[sessionId]?.canQueueWebInput === capabilities.canQueueWebInput &&
      current[sessionId]?.isAutomation === capabilities.isAutomation &&
      current[sessionId]?.automationId === capabilities.automationId &&
      current[sessionId]?.automationFollowup === capabilities.automationFollowup
        ? current
        : { ...current, [sessionId]: capabilities },
    )
  }, onAuthenticationRequired, anchorRunId)
  const handleJumpToLatest = useCallback(async () => {
    if (anchorRunId) setSearchParams({}, { replace: true })
    await conversation.jumpToLatest()
  }, [anchorRunId, conversation, setSearchParams])
  const refreshConversation = conversation.refresh
  const inputQueue = useMemo(() => ({
    snapshot: conversation.inputQueue,
    error: conversation.inputQueueError,
    accept: conversation.acceptInputQueue,
  }), [conversation.inputQueue, conversation.inputQueueError, conversation.acceptInputQueue])
  const promptDraftKey = sessionId ? `session:${sessionId}` : getNewSessionDraftKey(draftProjectId, isSandboxMode ? effectiveAgentId : undefined)
  const replies = useChannelReplies(promptDraftKey, channelQueue && currentSession?.status === 'active' && !currentSessionExpired &&
    canReply && canWriteChat && isGatewayHealthy ? currentSession.id : undefined,
    currentSessionSource?.channel === 'shared', inputQueue.snapshot?.latestRunId)
  const hasQueuedInputs = Boolean(inputQueue.snapshot?.inputs.length)
  const hasPendingDispatch = inputQueue.snapshot?.inputs.some((item) => item.state !== 'failed')
  const refreshConversationIncremental = useCallback(
    () => refreshConversation({ incremental: true }),
    [refreshConversation],
  )
  const refreshConversationManually = useCallback(
    () => refreshConversation({ refreshStatistics: true }),
    [refreshConversation],
  )
  const refreshSessionData = useCallback(async () => {
    await Promise.all([refreshConversation(), refreshSessions(true)])
  }, [refreshConversation, refreshSessions])
  const refreshCurrentData = useCallback(() => {
    setWorkspaceBusyReason(null)
    void refreshSessionData().catch(() => undefined)
  }, [refreshSessionData])
  // 实施不入队：需要已加载、可直接发送且没有在途输入的本地会话。
  const queueInputs = channelQueue || hasQueuedInputs || Boolean(inputQueue.snapshot?.activeRunId) ||
    Boolean(activeRun && !isRunTerminalStatus(activeRun.status))
  const canImplementPlan = Boolean(!isSandboxMode && isPlanImplementationAvailable() && currentSession && currentSession.id === selectedSessionId && currentSessionCapabilities?.canStartRun &&
    canWriteChat && isGatewayHealthy && !currentSessionExpired &&
    (canFullAccess || (currentSession.permissionMode ?? effectiveAgent?.accessMode) !== 'full') &&
    inputQueue.snapshot?.sessionId === currentSession.id && !inputQueue.error && !queueInputs && !conversation.isLoading && !conversation.error &&
    !isUpdatingPermission && !isUpdatingWorktree && !isUpdatingSessionMode)
  const sandboxState = resolveSandboxSelectionState(gatewayCapabilities)
  const sandboxModeMismatched = Boolean(
    currentSession &&
    effectiveAgent &&
    (currentSession.executionMode ?? 'host') !== (effectiveAgent.executionMode ?? 'host'),
  )
  const sandboxUnavailableForRun = isSandboxMode && !sandboxState.selectable
  const attachmentMode = !canWriteChat || isAutomationSession || (currentSessionSource?.isExternal && !channelQueue) ? 'off'
    : isSandboxMode ? (gatewayCapabilities.sandboxChatAttachments ? 'sandbox' : 'off')
      : !currentSessionSource?.isExternal && gatewayCapabilities.chatAttachments ? 'all' : gatewayCapabilities.chatImages ? 'images' : 'off'

  const submission = useConversationSubmission({
    draftKey: promptDraftKey,
    session: currentSession,
    agentId: effectiveAgentId || null,
    expectedExecutionMode,
    projectId: isSandboxMode ? null : draftProjectId,
    workDirectory: isSandboxMode ? null : effectiveWorkDirectory,
    sessionMode: isSandboxMode ? 'normal' : (currentSession?.mode ?? draftSessionMode),
    permissionMode: (currentSession ? currentSession.permissionMode : effectiveDraftPermissionMode) ?? null,
    modelId: effectiveModelId,
    thinkingLevel: effectiveThinkingLevel,
    canStartRun: canSubmitInput && !sandboxUnavailableForRun && !sandboxModeMismatched,
    automationFollowup: isAutomationSession,
    canImplementPlan,
    queueInputs: !isAutomationSession && queueInputs,
    targetInboxId: replies.selected?.inboxId,
    onTargetInvalid: replies.invalidate,
    refresh: refreshSessionData,
    refreshAfterSend: refreshConversationIncremental,
    onQueued: inputQueue.accept,
    onCreated: (id) => {
      setPromotedDraftSessionId(id)
      setSessionCapabilities((current) => ({
        ...current, [id]: { canStartRun: true },
      }))
      navigate(`/sessions/${encodeURIComponent(id)}`)
    },
    onBusy: setWorkspaceBusyReason,
  })

  /** 重命名会话，若 title 为空则重置；携带 revision 防并发覆盖。 */
  const handleRenameSession = async (sessionId: string, title: string | null) => {
    const expectedRevision = appStore.getState().sessions.find((item) => item.id === sessionId)?.revision
    try {
      const updated = await updateSession(sessionId, { title }, expectedRevision)
      updateSessionInStore(updated)
      toast.success(title ? '会话已重命名' : '已重置会话标题')
    } catch (err) {
      if (isVersionConflictError(err)) {
        notifyVersionConflict({ resourceLabel: '会话标题', onRefresh: () => refreshSessions(true) })
      } else {
        toast.error(`重命名失败: ${(err as Error).message}`)
      }
    }
  }

  /** 进入新会话输入区，支持指定项目或目标智能体恢复尚未发送的草稿。 */
  const handleStartNewSession = (projectId?: string | null, agentId?: string) => {
    setDraftSessionMode('normal')
    setDraftPermissionMode(null)
    setDraftProjectId(projectId ?? null)
    setDraftWorkDirectory(null)
    if (agentId) {
      setDraftAgentId(agentId)
    } else if (projectId) {
      const prj = projects.find((p) => p.id === projectId)
      if (prj?.agentId) {
        setDraftAgentId(prj.agentId)
      }
    }
    selectSession(null)
  }

  /** 空白草稿只更新选择；已有会话在服务端成功切换后更新状态，不自动开始实施。 */
  const handleSelectSessionMode = async (mode: SessionMode): Promise<boolean> => {
    if (isUpdatingSessionMode || isRunActive || submission.pending || conversation.isLoading) return false
    if (!currentSession) { setDraftSessionMode(mode); return true }
    setIsUpdatingSessionMode(true)
    try {
      const updated = await updateSession(currentSession.id, { mode }, currentSession.revision)
      if (!alive.current) return false
      updateSessionInStore(updated)
      void refreshSessionData().catch(() => undefined)
      return true
    } catch (cause) {
      if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '会话工作模式', onRefresh: () => refreshSessionData() })
      } else {
        toast.error(`切换工作模式失败：${(cause as Error).message}`)
      }
      void refreshSessionData().catch(() => undefined)
      return false
    } finally { if (alive.current) setIsUpdatingSessionMode(false) }
  }

  /** 保存会话模型后增量刷新窗口与会话统计，清除旧等级以继承新模型默认值。 */
  const handleSelectModel = async (modelId: string) => {
    if (!effectiveAgentId || isUpdatingPermission) return
    if (!currentSession) { appStore.getState().setLastModelSelection(modelId); return }
    setIsUpdatingPermission(true)
    try {
      const updated = await updateSession(currentSession.id, { modelId, thinkingLevel: null }, currentSession.revision)
      if (alive.current) {
        updateSessionInStore(updated)
        void refreshConversationIncremental().catch(() => undefined)
      }
      appStore.getState().setLastModelSelection(modelId)
    } catch (cause) {
      if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '会话模型', onRefresh: () => refreshSessionData() })
      } else {
        toast.error(`切换模型失败：${(cause as Error).message}`)
      }
    }
    finally { if (alive.current) setIsUpdatingPermission(false) }
  }

  /** 只在服务端保存成功后显示新的会话思考等级。 */
  const handleSelectThinkingLevel = async (thinkingLevel: import('@keiko/protocol/domain').ThinkingLevel) => {
    if (!effectiveModelId || isUpdatingPermission) return
    if (!currentSession) { appStore.getState().setLastModelSelection(effectiveModelId, thinkingLevel); return }
    setIsUpdatingPermission(true)
    try {
      const updated = await updateSession(currentSession.id, { thinkingLevel }, currentSession.revision)
      if (alive.current) updateSessionInStore(updated)
    } catch (cause) {
      if (isVersionConflictError(cause)) {
        notifyVersionConflict({ resourceLabel: '会话思考等级', onRefresh: () => refreshSessionData() })
      } else {
        toast.error(`切换思考等级失败：${(cause as Error).message}`)
      }
    }
    finally { if (alive.current) setIsUpdatingPermission(false) }
  }

  /** 保存当前会话的权限偏好；草稿随创建提交，null 恢复继承 Agent。 */
  const handleSelectPermissionMode = async (permissionMode: AccessMode | null) => {
    if (!effectiveAgent || isUpdatingPermission || submission.pending) return
    if (!canWriteChat) {
      toast.error('当前账号缺少会话操作权限（chat:write）')
      return
    }
    const nextEffectiveMode = permissionMode ?? effectiveAgent.accessMode ?? 'auto'
    if (nextEffectiveMode === 'full' && !canFullAccess) {
      toast.error('当前账号缺少切换免审批 Full 模式的权限（chat:full_access）')
      return
    }
    if (!currentSession) { setDraftPermissionMode(permissionMode); return }
    if ((currentSession.permissionMode ?? null) === permissionMode) return
    setIsUpdatingPermission(true)
    try {
      const updated = await updateSession(currentSession.id, { permissionMode }, currentSession.revision)
      if (!alive.current) return
      appStore.getState().updateSessionInStore(updated)
      toast.success(`${permissionMode === null ? '当前会话已恢复跟随智能体权限' : `当前会话已切换为${permissionMode === 'full' ? '完全访问' : '自动访问'}`}，尚未开始执行的工具操作立即生效`)
    } catch (err) {
      if (isVersionConflictError(err)) {
        notifyVersionConflict({ resourceLabel: '会话权限', onRefresh: () => refreshSessionData() })
      } else {
        toast.error(`切换会话权限失败: ${(err as Error).message}`)
      }
    } finally {
      if (alive.current) setIsUpdatingPermission(false)
    }
  }

  /** 中止当前正在运行的任务。 */
  const handleCancelRun = async () => {
    const runId = activeRun?.id ?? submission.pending?.runId
    if (!runId) return
    try {
      await cancelRun(runId)
      toast.info('已请求中止任务')
      refreshCurrentData()
    } catch (err) {
      toast.error(`中止任务失败: ${(err as Error).message}`)
    }
  }

  /** 恢复已中断的任务。 */
  const handleResumeRun = async () => {
    if (!activeRun) return
    try {
      await resumeRun(activeRun.id)
      toast.success('已请求恢复任务执行')
      refreshCurrentData()
    } catch (err) {
      toast.error(`恢复执行失败: ${(err as Error).message}`)
    }
  }

  /** 删除没有活动 Run 的会话；携带 revision 防止误删已被并发修改的会话。 */
  const handleDeleteSession = async (sessionId: string) => {
    const expectedRevision = appStore.getState().sessions.find((item) => item.id === sessionId)?.revision
    try {
      await deleteSession(sessionId, expectedRevision)
      if (!alive.current) return
      removeSession(sessionId)
      if (sessionId === currentSession?.id) {
        selectSession(appStore.getState().currentSessionId)
      }
    } catch (err) {
      if (isVersionConflictError(err)) {
        notifyVersionConflict({ resourceLabel: '会话', onRefresh: () => refreshSessions(true) })
        return
      }
      throw err
    }
  }

  /** 通过网页选择 Gateway 主机上的目录，无图形桌面的远程服务同样可用。 */
  const handlePickRunDirectory = async () => {
    if (isPickingRunDirectory || !isGatewayHealthy || !effectiveAgent) return
    setIsPickingRunDirectory(true)
  }

  /** 共用新建、编辑和删除确认入口；固定项目初值并关闭窄屏抽屉。 */
  const handleOpenProjectManager = (projectId?: string, action: 'edit' | 'delete' = 'edit') => {
    const project = projectId ? projects.find((item) => item.id === projectId) : null
    if (projectId && !project) return
    setProjectToEdit(project ?? null)
    setProjectAction(action)
    setSessionDrawerOpen(false)
    setProjectManagerOpen(true)
  }

  /** 删除成功后清理项目、归属会话、目录选择与本地草稿，防止后续提交引用已删除项目。 */
  const handleProjectDeleted = (projectId: string) => {
    const state = appStore.getState()
    const removedCurrent = state.sessions.some((session) => session.id === state.currentSessionId && session.projectId === projectId)
    setProjects(state.projects.filter((item) => item.id !== projectId))
    setDraftProjectId((current) => current === projectId ? null : current)
    setProjectToEdit((current) => current?.id === projectId ? null : current)
    for (const session of state.sessions) {
      if (session.projectId === projectId) removeSession(session.id)
    }
    if (removedCurrent) selectSession(appStore.getState().currentSessionId)
    void refreshSessions(true).catch(() => undefined)
  }

  const handleOpenCreateProject = () => {
    const dir = effectiveWorkDirectory
    if (!dir) return
    const segments = dir.split(/[\\/]/).filter(Boolean)
    setNewProjectName(segments.at(-1) || '新项目')
    setNewProjectDescription('')
    setCreateProjectDialogOpen(true)
  }

  /** 保存当前文件夹为项目目录选择；不改变当前会话的项目归属。 */
  const handleCreateProject = async (event: React.FormEvent) => {
    event.preventDefault()
    const dir = effectiveWorkDirectory
    if (
      !dir ||
      !newProjectName.trim() ||
      isCreatingProject
    ) return

    setIsCreatingProject(true)
    try {
      const project = await createProject({
        name: newProjectName.trim(),
        ...(newProjectDescription.trim()
          ? { description: newProjectDescription.trim() }
          : {}),
        directory: dir,
        agentId: effectiveAgentId,
      })
      setProjects([project, ...projects.filter((item) => item.id !== project.id)])
      if (!currentSession) {
        setDraftProjectId(project.id)
        setDraftWorkDirectory(null)
      }
      setCreateProjectDialogOpen(false)
      toast.success(`项目「${project.name}」已保存，可在项目列表中新建会话`)
    } catch (error) {
      toast.error(`保存项目失败: ${(error as Error).message}`)
    } finally {
      setIsCreatingProject(false)
    }
  }

  // 计算输入框禁用原因（会话后台同步期间仅拦截提交，不插入提示行，避免切换会话时输入区抖动）。
  let promptDisabledReason: string | undefined
  if (sessionId && !currentSession && hasLoadedSessions) {
    promptDisabledReason = '会话不存在或已删除，请从侧栏选择会话或新建会话'
  } else if (conversation.error) {
    promptDisabledReason = '会话同步失败，请刷新后重试'
  } else if (isUpdatingPermission) {
    promptDisabledReason = '正在保存会话权限，请稍候'
  } else if (!isGatewayHealthy) {
    promptDisabledReason = '服务未连接，请先确保本地 Keiko Gateway 已启动'
  } else if (currentSession && currentSessionExpired) {
    promptDisabledReason = '会话已过期，正在清理，请打开当前会话或新建会话'
  } else if (sandboxModeMismatched) {
    promptDisabledReason = '智能体已更改执行模式。历史记录和文件仍可查看，请新建对话继续。'
  } else if (sandboxUnavailableForRun) {
    promptDisabledReason = sandboxState.reason
  } else if (currentSession && currentSessionCapabilities !== undefined && !canSubmitInput) {
    promptDisabledReason = currentSessionSource?.isExternal
      ? '外部渠道会话只能由原消息渠道追加新任务'
      : '当前会话暂不可发起任务'
  } else if (workspaceBusyReason) {
    promptDisabledReason = workspaceBusyReason
  }

  const isRunActive =
    Boolean(submission.pending?.runId) ||
    activeRun?.status === 'running' ||
    activeRun?.status === 'pending' ||
    activeRun?.status === 'waiting_approval' ||
    activeRun?.status === 'waiting_input' ||
    activeRun?.status === 'cancelling' ||
    activeRun?.status === 'interrupted'


  // 工作区目录集合专供 PromptComposer 多仓分支与 Git 变更面板使用，不随文件管理器起点或切换目录变化。
  const workspaceRoots = useMemo(
    () => resolveWorkspaceRoots({ session: currentSession, effectiveProject, effectiveWorkDirectory, effectiveAgent }),
    [currentSession, effectiveProject, effectiveWorkDirectory, effectiveAgent],
  )
  // 文件管理器根目录集合：项目会话挂载项目文件夹，智能体非项目对话默认直接从 ~ 开始并支持手动切根。
  const fileManagerRoots = useMemo(
    () => resolveFileManagerRoots({
      session: currentSession,
      effectiveProject,
      effectiveWorkDirectory,
      homeDirectory,
      customRoot: customFileManagerRoot,
    }),
    [currentSession, effectiveProject, effectiveWorkDirectory, homeDirectory, customFileManagerRoot],
  )
  fileManagerRootsRef.current = useMemo(
    () => [...fileManagerRoots, ...workspaceRoots],
    [fileManagerRoots, workspaceRoots],
  )
  const defaultFileManagerRootTooltip = effectiveProject
    ? '恢复项目文件夹'
    : effectiveWorkDirectory
      ? '恢复当前工作目录'
      : '回到用户主目录 (~)'
  const gitDirectory = isSandboxMode ? null : effectiveWorkDirectory ?? effectiveProject?.directory ?? effectiveAgent?.workspace ?? null
  // 有会话路由时等待目标会话加载；Store 已选中会话但路由仍在草稿页时，不再查询草稿目录。
  const gitStatusTargetReady = (sessionId ? currentSession !== null : selectedSessionId === null) &&
    (!effectiveProjectId || effectiveProject !== undefined) && effectiveAgent?.id === effectiveAgentId
  const gitAccess = useMemo(
    () => (currentSession ? { sessionId: currentSession.id } : { permissionMode: effectiveDraftPermissionMode }),
    [currentSession, effectiveDraftPermissionMode],
  )
  const { principal } = useAuth()
  const terminalOwner = principal?.isAdmin && isTerminalAvailable() ? principal.kind + ':' + principal.userId : undefined
  const terminalTarget = useMemo(() => terminalOwner && gitDirectory &&
    effectiveAgent?.id === effectiveAgentId && (!sessionId || currentSession) && (!effectiveProjectId || effectiveProject)
    ? { agentId: effectiveAgentId, path: gitDirectory, ...gitAccess } : null,
  [terminalOwner, gitDirectory, effectiveAgent, effectiveAgentId, sessionId,
    currentSession, effectiveProjectId, effectiveProject, gitAccess])
  const terminal = useTerminalWorkspace(
    terminalOwner,
    isAutomationView || isSandboxMode ? null : terminalTarget,
    isGatewayHealthy && !currentSessionExpired && !isAutomationView && !isSandboxMode,
    onAuthenticationRequired,
  )
  const fileManagerAvailable = !isSandboxMode && canReadFileManager && fileManagerRoots.length > 0
  const fileManagerUnavailableReason = !canReadFileManager
    ? ('no-permission' as const)
    : fileManagerRoots.length === 0
      ? ('no-root' as const)
      : undefined
  const gitAvailable = !isSandboxMode && Boolean(gitDirectory && effectiveAgent)
  const handleOpenFileManagerFile = useCallback((target: { root: string; path: string; initialMode?: 'edit' | 'preview' }) => {
    setRightSidebar((current) =>
      openOrFocusTab(current, {
        id: getFileTabId(target.path),
        kind: 'file',
        path: target.path,
        root: target.root,
        initialMode: target.initialMode,
      }),
    )
  }, [])

  const promptInputRef = useRef<PromptEditorHandle>(null)
  const focusAfterDrawerClose = useRef<PromptEditorHandle>(null)
  const handleDrawerCloseAutoFocus = useCallback((event: Event) => {
    const editor = focusAfterDrawerClose.current
    focusAfterDrawerClose.current = null
    if (!editor || editor !== promptInputRef.current || editor.disabled) return
    event.preventDefault()
    editor.focus()
  }, [])
  const canAddReference = Boolean(currentSession && currentSession.id === selectedSessionId && currentSessionCapabilities?.canStartRun && canWriteChat) &&
    isGatewayHealthy && !currentSessionExpired && !conversation.isLoading && !conversation.error &&
    !isUpdatingPermission && !isUpdatingWorktree && !isUpdatingSessionMode && !submission.pending
  const handleAddReference = useCallback((content: string, comment?: string, planTitle?: string) => {
    const editor = promptInputRef.current
    if (!sessionId || appStore.getState().currentSessionId !== sessionId || !editor || editor.disabled) return false
    try {
      const added = promptDraftStore.getState().addReference(promptDraftKey, content, comment, planTitle, editor.insertionPoint)
      if (!added) toast.info('该内容已在引用中')
      else if (comment) toast.success('批注已加入草稿')
      // 连续批注不打断阅读；窄屏引用等抽屉解除焦点限制后再回到原编辑器。
      if (!comment) {
        if (planTitle && !isWide) {
          focusAfterDrawerClose.current = editor
          handleCloseRightSidebar()
        } else editor.focus()
      }
      return true
    } catch (cause) { toast.error((cause as Error).message); return false }
  }, [sessionId, promptDraftKey, isWide, handleCloseRightSidebar])

  const sidebarSnapshot: SidebarProjectSnapshot = useMemo(() => readonlySnapshot({ projects, sessions, agents,
    currentSessionId: isAutomationView ? null : (currentSession?.id ?? null),
    draftProjectId: isAutomationView ? null : draftProjectId,
    searchQuery,
    capabilities: sessionCapabilities, runStatuses: visibleSessionRunStatuses,
    preferences: { projects: railPreferences.projects, conversations: railPreferences.sessions },
  }), [projects, sessions, agents, isAutomationView, currentSession?.id, draftProjectId, searchQuery, sessionCapabilities, visibleSessionRunStatuses, railPreferences])
  const sidebarActions: SidebarProjectHostActions = {
    selectSession: (id) => { selectSession(id); setSessionDrawerOpen(false) },
    startNewSession: (id, agentId) => { handleStartNewSession(id, agentId); setSessionDrawerOpen(false) },
    openCreateProject: () => handleOpenProjectManager(),
    openEditProject: handleOpenProjectManager,
    openDeleteProject: (id) => handleOpenProjectManager(id, 'delete'),
    renameSession: handleRenameSession, deleteSession: handleDeleteSession,
    updateProjectPreferences: (v) => setRailPreferences('projects', { pinnedIds: [...v.pinnedIds], orderedIds: [...v.orderedIds] }),
    updateConversationPreferences: (v) => setRailPreferences('sessions', { pinnedIds: [...v.pinnedIds], orderedIds: [...v.orderedIds] }),
  }
  const rows = useSidebarRows(sidebarSnapshot, sidebarActions)
  const settingsReturnTo = isAutomationView
    ? location.pathname
    : sessionId
      ? `/sessions/${encodeURIComponent(sessionId)}`
      : '/'
  const left = <InternalRegion slot="sidebar.left" fallback={LeftSidebar} props={{
    narrow: isNarrow, open: sessionDrawerOpen, onOpenChange: setSessionDrawerOpen,
    width: visibleLeftWidth,
    resizeHandle: (
      <SidebarResizeHandle
        side="left"
        label="调整左侧边栏宽度"
        value={visibleLeftWidth}
        min={minLeftSidebarWidth}
        max={maxLeftSidebarWidth}
        onChange={setDraggingLeftWidth}
        onCommit={(width) => {
          setDraggingLeftWidth(null)
          setLeftSidebarWidth(width)
        }}
        onCancel={() => setDraggingLeftWidth(null)}
      />
    ),
    searchQuery, setSearchQuery,
    automationsNav: isGatewayHealthy && isAutomationsAvailable() && principal?.kind === 'user' && canManageAutomations ? (
      <button
        type="button"
        aria-current={isAutomationView ? 'page' : undefined}
        onClick={() => {
          navigate('/automations')
          setSessionDrawerOpen(false)
        }}
        className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-[13px] font-medium transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.985] motion-reduce:active:scale-100 cursor-pointer ${
          isAutomationView
            ? 'bg-card text-foreground shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70 dark:bg-accent dark:ring-border'
            : 'text-foreground/85 hover:bg-accent/70 hover:text-foreground'
        }`}
      >
        <span className="flex items-center gap-2">
          <CalendarClock className={`h-4 w-4 ${isAutomationView ? 'text-foreground' : 'text-muted-foreground'}`} aria-hidden="true" />
          <span>自动化</span>
        </span>
        {automationAttentionCount > 0 && (
          <Badge variant="warning" className="h-5 min-w-5 justify-center px-1.5 text-[11px] tabular-nums">
            {automationAttentionCount > 99 ? '99+' : automationAttentionCount}
          </Badge>
        )}
      </button>
    ) : undefined,
    updateAction: <SystemUpdateButton returnTo={settingsReturnTo} onOpen={() => setSessionDrawerOpen(false)} />,
    onOpenSettings: () => { navigate('/settings', { state: { returnTo: settingsReturnTo } }); setSessionDrawerOpen(false) },
    onDisconnect,
    children: <><InternalRegion slot="sidebar.left.pinned" fallback={PinnedSessionList} props={{
      snapshot: sidebarSnapshot, renderPinnedSessionItem: rows.renderPinnedSessionItem,
    }} /><ProjectSlot snapshot={sidebarSnapshot} actions={sidebarActions} fallback={(props) =>
      <InternalRegion slot="sidebar.left.project" fallback={ProjectTree} props={{ ...props, ...rows }} />}
    /><InternalRegion slot="sidebar.left.conversation" fallback={ConversationList} props={{ snapshot: sidebarSnapshot,
      activeAgentId: isAutomationView ? undefined : (draftAgentId || undefined),
      onStartNewSession: sidebarActions.startNewSession, renderSessionItem: rows.renderSessionItem }} /></>,
  }} />

  const activeSessionId = currentSession?.id ?? null
  const timelineKey = activeSessionId && activeSessionId !== promotedDraftSessionId
    ? activeSessionId
    : `draft:${draftTimelineSlot}`
  const promotingDraft = !sessionId && Boolean(selectedSessionId)
  const isSessionSyncing =
    promotingDraft || conversation.isLoading ||
    Boolean(currentSession && currentSessionCapabilities === undefined) ||
    Boolean(sessionId && !currentSession && !hasLoadedSessions)
  // 受理回执先于正式快照时可显示「准备中」，但只展示当前标题对应的会话状态。
  const headerRunStatus: RunStatus | undefined = activeRun && activeRun.sessionId === activeSessionId ? activeRun.status
    : submission.pending?.runId && submission.pending.sessionId === activeSessionId ? 'pending' : undefined
  const header = <ConversationHeader isNarrow={isNarrow} onOpenSidebar={() => setSessionDrawerOpen(true)}
    currentSession={currentSession} runStatus={headerRunStatus} effectiveProject={effectiveProject} onRename={handleRenameSession}
    handleResumeRun={handleResumeRun} isGatewayHealthy={isGatewayHealthy} prepareGatewayAndInitialize={prepareGatewayAndInitialize}
    contextWindow={effectiveModel?.contextWindow}
    terminalOpen={terminal.open} onToggleTerminal={terminal.toggle}
    fileManagerAvailable={fileManagerAvailable} gitAvailable={gitAvailable} browserAvailable={browserAvailable}
    rightSidebarOpen={rightSidebar.open} rightSidebarDocked={isWide && rightSidebar.open} activeBuiltinPage={activeRightPage}
    onToggleBuiltinTab={handleToggleBuiltinTab} onToggleDetails={handleToggleRightSidebar}
    isAutomation={isAutomationSession} isSandbox={isSandboxMode} sandboxUnavailable={sandboxUnavailableForRun || sandboxModeMismatched} />
  const replyToStateRef = useRef({ pending: submission.pending, select: replies.select })
  replyToStateRef.current = { pending: submission.pending, select: replies.select }
  const handleReplyTo = useCallback((target: import('@keiko/protocol/domain').WebReplyTarget) => {
    if (replyToStateRef.current.pending || promptInputRef.current?.disabled) return
    replyToStateRef.current.select(target)
    promptInputRef.current?.focus()
  }, [])
  const timeline = (
  <MessageTimeline
    key={`timeline:${timelineKey}`}
    sessionId={currentSession?.id ?? null}
    draftKey={promptDraftKey}
    promotingSessionId={promotingDraft && promotedDraftSessionId === selectedSessionId ? promotedDraftSessionId : null}
    pendingInput={submission.pending}
    isLoading={conversation.isLoading}
    isLoadingHistory={conversation.isLoadingHistory}
    isLoadingNewer={conversation.isLoadingNewer}
    loadingError={conversation.error}
    anchorRunId={anchorRunId}
    onLoadHistory={conversation.loadOlder}
    onLoadNewer={conversation.loadNewer}
    onJumpToLatest={handleJumpToLatest}
    onRetry={refreshCurrentData}
    onApprovalResolved={refreshCurrentData}
    onOpenFile={handleOpenFile}
    onOpenFileChange={handleOpenFileChange}
    onImplementPlan={canImplementPlan ? submission.implementPlan : undefined}
    currentAgent={effectiveAgent}
    hideApproval={currentSessionExpired}
    replies={inputQueue.snapshot?.replies}
    replyTargets={replies.targets}
    onReplyTo={handleReplyTo}
    onAddReference={canAddReference ? handleAddReference : undefined}
    canEditMessages={canWriteChat && isGatewayHealthy && !hasQueuedInputs && !isUpdatingPermission && !currentSessionExpired &&
      !sandboxUnavailableForRun && !sandboxModeMismatched && !!currentSessionCapabilities?.canStartRun}
    onRetrySend={canWriteChat && isGatewayHealthy && !currentSessionExpired && !isSessionSyncing && !replies.loading &&
      !sandboxUnavailableForRun && !sandboxModeMismatched &&
      !conversation.error && !submission.pending && !isUpdatingPermission && !isUpdatingWorktree && !isUpdatingSessionMode &&
      (currentSession ? canSubmitInput : !sessionId) ? submission.retry : undefined}
    onContinue={submission.continueRun}
    onResend={submission.resend}
  />
  )
  const followupQuestion = activeRun?.execution.origin.kind === 'local' && pendingQuestion?.runId === activeRun.id
    ? pendingQuestion : null
  const followupBusy = isRunActive || Boolean(inputQueue.snapshot?.activeRunId) || Boolean(submission.pending)
  const composer = isAutomationSession ? (
    <div className="shrink-0">
      <div hidden={Boolean(followupQuestion)}>
        <SessionTodoList key={`todos:${timelineKey}`} sessionId={currentSession?.id ?? null} pendingInput={submission.pending} />
      </div>
      {followupQuestion ? (
        <div className="mx-auto max-w-[780px] px-4 pb-3">
          <QuestionComposer
            key={`${followupQuestion.runId}:${followupQuestion.id}`}
            question={followupQuestion}
            drafts={questionDrafts.current}
            disabled={!canWriteChat || !isGatewayHealthy || currentSessionExpired || conversation.isLoading}
            onResolved={conversation.refresh}
            onStop={() => void handleCancelRun()}
          />
        </div>
      ) : automationFollowup === 'ready' && (
        <AutomationFollowupComposer draftKey={promptDraftKey} busy={followupBusy}
          disabled={!canWriteChat || !isGatewayHealthy || currentSessionExpired || isSessionSyncing ||
            Boolean(conversation.error) || sandboxUnavailableForRun || sandboxModeMismatched}
          onSubmit={submission.send} />
      )}
      <div className="border-t border-border/70 bg-card/60 px-4 py-3">
        <div className="mx-auto flex max-w-[780px] flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
            <CalendarClock className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="truncate">
              {automationFollowup === 'needs_review' ? '原执行需要核对，暂不可追问'
                : automationFollowup === 'not_ready' ? '原执行安全结束后可追问'
                  : automationFollowup === 'ready' ? '独立自动化输出' : '自动化专属会话 · 由规则定时或手动触发'}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {activeRun?.status === 'interrupted' && canWriteChat && (
              <Button type="button" size="sm" variant="secondary" onClick={() => void handleResumeRun()}>
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>恢复执行</span>
              </Button>
            )}
            {isRunActive && activeRun?.status !== 'interrupted' && canWriteChat && (
              <Button type="button" size="sm" variant="outline" onClick={() => void handleCancelRun()}>
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                <span>停止本次执行</span>
              </Button>
            )}
            {automationRuleId && principal?.kind === 'user' && canManageAutomations && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => navigate(`/automations/${encodeURIComponent(automationRuleId)}`)}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                <span>查看自动化规则</span>
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  ) : <>
  <div hidden={Boolean(pendingQuestion)}>
    <SessionTodoList key={`todos:${timelineKey}`} sessionId={currentSession?.id ?? null} pendingInput={submission.pending} />
  </div>
  {/* 底部任务 Prompt 输入区：普通与沙盒模式均从草稿发起上传。 */}
  <PromptComposer
    isSandbox={isSandboxMode}
    queueContent={<SessionInputQueue key={timelineKey}
      snapshot={inputQueue.snapshot} error={inputQueue.error} onSnapshot={inputQueue.accept}
      operatorId={principal?.userId}
      disabled={!canWriteChat || !isGatewayHealthy || currentSessionExpired || !canSubmitInput || isUpdatingPermission || sandboxUnavailableForRun || sandboxModeMismatched}
      canSteer={canWriteChat && activeRun?.status === 'running' && activeRun.execution.origin.kind === 'local' && !pendingApproval && !pendingQuestion} />}
    questionContent={pendingQuestion ? <QuestionComposer key={`${pendingQuestion.runId}:${pendingQuestion.id}`}
      question={pendingQuestion} drafts={questionDrafts.current}
      disabled={!canWriteChat || !isGatewayHealthy || currentSessionExpired || conversation.isLoading}
      onResolved={conversation.refresh} onStop={() => void handleCancelRun()} /> : undefined}
    draftKey={promptDraftKey}
    inputRef={promptInputRef}
    replyControl={<ChannelReplyControl key={timelineKey} replies={replies} disabled={!!submission.pending || isUpdatingPermission} />}
    attachmentMode={attachmentMode}
    attachmentUnavailableReason={isSandboxMode && !gatewayCapabilities.sandboxChatAttachments ? '请升级 Gateway 后再添加沙盒会话附件' : undefined}
    sandboxDirectMcpAvailable={gatewayCapabilities.mcpDirectCatalog}
    directoryDisabled={isSandboxMode || currentSessionSource?.isExternal}
    sessionMode={isSandboxMode ? 'normal' : (currentSession ? currentSession.mode : draftSessionMode)}
    onSelectSessionMode={handleSelectSessionMode}
    canSelectSessionMode={!isSandboxMode && canWriteChat && isGatewayHealthy && !currentSessionExpired &&
      !isUpdatingSessionMode && !isUpdatingWorktree && !isUpdatingPermission && !submission.pending && !hasQueuedInputs}
    modelId={effectiveModelId}
    modelSupportsImages={effectiveModel?.supportsImages}
    disabled={
      !canWriteChat ||
      isUpdatingPermission || isUpdatingWorktree || isUpdatingSessionMode ||
      !!conversation.error ||
      !isGatewayHealthy ||
      sandboxUnavailableForRun ||
      sandboxModeMismatched ||
      Boolean(sessionId && !currentSession && hasLoadedSessions) ||
      (currentSession ? (currentSessionExpired || (currentSessionCapabilities !== undefined && !canSubmitInput)) : false)
    }
    disabledReason={!canWriteChat ? '当前账号仅有只读浏览权限，无法发起或修改对话任务' : promptDisabledReason}
    isSyncing={isSessionSyncing || replies.loading || Boolean(submission.pending)}
    isRunning={isRunActive || hasQueuedInputs}
    isGatewayHealthy={isGatewayHealthy}
    onRetryHealthCheck={prepareGatewayAndInitialize}
    onCancelRun={canWriteChat && isRunActive ? handleCancelRun : undefined}
    onNewSession={() => {
      if (!canWriteChat) return
      const projectId = isSandboxMode || effectiveAgent?.executionMode === 'sandbox' ? null : currentSession ? currentSession.projectId : draftProjectId
      handleStartNewSession(projectId, effectiveAgentId)
    }}
    agents={agents}
    currentAgent={effectiveAgent}
    defaultAgentId={defaultAgentId}
    onSelectAgent={(agentId) => {
      const nextAgent = agents.find((a) => a.id === agentId)
      const nextIsSandbox = nextAgent?.executionMode === 'sandbox'
      if (!currentSession) {
        setDraftAgentId(agentId)
        if (nextIsSandbox) {
          setDraftProjectId(null)
          setDraftWorkDirectory(null)
          setDraftSessionMode('normal')
        } else if (draftProjectId) {
          const prj = projects.find((p) => p.id === draftProjectId)
          if (prj?.agentId && prj.agentId !== agentId) {
            setDraftProjectId(null)
            setDraftWorkDirectory(null)
          }
        }
      } else {
        setDraftAgentId(agentId)
        setDraftProjectId(nextIsSandbox ? null : (currentSession.projectId ?? null))
        setDraftWorkDirectory(null)
        setDraftSessionMode('normal')
        selectSession(null)
        toast.info(`已切换至智能体 ${nextAgent?.name || agentId}，可直接输入开始新会话`)
      }
    }}
    availableModels={availableModels}
    onOpenModelMenu={allowOrca ? readOrcaModels : undefined}
    orcaLoading={orcaLoading}
    orcaSelected={isOrcaSelection(effectiveModelId, modelProviders)}
    canSelectModelSettings={canWriteChat && !isRunActive && !inputQueue.snapshot?.activeRunId && (!hasPendingDispatch || Boolean(inputQueue.snapshot?.pausedReason))}
    onSelectModel={handleSelectModel}
    thinkingLevel={effectiveThinkingLevel}
    onSelectThinkingLevel={handleSelectThinkingLevel}
    sessionId={currentSession?.id}
    permissionMode={currentSession ? currentSession.permissionMode : effectiveDraftPermissionMode}
    effectiveAccessMode={isRunActive ? activeRun?.effectiveAccessPolicy?.mode : undefined}
    canSelectPermissionMode={canWriteChat && isGatewayHealthy && !currentSessionExpired && !conversation.error &&
      !isUpdatingPermission && !isUpdatingWorktree && !isUpdatingSessionMode}
    allowFullAccess={canFullAccess}
    onSelectPermissionMode={handleSelectPermissionMode}
    projects={projects.filter(
      (project) => !project.agentId || project.agentId === effectiveAgentId,
    )}
    workDirectory={effectiveWorkDirectory}
    project={effectiveProject}
    worktreeControl={effectiveProject && (!currentSession || currentSessionCapabilities?.canStartRun) && (
      <ProjectWorktreePicker key={`${timelineKey}:${effectiveProject.id}:${effectiveAgentId}`}
        project={effectiveProject} selectedPath={currentSession ? currentSession.workDirectory : draftWorkDirectory}
        disabled={!canWriteChat || !isGatewayHealthy || isRunActive || hasQueuedInputs || isUpdatingWorktree || !!submission.pending || currentSessionExpired}
        onSelect={async (path) => {
          if (conversation.isLoading) return
          if (!currentSession) {
            setDraftWorkDirectory(path)
            return
          }
          setIsUpdatingWorktree(true)
          try {
            const updated = await updateSession(currentSession.id, { workDirectory: path }, currentSession.revision)
            if (!alive.current) return
            updateSessionInStore(updated)
            void refreshSessions(true).catch(() => undefined)
          } catch (cause) {
            if (isVersionConflictError(cause)) {
              notifyVersionConflict({ resourceLabel: '会话目录', onRefresh: () => refreshSessionData() })
            } else {
              throw cause
            }
          } finally { if (alive.current) setIsUpdatingWorktree(false) }
        }} />
    )}
    workspace={effectiveAgent?.workspace}
    workspaceRoots={workspaceRoots}
    onFocusGitRoot={gitAvailable ? handleFocusGitRoot : undefined}
    gitStatusTargetReady={gitStatusTargetReady}
    gitRefreshKey={gitRefreshKey}
    isPickingDirectory={isPickingRunDirectory}
    onWorkDirectoryChange={(path, projectId) => {
      if (currentSession) {
        void setWorkDirectory(currentSession.id, path)
      } else if (projectId) {
        setDraftProjectId(projectId)
        setDraftWorkDirectory(null)
      } else {
        setDraftWorkDirectory(path)
      }
    }}
    onPickDirectory={handlePickRunDirectory}
    onSaveProject={canWriteProjects ? handleOpenCreateProject : undefined}
    onSubmit={submission.send}
  />
  </>
  const automationsLayout = useMemo(
    () => ({ isNarrow, onOpenSidebar: () => setSessionDrawerOpen(true) }),
    [isNarrow],
  )
  const main = isAutomationView ? (
    <AutomationsWorkbenchLayoutContext.Provider value={automationsLayout}>
      <Suspense fallback={<AutomationPaneLoading />}>
        {automationView === 'list' && (
          <AutomationsListPage onAuthenticationRequired={onAuthenticationRequired} />
        )}
        {automationView === 'create' && (
          <AutomationFormPage key="create" mode="create" onAuthenticationRequired={onAuthenticationRequired} />
        )}
        {automationView === 'detail' && (
          <AutomationDetailPage key={automationId ?? 'detail'} onAuthenticationRequired={onAuthenticationRequired} />
        )}
        {automationView === 'edit' && (
          <AutomationFormPage
            key={`edit:${automationId ?? ''}`}
            mode="edit"
            onAuthenticationRequired={onAuthenticationRequired}
          />
        )}
      </Suspense>
    </AutomationsWorkbenchLayoutContext.Provider>
  ) : (
    <InternalRegion slot="main" fallback={ConversationPane} props={{ header, timeline, composer, terminal: terminal.panel }} />
  )
  const renderRightTabContent = (tab: RenderableRightSidebarTab, active: boolean) => {
    if (tab.kind === 'builtin') {
      if (tab.pageId === 'browser') {
        // 右栏会保留后台标签的容器，浏览器只在可见时订阅状态并持有接管租约。
        if (!active) return null
        if (browserAvailable && !isSandboxMode) {
          return (
            <div className="relative h-full min-h-0 w-full">
              <div ref={setSidebarBrowserHost} className="h-full min-h-0 w-full" />
              {browserExpanded && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card p-6 text-center text-xs text-muted-foreground">
                  <p>浏览器已在展开大视图中显示。</p>
                  <button
                    type="button"
                    onClick={() => setBrowserExpanded(false)}
                    className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent cursor-pointer"
                  >
                    返回侧栏
                  </button>
                </div>
              )}
            </div>
          )
        }
        return (
          <div role="status" className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
            {isSandboxMode ? '沙盒会话不使用宿主浏览器。' : !canViewBrowser ? '当前账号没有观看浏览器的权限。' : !isGatewayHealthy
              ? 'Gateway 当前无法连接，请重试连接。' : '当前 Gateway 未提供浏览器功能。'}
          </div>
        )
      }
      if (tab.pageId === 'file-manager') {
        if (isSandboxMode) return <p role="status" className="p-5 text-sm text-muted-foreground">沙盒会话不使用宿主目录。请从标题栏查看「会话文件」。</p>
        if (!canReadFileManager) {
          return (
            <aside aria-label="文件管理器" className="flex h-full min-h-0 w-full flex-col items-center justify-center gap-2 bg-card p-6 text-center text-[12px] text-muted-foreground">
              <ShieldAlert aria-hidden="true" className="h-5 w-5" />
              <p>当前账号缺少文件管理器查看权限（file_manager:read）。</p>
            </aside>
          )
        }
        return <InternalRegion slot="sidebar.right.tab" id="file-manager" fallback={FileManagerPanel}
          props={{
            roots: fileManagerRoots,
            adapter: effectiveFileManagerAdapter,
            homeDirectory,
            isCustomRoot: customFileManagerRoot !== null,
            defaultRootTooltip: defaultFileManagerRootTooltip,
            activeFilePath: lastFocusedFilePath,
            isActive: active,
            autoRefreshSignal: isRunActive || hasQueuedInputs,
            refreshKey: fileTreeRefreshKey,
            hasDirtyTabsUnderPath,
            onChangeRoot: setCustomFileManagerRoot,
            onOpenFile: handleOpenFileManagerFile,
            onEntryRenamed: handleFileEntryRenamed,
            onRootRenamed: handleFileRootRenamed,
            onEntryDeleted: handleFileEntryDeleted,
            onRootDeleted: handleFileRootDeleted,
            onMutated: () => setGitRefreshKey((value) => value + 1),
          }} />
      }
      if (tab.pageId === 'context') {
        return <InternalRegion slot="sidebar.right.tab" id="context" fallback={ContextInspector}
          props={{ session: currentSession, agent: effectiveAgent, activeRun }} />
      }
      if (tab.pageId === 'trace') {
        return <InternalRegion slot="sidebar.right.tab" id="trace" fallback={ExecutionTracePanel}
          key={currentSession?.id ?? 'draft'} props={{
            sessionId: currentSession?.id ?? null, loading: conversation.isLoading,
            loadingHistory: conversation.isLoadingHistory, error: conversation.error,
            onLoadHistory: conversation.loadOlder, onRefresh: refreshConversationManually,
          }} />
      }
      if (!gitDirectory || !effectiveAgent) {
        return (
          <aside aria-label="文件变更" className="flex h-full min-h-0 w-full flex-col items-center justify-center gap-2 bg-card p-6 text-center text-[12px] text-muted-foreground">
            <FolderGit2 aria-hidden="true" className="h-5 w-5" />
            <p>{isSandboxMode ? '沙盒会话不使用宿主 Git。' : '当前会话未指定工作目录，暂无法查看 Git 文件变更。'}</p>
          </aside>
        )
      }
      // 上下文变化时按 key 重建侧栏，避免沿用旧会话的改动、差异或提交信息；项目文件夹增删由内部增量同步。
      return <InternalRegion slot="sidebar.right.tab" id="git" fallback={GitChangesPanel}
        key={JSON.stringify([effectiveAgent.id, gitAccess])} props={{
          agentId: effectiveAgent.id, directory: gitDirectory, roots: workspaceRoots, access: gitAccess,
          modelId: effectiveModelId ?? undefined, isRunning: isRunActive || hasQueuedInputs,
          refreshKey: gitRefreshKey, focusedRootPath: focusedGitRoot?.path ?? null, focusedRootNonce: focusedGitRoot?.nonce ?? 0,
          onChanged: () => setGitRefreshKey((value) => value + 1),
        }} />
    }
    if (tab.kind === 'file') {
      if (!tab.planId) {
        if (!canReadFileManager) {
          return (
            <aside aria-label="文件查看" className="flex h-full min-h-0 w-full flex-col items-center justify-center gap-2 bg-card p-6 text-center text-[12px] text-muted-foreground">
              <ShieldAlert aria-hidden="true" className="h-5 w-5" />
              <p>当前账号缺少文件管理器查看权限（file_manager:read），无法查看或编辑本地文件。</p>
            </aside>
          )
        }
        const matchedRoot = fileManagerRoots.find((item) => item.path === tab.root) ?? findMatchingFileRoot(tab.path, fileManagerRootsRef.current)
        const targetRoot = tab.root ?? matchedRoot?.path ?? previewDirectory ?? gitDirectory ?? null
        const rootInCurrentSet = targetRoot ? fileManagerRoots.find((item) => item.path === targetRoot) : undefined
        const rootLabel = rootInCurrentSet
          ? (fileManagerRoots.length > 1 ? (rootInCurrentSet.qualifier ?? rootInCurrentSet.label) : undefined)
          : targetRoot
            ? getSidebarPathFileName(targetRoot)
            : undefined
        return <>
          {isSandboxMode && <p role="status" className="p-5 text-sm text-muted-foreground">切回普通会话即可继续查看或编辑宿主文件。</p>}
          <div className={isSandboxMode ? 'hidden' : 'contents'}>
            <InternalRegion key={tab.instanceKey ?? tab.id} slot="sidebar.right.tab" id="file-editor" fallback={FileEditorPanel} props={{
              root: targetRoot,
              rootLabel,
              path: tab.path,
              readRelative: tab.readRelative,
              adapter: effectiveFileManagerAdapter,
              line: tab.line,
              initialMode: tab.initialMode,
              isActive: active && !isSandboxMode,
              suspended: isSandboxMode,
              onNavigate: (href, source) => handleNavigateFileTab(tab.id, href, source),
              onDirtyChange: (dirty) => handleFileTabDirtyChange(tab.id, dirty),
              onSaved: () => {
                setGitRefreshKey((value) => value + 1)
                setFileTreeRefreshKey((value) => value + 1)
              },
            }} />
          </div>
        </>
      }
      if ((tab.sessionId ?? null) !== (sessionId ?? null)) return null
      return <InternalRegion key={tab.instanceKey ?? tab.id} slot="sidebar.right.tab" id="file" fallback={FilePreviewPanel} props={{
        sessionId: tab.sessionId ?? null,
        planId: tab.planId,
        path: tab.path,
        line: tab.line,
        reloadKey: tab.planReloadKey,
        isActive: active,
        onAddReference: canAddReference ? handleAddReference : undefined,
        onNavigate: (href) => handleNavigateFileTab(tab.id, href),
        onTitleResolved: (title) => handleFileTabTitleResolved(tab.id, title),
      }} />
    }
    if (tab.sessionId !== (sessionId ?? null)) return null
    return <InternalRegion key={tab.id} slot="sidebar.right.tab" id="diff" fallback={RunFileChangePanel} props={{
      views: tab.changeViews, path: tab.path, isActive: active,
      previewContext: {
        session: currentSession?.id === tab.sessionId && currentSession.agentId === tab.agentId && !currentSessionExpired ? currentSession : null,
        agent: effectiveAgent,
        roots: previewDirectory ? workspaceRoots : [],
        canReadFileManager, canFullAccess,
      },
    }} />
  }
  const right = isAutomationView ? null : <InternalRegion slot="sidebar.right" fallback={RightSidebar} props={{
    wide: isWide, open: rightSidebar.open && (isWide || !browserExpanded), tabs: rightSidebar.tabs, activeTabId: rightSidebar.activeTabId,
    fileManagerAvailable, fileManagerUnavailableReason, browserAvailable: !isSandboxMode && browserAvailable, hideWorkspacePages: isSandboxMode, gitAvailable, gitDirectory, gitRootCount: workspaceRoots.length, sessionId: currentSession?.id ?? null, agentId: effectiveAgent?.id ?? null,
    width: visibleFilePanelWidth, onSelectTab: handleSelectRightTab, onCloseTab: handleCloseRightTab,
    onNewTab: handleNewRightTab, onSelectPage: handleSelectRightPage, onSyncExtensions: handleSyncRightExtensions,
    onCloseSidebar: handleCloseRightSidebar, onCloseAutoFocus: handleDrawerCloseAutoFocus, renderTabContent: renderRightTabContent,
    resizeHandle: (
      <SidebarResizeHandle
        side="right"
        label="调整文件侧栏宽度"
        value={visibleFilePanelWidth}
        min={minFilePanelWidth}
        max={maxFilePanelWidth}
        onChange={setFilePanelWidth}
      />
    ),
  }} />
  const overlay = <>
    {browserMounted && browserExpanded && (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="托管浏览器大视图"
        onClick={event => {
          if (event.target === event.currentTarget) setBrowserExpanded(false)
        }}
        className="desktop-modal-top-inset fixed inset-0 z-40 flex items-center justify-center bg-overlay/70 p-3 backdrop-blur-[2px]"
      >
        <div
          ref={setExpandedBrowserHost}
          className="h-full w-full max-w-[1600px] overflow-hidden rounded-2xl border border-border bg-card shadow-[var(--shadow-keiko-float)]"
        />
      </div>
    )}
    {browserMounted && (
      <BrowserPanelPortal
        target={browserExpanded ? expandedBrowserHost : sidebarBrowserHost}
        canOperate={canOperateBrowser}
        expanded={browserExpanded}
        onToggleExpanded={() => setBrowserExpanded(value => !value)}
      />
    )}
    <InternalRegion slot="overlay" id="session-edit" fallback={SessionDialogs} props={rows.dialogs} />
    {!isSandboxMode && !isAutomationView && isPickingRunDirectory && isGatewayHealthy && effectiveAgent && <InternalRegion slot="overlay" id="directory" fallback={SystemDirectoryPicker}
      key={JSON.stringify([effectiveAgent.id, currentSession?.id, effectiveProjectId, currentSession?.permissionMode, effectiveDraftPermissionMode])} props={{
        title: '选择会话工作目录', initialPath: effectiveWorkDirectory ?? effectiveProject?.directory ?? effectiveAgent.workspace,
        context: { agentId: effectiveAgent.id, ...(currentSession ? { sessionId: currentSession.id } : { permissionMode: effectiveDraftPermissionMode }) },
        onSelect: async (path: string) => {
          if (currentSession) await setWorkDirectory(currentSession.id, path)
          else setDraftWorkDirectory(path)
        },
        onClose: () => setIsPickingRunDirectory(false),
      }} />}
    <InternalRegion slot="overlay" id="project" fallback={ProjectManager} props={{
      open: projectManagerOpen, onOpenChange: setProjectManagerOpen, initialProject: projectToEdit, initialAction: projectAction,
      agents, sessions, runStatuses: visibleSessionRunStatuses, DirectoryPicker: SystemDirectoryPicker,
      onSaved: (project) => setProjects([project, ...appStore.getState().projects.filter((item) => item.id !== project.id)]),
      onDeleted: handleProjectDeleted,
    }} />
    <InternalRegion slot="overlay" id="project-save" fallback={SaveProjectDialog} props={{
      createProjectDialogOpen, setCreateProjectDialogOpen, handleCreateProject, newProjectName, setNewProjectName,
      newProjectDescription, setNewProjectDescription, effectiveWorkDirectory, isCreatingProject,
    }} />
  </>
  return <InternalRegion slot="root" fallback={AppFrame} props={{ left, main, right, overlay }} />
}

/** 自动化分块加载期间仅在工作台主区显示加载状态，避免闪烁或覆盖左侧导航栏。 */
function AutomationPaneLoading() {
  return (
    <main className="relative flex h-full min-w-0 flex-1 items-center justify-center gap-2 bg-background text-sm text-muted-foreground" role="status">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      正在加载自动化…
    </main>
  )
}

/** 插件收到独立只读投影，原 Store 保持宿主所有。 */
function readonlySnapshot(snapshot: SidebarProjectSnapshot): SidebarProjectSnapshot {
  const freeze = (value: unknown): void => {
    if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  }
  const copy = structuredClone(snapshot)
  freeze(copy)
  return copy
}
