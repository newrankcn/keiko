import { getModelThinkingLevels, getDefaultThinkingLevel, classifyInput, MAX_COMMAND_SPANS, assertContentReferenceCommand, resolveAgentToolCapabilities,
  type ChatAttachmentUploadLimits, type SessionMode, type ThinkingLevel } from '@keiko/protocol/domain'
import { attachmentFormatHint, chatImageModelError, draftAttachmentErrors, inspectDraftAttachment, type AttachmentMode, type DraftAttachment } from '../../models/conversation/chat-attachments.js'
import type { DraftReference } from '../../models/conversation/content-reference-draft.js'
import { PromptModelMenu } from './PromptModelMenu.js'
import { appStore } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'
import { EMPTY_PROMPT_DRAFT, promptDraftStore, type PromptTag } from '../../models/conversation/prompt-draft-store.js'
import React, { useState, useRef, useEffect, useMemo } from 'react'
import type { GitStatus } from '@keiko/protocol/gateway'
import type { ConversationDraftSubmission } from './useConversationSubmission.js'
import { createUuid } from '../../ui/uuid.js'
import { gatewayClient, isInlineCommandsAvailable } from '../../models/gateway/api.js'
import {
  ArrowUp,
  Bot,
  Box,
  ChevronDown,
  ClipboardList,
  FolderOpen,
  GitBranch,
  Laptop,
  Loader2,
  Shield,
  Square,
} from 'lucide-react'
import type { AgentSummary, Project } from '../../models/types.js'
import type { AccessMode } from '@keiko/protocol/domain'
import type { FileRootDescriptor } from '../file-manager/adapter.js'
import { useGitStatuses } from './useGitStatus.js'
import { useFileMentions } from './useFileMentions.js'
import { FileMentionMenu } from './FileMentionMenu.js'
import { useSlashCommands } from './useSlashCommands.js'
import { SlashCommandMenu } from './SlashCommandMenu.js'
import { PromptAddMenu } from './PromptAddMenu.js'
import { LocalMessageAttachments } from './MessageAttachments.js'
import { Badge } from '../../ui/badge.js'
import { PromptEditor, type PromptEditorHandle } from './PromptEditor.js'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip.js'

export interface AvailableModelOption {
  /** 复合模型 ID，格式为 providerId/modelId */
  compositeId: string
  /** 显示名称 */
  label: string
  providerName: string
  contextWindow?: number
  supportsImages?: boolean
  /** 服务端模型配置决定可选等级与默认值。 */
  capabilities: string[]
  thinkingLevels?: ThinkingLevel[]
  defaultThinkingLevel?: ThinkingLevel
}

interface PromptComposerProps {
  draftKey: string
  /** 选中文本添加引用后，由页面恢复同一个输入框的焦点。 */
  inputRef?: React.RefObject<PromptEditorHandle | null>
  /** 在原输入卡片内展示答题正文；普通草稿独立保留，权限仍可运行中切换。 */
  questionContent?: React.ReactNode
  queueContent?: React.ReactNode
  replyControl?: React.ReactNode
  directoryDisabled?: boolean
  /** 沙盒只提供当前会话的文件引用，不显示宿主目录、项目或 Git 入口。 */
  isSandbox?: boolean
  attachmentMode?: AttachmentMode
  attachmentUnavailableReason?: string
  sandboxDirectMcpAvailable?: boolean
  modelSupportsImages?: boolean
  disabled?: boolean
  disabledReason?: string
  /** 后台同步会话状态期间仅阻止发送，保持输入框可编辑且不插入提示行导致布局抖动。 */
  isSyncing?: boolean
  isRunning?: boolean
  isGatewayHealthy?: boolean
  onRetryHealthCheck?: () => void
  onCancelRun?: () => void
  /** 打开当前智能体与项目的新会话输入区，恢复对应草稿并保留原会话历史。 */
  onNewSession?: () => void
  /** 当前会话或空白草稿的工作模式；显式切换成功后才更新显示。 */
  sessionMode?: SessionMode
  /** 渠道会话可在控制台退出计划模式，即使当前入口不允许追加聊天。 */
  canSelectSessionMode?: boolean
  onSelectSessionMode?: (mode: SessionMode) => Promise<boolean>
  agents?: AgentSummary[]
  currentAgent?: AgentSummary | null
  defaultAgentId?: string
  onSelectAgent?: (agentId: string) => void
  availableModels?: AvailableModelOption[]
  onOpenModelMenu?: () => void
  orcaLoading?: boolean
  orcaSelected?: boolean
  /** 当前会话或草稿的模型；未指定时展示 Agent 默认模型。 */
  modelId?: string
  /** 无活动任务且队列暂停时允许手动修正模型与等级；省略时沿用运行状态锁定。 */
  canSelectModelSettings?: boolean
  thinkingLevel?: ThinkingLevel
  onSelectThinkingLevel?: (level: ThinkingLevel) => void | Promise<void>
  onSelectModel?: (compositeModelId: string) => void | Promise<void>
  /** 已有会话的目录预览从服务端读取权限偏好；草稿使用 permissionMode。 */
  sessionId?: string
  /** 当前会话或草稿的权限偏好；null 或缺失时展示 Agent 默认值。 */
  permissionMode?: AccessMode | null
  /** 运行期实际权限优先用于标识；偏好选择仍以服务端保存的 permissionMode 为准。 */
  effectiveAccessMode?: AccessMode
  /** 权限与发消息能力独立，渠道会话也可以调整正在执行的权限。 */
  canSelectPermissionMode?: boolean
  /** 当前账号是否允许将会话切换为免审批 Full 模式（chat:full_access）。 */
  allowFullAccess?: boolean
  onSelectPermissionMode?: (permissionMode: AccessMode | null) => Promise<void>
  projects?: Project[]
  /** 当前会话或草稿归属的项目 */
  project?: Project
  worktreeControl?: React.ReactNode
  workDirectory: string | null
  /** 展示 Agent 默认目录 */
  workspace?: string
  /** 当前项目或会话的全部文件夹（主目录 + 附加目录），用于多仓库分支概览。 */
  workspaceRoots?: readonly FileRootDescriptor[]
  /** 点击多仓分支概览中的某个文件夹时，打开并定位到右侧 Git 侧栏对应仓库。 */
  onFocusGitRoot?: (rootPath: string) => void
  /** 仅在工作台已解析出目标会话或草稿的目录与授权上下文后查询分支。 */
  gitStatusTargetReady: boolean
  /** 外部 Git 写操作完成后递增，用于刷新分支显示。 */
  gitRefreshKey?: number
  isPickingDirectory?: boolean
  onWorkDirectoryChange: (path: string | null, projectId?: string) => void
  onPickDirectory: () => Promise<void>
  onSaveProject?: () => void
  onSubmit: (submission: ConversationDraftSubmission) => Promise<boolean>
}

/** 将只读 Git 状态格式化为底部状态栏展示文案。 */
function formatGitStatusLabel(directory: string | null, status: GitStatus | null, ready: boolean): string {
  if (!directory) return '无工作目录'
  if (!ready) return '分支不可用'
  if (!status) return '读取分支中…'
  if (status.status === 'branch') return status.branch
  if (status.status === 'detached') return `${status.commit}（分离 HEAD）`
  return status.status === 'not_repository' ? '非 Git 仓库' : '分支不可用'
}

/** 提取路径最后一段目录名用于紧凑展示。 */
function formatDirectoryBasename(dirPath?: string | null): string | null {
  if (!dirPath) return null
  const segments = dirPath.split(/[\\/]/).filter(Boolean)
  return segments.at(-1) || dirPath
}

/** 智能体胶囊和原生菜单共用名称回退规则。 */
function formatAgentOptionLabel(agent: AgentSummary, defaultAgentId?: string): string {
  return agent.name || (agent.id === defaultAgentId ? '默认智能体' : agent.id)
}

/** 提取简短模型显示名（去除 providerId/ 前缀）；模型缺失时明确展示未配置状态。 */
function formatShortModelId(modelId?: string | null): string {
  if (!modelId) return '未配置模型'
  const slashIndex = modelId.indexOf('/')
  return slashIndex >= 0 ? modelId.slice(slashIndex + 1) : modelId
}

/**
 * 任务指令输入区（Prompt Composer）
 *
 * 采用圆角复合输入卡片与底部状态栏设计：
 * - 上方卡片内含自适应高度输入框与底部胶囊控制栏（+、访问模式、智能体、模型切换、圆形发送/中止按钮）
 * - 提问正文复用同一卡片，答题期间保留工具栏并禁用配置修改
 * - 下方状态栏展示当前项目/工作目录、本地环境状态、Git 分支与速率指标
 */
export function PromptComposer({
  draftKey,
  inputRef,
  questionContent,
  queueContent,
  replyControl,
  directoryDisabled = false,
  isSandbox = false,
  attachmentMode = 'off',
  attachmentUnavailableReason,
  sandboxDirectMcpAvailable = false,
  modelSupportsImages,
  disabled: composerDisabled = false,
  disabledReason,
  isSyncing = false,
  isRunning = false,
  isGatewayHealthy = true,
  onRetryHealthCheck,
  onCancelRun,
  onNewSession,
  sessionMode = 'normal',
  canSelectSessionMode = !composerDisabled,
  onSelectSessionMode,
  agents = [],
  currentAgent,
  defaultAgentId,
  onSelectAgent,
  availableModels = [],
  onOpenModelMenu,
  orcaLoading,
  orcaSelected = false,
  modelId,
  canSelectModelSettings = !isRunning,
  onSelectModel,
  thinkingLevel,
  onSelectThinkingLevel,
  sessionId,
  permissionMode,
  effectiveAccessMode,
  canSelectPermissionMode = !composerDisabled,
  allowFullAccess = true,
  onSelectPermissionMode,
  projects = [],
  project,
  worktreeControl,
  workDirectory,
  workspace,
  workspaceRoots,
  onFocusGitRoot,
  gitStatusTargetReady,
  gitRefreshKey = 0,
  isPickingDirectory = false,
  onWorkDirectoryChange,
  onPickDirectory,
  onSaveProject,
  onSubmit,
}: PromptComposerProps) {
  const hasQuestion = Boolean(questionContent)
  const disabled = composerDisabled
  const performance = useStore(appStore, (state) => draftKey === `session:${state.currentSessionId}` &&
    state.conversationSessionId === state.currentSessionId ? state.performance : null)
  const draft = useStore(promptDraftStore, (state) => state.drafts[draftKey] ?? EMPTY_PROMPT_DRAFT)
  const updateDraft = useStore(promptDraftStore, (state) => state.updateDraft)
  const { input, attachments, references, tags } = draft
  const setInput = (input: string, tags: readonly PromptTag[], references: readonly DraftReference[]) =>
    updateDraft(draftKey, (current) => ({ ...current, input, tags, references }))
  const [submitting, setSubmitting] = useState(false)
  const [composerError, setComposerError] = useState<string | null>(null)
  const [limitsResult, setLimitsResult] = useState<{ mode: AttachmentMode; limits?: ChatAttachmentUploadLimits } | null>(null)
  const [limitsAttempt, setLimitsAttempt] = useState(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const activeDraftKey = useRef(draftKey)
  activeDraftKey.current = draftKey
  const allowsFiles = attachmentMode === 'all' || attachmentMode === 'sandbox'
  const currentModelId = modelId ?? currentAgent?.modelId ?? ''
  const currentModel = availableModels.find((model) => model.compositeId === currentModelId)
  const missingOrca = orcaSelected && !currentModel
  const toolCapabilities = resolveAgentToolCapabilities(isSandbox ? 'sandbox' : 'host', currentAgent?.toolCapabilities)
  const allowSkills = !isSandbox
  const allowMcp = toolCapabilities.mcp && (!orcaSelected || Boolean(currentModel?.capabilities.includes('tools'))) &&
    (!isSandbox || (sandboxDirectMcpAvailable && Boolean(currentModel?.capabilities.includes('tools'))))
  const limitInfo = isGatewayHealthy && limitsResult?.mode === attachmentMode ? limitsResult : null
  const limits = limitInfo?.limits ?? null
  const cannotAddAttachments = attachmentMode === 'off' ? attachmentUnavailableReason ?? '当前会话不支持添加附件'
    : !isGatewayHealthy ? '服务未连接，连接后可添加附件'
    : limits ? undefined : limitInfo ? '附件限制加载失败，请重试' : '正在加载附件限制…'
  const fileError = !allowsFiles ? (directoryDisabled ? '当前会话不支持文件附件' : '请升级 Gateway 后再添加文件')
    : currentModel?.capabilities.includes('tools') ? null : '请选用支持工具调用的模型读取文件'
  const errors = draftAttachmentErrors(attachments, limits, fileError, chatImageModelError(modelSupportsImages), cannotAddAttachments)
  const blocked = missingOrca || attachments.some((item) => item.checking) || errors.some(Boolean) || (attachments.length > 0 && attachmentMode === 'off')
  useEffect(() => { setComposerError(null) }, [draftKey, input, attachments, modelId, modelSupportsImages])
  useEffect(() => {
    setLimitsResult(null)
    if (attachmentMode === 'off' || !isGatewayHealthy) return
    const controller = new AbortController()
    const request = attachmentMode === 'sandbox' ? gatewayClient.getSandboxAttachmentLimits(controller.signal)
      : attachmentMode === 'all' ? gatewayClient.getAttachmentLimits(controller.signal)
        : gatewayClient.getImageLimits(controller.signal).then((image) => ({ ...image, image }))
    void request.then((limits) => { if (!controller.signal.aborted) setLimitsResult({ mode: attachmentMode, limits }) })
      .catch(() => { if (!controller.signal.aborted) setLimitsResult({ mode: attachmentMode }) })
    return () => controller.abort()
  }, [attachmentMode, isGatewayHealthy, limitsAttempt])

  // 先同步保留每个文件的位置，异步检查只更新自己的卡片，不改正文、选区和引用。
  const addAttachments = (files: readonly File[]) => {
    if (disabled || submitting || !files.length) return
    if (!limits || attachmentMode === 'off') { setComposerError(cannotAddAttachments ?? '当前无法添加附件'); return }
    const previous = promptDraftStore.getState().drafts[draftKey]?.attachments ?? []
    if (previous.length + files.length > limits.maxCount) {
      setComposerError('每条消息最多添加 ' + limits.maxCount + (allowsFiles ? ' 个附件' : ' 张图片'))
      return
    }
    const additions: DraftAttachment[] = files.map((file) => ({ id: createUuid(), file, kind: 'file', checking: true }))
    updateDraft(draftKey, (current) => ({ ...current, attachments: [...current.attachments, ...additions] }))
    for (const item of additions) void inspectDraftAttachment(item, limits, attachmentMode === 'sandbox' ? 'sandbox' : 'host').then(promptDraftStore.getState().finishAttachment)
  }
  const isComposingRef = useRef(false)
  const localEditorRef = useRef<PromptEditorHandle>(null)
  const editorRef = inputRef ?? localEditorRef
  useEffect(() => { isComposingRef.current = false }, [draftKey, hasQuestion])

  const handleSubmit = async () => {
    const submitted = promptDraftStore.getState().drafts[draftKey] ?? EMPTY_PROMPT_DRAFT
    const { input, attachments, references } = submitted
    // 引用和命令都以未裁剪的正文为坐标系，空白只用于判断能否发送。
    const text = submitted.tags.length || references[0]?.offset !== undefined ? input : input.trim()
    if ((!text.trim() && !attachments.length && !references.length) || blocked || attachments.some((item) => item.checking) || disabled || isSyncing || submitting || isComposingRef.current) return
    const commandSpans = submitted.tags.map(({ start, end }) => ({ start, end }))
    let control: string | undefined
    try {
      if (commandSpans.length && !isInlineCommandsAvailable()) throw new Error('当前 Gateway 不支持命令标签，请先升级')
      const count = allowsFiles ? attachments.length : 0
      assertContentReferenceCommand(text, references, commandSpans, count)
      const command = classifyInput(text, commandSpans, count)
      if (isSandbox && command.plan) throw new Error('当前沙盒会话不支持计划模式，可直接描述需求')
      if (isSandbox && (command.invalidSkill || command.skills.length)) throw new Error('当前沙盒会话不支持加载宿主技能')
      control = command.control
    } catch (cause) { setComposerError((cause as Error).message); return }
    if (attachments.length && control) {
      setComposerError(control === '/plan' && !directoryDisabled ? '请升级 Gateway 后再用 /plan 发送附件' : '独立指令不能附带附件')
      return
    }
    if (control === '/new' && onNewSession) {
      setInput('', [], [])
      fileMentions.close()
      slashCommands.close()
      onNewSession()
      return
    }

    setSubmitting(true)
    const complete = () => {
      promptDraftStore.getState().completeDraft(draftKey, submitted)
      if (activeDraftKey.current === draftKey) {
        fileMentions.close()
        slashCommands.close()
        setComposerError(null)
      }
    }
    try {
      if (control === '/plan' && onSelectSessionMode && !isRunning) {
        if (await onSelectSessionMode('plan')) complete()
      } else {
        // 本地气泡出现时即清空已转移的草稿，不等网络回执才折叠输入区。
        await onSubmit({ input: text, commandSpans, workDirectory, attachments, references, thinkingLevel: selectedThinkingLevel, onPresented: complete })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if (slashCommands.handleKeyDown(e) || fileMentions.handleKeyDown(e)) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
    }
  }

  const insertTag = (token: string, description: string) => {
    closeInputMenus()
    if (tags.length >= MAX_COMMAND_SPANS) { setComposerError(`每条消息最多 ${MAX_COMMAND_SPANS} 枚命令标签`); return }
    editorRef.current?.insertTag(token, description)
  }

  const placeholderText = disabled
    ? disabledReason || '当前状态下不可输入...'
    : isRunning
      ? '补充消息，Enter 排队发送，Shift + Enter 换行…'
      : `输入消息，/ 选择指令${allowSkills ? '、技能' : ''}${allowMcp ? '或 MCP' : ''}，@ 引用文件…`

  const accessMode = effectiveAccessMode ?? permissionMode ?? currentAgent?.accessMode ?? 'auto'
  const isFullAccess = accessMode === 'full'
  const autoAccessLabel = isSandbox ? '按需审批' : '自动访问'
  const fullAccessLabel = isSandbox ? '免审批' : '完全访问'

  const agentSelectValue = currentAgent?.id ?? defaultAgentId ?? ''
  const selectedAgent = agents.find((agent) => agent.id === agentSelectValue) ?? agents[0] ?? currentAgent
  const activeAgentLabel = selectedAgent ? formatAgentOptionLabel(selectedAgent, defaultAgentId) : '默认智能体'
  const agentSelectDisabled = disabled || isRunning || submitting || agents.length === 0

  const modelLabel = missingOrca ? (orcaLoading ? '正在读取模型…' : 'Orca 套餐不可用') : currentModel?.label ?? formatShortModelId(currentModelId)
  const thinkingLevels = currentModel ? getModelThinkingLevels(currentModel) : []
  const rememberedThinkingLevel = thinkingLevel
  const selectedThinkingLevel = currentModel
    ? rememberedThinkingLevel !== undefined && thinkingLevels.includes(rememberedThinkingLevel)
      ? rememberedThinkingLevel : getDefaultThinkingLevel(currentModel)
    : undefined

  // 与服务端保持一致：显式路径优先，其次所属项目和 Agent 默认目录；沙盒会话不绑定任何宿主目录。
  const workingDirectoryPath = isSandbox ? null : (workDirectory ?? project?.directory ?? workspace ?? null)
  const directoryAccess = sessionId ? { sessionId } : { permissionMode }
  const inputContextKey = JSON.stringify([draftKey, currentAgent?.id, workingDirectoryPath, accessMode, isSandbox])
  const inputMenusDisabled = disabled || submitting || !isGatewayHealthy
  const fileMentions = useFileMentions({
    input, editorRef, agentId: currentAgent?.id, directory: workingDirectoryPath,
    contextKey: inputContextKey, directoryAccess, disabled: inputMenusDisabled, sessionFiles: isSandbox, sessionId,
  })
  const slashCommands = useSlashCommands({
    input, tags, editorRef, agentId: currentAgent?.id, directory: workingDirectoryPath,
    contextKey: inputContextKey, directoryAccess, disabled: inputMenusDisabled,
    canStartNewSession: Boolean(onNewSession), allowPlan: !isSandbox, allowSkills, allowMcp, directMcpOnly: isSandbox,
    hasAttachments: attachments.length > 0, hasReferences: references.length > 0,
  })
  const inputMenu = slashCommands.open ? slashCommands : fileMentions
  const closeInputMenus = () => { fileMentions.close(); slashCommands.close() }
  const syncInputMenus = (value: string, start: number, end: number, spans: readonly PromptTag[]) => {
    if (slashCommands.sync(value, start, end, spans)) fileMentions.close()
    else fileMentions.sync(value, start, end, spans)
  }
  const canSyncReply = useMemo(() => {
    try { return !classifyInput(input, tags).control } catch { return false }
  }, [input, tags])
  const effectiveWorkspaceRoots = useMemo<readonly FileRootDescriptor[]>(() => {
    if (workspaceRoots && workspaceRoots.length > 0) return workspaceRoots
    if (!workingDirectoryPath) return []
    return [{ path: workingDirectoryPath, label: formatDirectoryBasename(workingDirectoryPath) ?? workingDirectoryPath }]
  }, [workspaceRoots, workingDirectoryPath])
  const gitRootPaths = useMemo(() => effectiveWorkspaceRoots.map((root) => root.path), [effectiveWorkspaceRoots])
  const gitRootPathsKey = JSON.stringify(gitRootPaths)
  const gitStatuses = useGitStatuses(
    currentAgent?.id, gitRootPaths, isGatewayHealthy && gitStatusTargetReady && !isSandbox, isRunning, directoryAccess, gitRefreshKey,
  )
  const primaryGitPath = effectiveWorkspaceRoots[0]?.path ?? workingDirectoryPath
  const gitStatus = primaryGitPath && gitStatuses ? (gitStatuses[primaryGitPath] ?? null) : null
  const gitBranchLabel = formatGitStatusLabel(primaryGitPath, gitStatus, isGatewayHealthy && Boolean(currentAgent))
  const hasMultipleWorkspaceRoots = effectiveWorkspaceRoots.length > 1
  const [branchMenuOpen, setBranchMenuOpen] = useState(false)
  const branchMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => { setBranchMenuOpen(false) }, [draftKey, gitRootPathsKey])
  useEffect(() => {
    if (!branchMenuOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      if (!branchMenuRef.current?.contains(event.target as Node)) setBranchMenuOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBranchMenuOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [branchMenuOpen])

  const selectedProject = workDirectory ? projects.find((item) => item.directory === workDirectory) : undefined
  const currentDirectoryLabel = selectedProject?.name ?? formatDirectoryBasename(workDirectory) ??
    project?.name ?? formatDirectoryBasename(workspace) ?? '默认目录'
  const directorySelectLabel = workDirectory ? currentDirectoryLabel : `${currentDirectoryLabel}（默认）`
  const selectDirectoryValue = !workDirectory ? '__default__' : selectedProject ? `project:${selectedProject.id}` : '__path__'

  const handleDirectorySelectChange = (value: string) => {
    if (value === '__pick_folder__') {
      void onPickDirectory()
    } else if (value === '__default__') {
      onWorkDirectoryChange(null)
    } else if (value.startsWith('project:')) {
      const matched = projects.find((item) => item.id === value.slice('project:'.length))
      if (matched) onWorkDirectoryChange(matched.directory, matched.id)
    }
  }

  return (
    <div
      aria-label={hasQuestion ? '回答助手提问' : '任务指令输入'}
      onDragOverCapture={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() }}
      onDropCapture={(event) => {
        const { files, items, types } = event.dataTransfer
        if (!files.length && !types.includes('Files')) return
        event.preventDefault()
        event.stopPropagation()
        if (Array.from(items ?? []).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
          setComposerError('暂不支持文件夹，请选择其中的文件')
          return
        }
        addAttachments(Array.from(files))
      }}
      className="bg-background px-4 pt-2 pb-3 shrink-0 z-10"
    >
      <div className="max-w-[780px] mx-auto w-full">
        {queueContent}
        {/* 圆角输入主卡片 */}
        <div className="@container/prompt-composer relative rounded-[24px] border border-border bg-card shadow-[var(--shadow-keiko-md)] focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/10 transition-[border-color,box-shadow] duration-200 ease-[var(--ease-keiko-out)]">
          {hasQuestion && <div className="border-b border-border">{questionContent}</div>}
          <>
            {sessionMode === 'plan' && <div role="status" className="flex items-center justify-between gap-3 border-b border-border px-4 py-2 text-xs text-muted-foreground">
              <span><span className="font-medium text-foreground">计划模式</span> · 调查并保存计划文档</span>
              <button type="button" disabled={!canSelectSessionMode || isRunning || submitting || !onSelectSessionMode}
                className="shrink-0 text-foreground hover:underline disabled:opacity-50"
                onClick={async () => {
                  if (!onSelectSessionMode || submitting) return
                  setSubmitting(true)
                  try { await onSelectSessionMode('normal') } finally { setSubmitting(false) }
                }}>退出计划模式</button>
            </div>}
            <input key={draftKey} ref={fileInput} type="file" accept={allowsFiles ? undefined : limits?.image.mimeTypes.join(',')}
              multiple className="hidden" aria-label={allowsFiles ? '选择图片或文件' : '选择图片'}
              onChange={(event) => { addAttachments(Array.from(event.target.files ?? [])); event.target.value = '' }} />
            {attachments.length > 0 && <div className="px-4 pt-3">
              <LocalMessageAttachments attachments={attachments} errors={errors} disabled={submitting}
                onRemove={(id) => updateDraft(draftKey, (current) => ({ ...current, attachments: current.attachments.filter((item) => item.id !== id) }))} />
            </div>}
            {missingOrca && !orcaLoading && <div role="alert" className="px-4 pt-2 text-xs text-destructive">未找到此套餐模型。请重新选模，或联系管理员在提供商管理中刷新 Orca 套餐。</div>}
            {composerError && <div role="alert" className="px-4 pt-2 text-xs text-destructive">{composerError}</div>}
            <FileMentionMenu menu={fileMentions} />
            <SlashCommandMenu menu={slashCommands} />
            <PromptEditor key={draftKey} editorRef={editorRef} input={input} tags={tags} onChange={setInput}
              references={references} referencesDisabled={submitting}
              label="任务指令输入" menu={inputMenu} onSelection={syncInputMenus} onBlur={closeInputMenus}
              onKeyDown={handleKeyDown} placeholder={placeholderText} disabled={disabled}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData?.files ?? [])
                if (files.length) { event.preventDefault(); addAttachments(files) }
              }}
              onComposition={(active) => {
                isComposingRef.current = active
                if (active) closeInputMenus()
              }}
            />
          </>

          {/* 卡片底部胶囊工具栏 */}
          <div className={`flex flex-wrap items-center gap-x-1.5 gap-y-2 pb-2.5 ${hasQuestion ? 'mx-3 border-t border-border/60 pt-2.5' : 'px-3 pt-1'}`}>
            {/* 左侧：+ 按钮、访问模式胶囊、智能体胶囊 */}
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-2">
              <PromptAddMenu
                agentId={currentAgent?.id}
                directory={workingDirectoryPath}
                directoryAccess={directoryAccess}
                contextKey={inputContextKey}
                disabled={disabled || submitting}
                directoryDisabled={directoryDisabled || isRunning || hasQuestion}
                isPickingDirectory={!isSandbox && isPickingDirectory}
                imagesOnly={attachmentMode === 'images'}
                attachmentHint={allowsFiles && limits ? attachmentFormatHint(limits) : undefined}
                onAddAttachments={attachmentMode !== 'off' || attachmentUnavailableReason ? () => fileInput.current?.click() : undefined}
                attachmentUnavailableReason={attachmentMode !== 'off' || attachmentUnavailableReason ? cannotAddAttachments : undefined}
                onRetryAttachmentLimits={limitInfo && !limits ? () => { setComposerError(null); setLimitsAttempt((attempt) => attempt + 1) } : undefined}
                onSelectSkill={allowSkills ? (name, description) => insertTag(`/skill:${name}`, description) : undefined}
                onSelectMcp={allowMcp ? (id, description) => insertTag(`/mcp:${id}`, description) : undefined}
                directMcpOnly={isSandbox}
                onPickDirectory={!isSandbox ? onPickDirectory : undefined}
                onSaveProject={!isSandbox && workDirectory ? onSaveProject : undefined}
              />

              {/* 沙盒内这项只控制现有工具的审批，不授权宿主资源。 */}
              {(!isSandbox || allowMcp) && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <div className="relative inline-flex min-w-0 max-w-full items-center">
                      <Shield className={`h-3.5 w-3.5 absolute left-2.5 pointer-events-none ${isFullAccess ? 'text-destructive' : 'text-foreground/80'}`} />
                      <select
                        aria-label={isSandbox ? '选择沙盒工具审批策略' : '选择权限策略'}
                        value={permissionMode ?? 'inherit'}
                        disabled={!canSelectPermissionMode || !currentAgent || !onSelectPermissionMode}
                        onChange={(event) => {
                          const value = event.target.value
                          if (value === 'inherit') void onSelectPermissionMode?.(null)
                          else if (value === 'auto' || value === 'full') void onSelectPermissionMode?.(value)
                        }}
                        className={`h-7 min-w-0 max-w-full truncate appearance-none rounded-full border pl-7 pr-6 text-[12px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 cursor-pointer transition-[border-color,background-color,color] duration-150 disabled:opacity-50 disabled:cursor-not-allowed ${
                          isFullAccess
                            ? 'border-destructive/35 bg-destructive-muted text-destructive hover:border-destructive/50'
                            : 'border-border bg-secondary/60 text-foreground/85 hover:border-border-strong hover:bg-secondary'
                        }`}
                      >
                        <option
                          value="inherit"
                          disabled={!allowFullAccess && currentAgent?.accessMode === 'full'}
                        >
                          跟随智能体（{permissionMode == null && effectiveAccessMode ? '本次' : ''}{
                            (permissionMode == null ? accessMode : currentAgent?.accessMode) === 'full'
                              ? (allowFullAccess ? fullAccessLabel : `${fullAccessLabel}・无权限`)
                              : autoAccessLabel
                          }）
                        </option>
                        <option value="auto">{autoAccessLabel}</option>
                        <option value="full" disabled={!allowFullAccess}>
                          {allowFullAccess ? fullAccessLabel : `${fullAccessLabel}（无权限）`}
                        </option>
                      </select>
                      <ChevronDown className="h-3 w-3 absolute right-2 pointer-events-none opacity-60" />
                    </div>
                  </TooltipTrigger>
                  <TooltipContent className="text-xs">
                    {isSandbox ? '只调整已启用工具的审批方式，不开放宿主目录、终端或其他工具。'
                      : isFullAccess
                        ? '完全访问：已启用且未禁用的工具自动授权；保存后尚未开始执行的工具操作立即生效'
                        : '自动访问：按策略请求审批；保存后尚未开始执行的工具操作立即生效'}
                  </TooltipContent>
                </Tooltip>
              )}

              {/* 独立渲染选中项，避免原生选择框按最长选项占宽，同时保留系统菜单。 */}
              <div
                title={activeAgentLabel}
                className={`relative inline-flex h-7 min-w-0 max-w-44 items-center gap-1 rounded-full border border-border bg-secondary/60 pl-2.5 pr-2 text-[12px] font-medium text-foreground/85 transition-[border-color,background-color] duration-150 focus-within:ring-2 focus-within:ring-ring/30 ${
                  agentSelectDisabled ? 'opacity-50' : 'hover:border-border-strong hover:bg-secondary'
                }`}
              >
                <Bot aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span aria-hidden="true" className="min-w-0 truncate">{activeAgentLabel}</span>
                <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                <select
                  aria-label="选择负责的智能体"
                  value={agents.length === 0 ? '' : agentSelectValue}
                  disabled={agentSelectDisabled}
                  onChange={(event) => onSelectAgent?.(event.target.value)}
                  className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:pointer-events-none"
                >
                  {agents.length === 0 ? (
                    <option value="">{activeAgentLabel}</option>
                  ) : (
                    agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {formatAgentOptionLabel(agent, defaultAgentId)}
                      </option>
                    ))
                  )}
                </select>
              </div>
              {hasQuestion && sessionMode === 'plan' && <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-secondary/60 px-2.5 text-xs text-muted-foreground">
                <ClipboardList aria-hidden="true" className="h-3.5 w-3.5" />计划模式
              </span>}
            </div>

            {/* 较宽卡片优先为右侧保留一行，窄卡片按控件的实际占宽换行。 */}
            <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-2 @sm/prompt-composer:flex-nowrap @xl/prompt-composer:grow @xl/prompt-composer:basis-64">
              <PromptModelMenu
                contextKey={`${draftKey}:${currentAgent?.id}`}
                models={availableModels}
                onOpen={onOpenModelMenu}
                loading={orcaLoading}
                currentModelId={currentModelId}
                modelLabel={modelLabel}
                providerName={currentModel?.providerName}
                thinkingLevels={thinkingLevels}
                thinkingLevel={selectedThinkingLevel}
                disabled={disabled || !canSelectModelSettings || submitting}
                onSelectModel={onSelectModel}
                onSelectThinkingLevel={(level) => { void onSelectThinkingLevel?.(level) }}
              />
              {canSyncReply && replyControl}
              {/* 圆形发送或停止按钮 */}
              {(isRunning || hasQuestion) && onCancelRun && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="中止任务"
                      onClick={onCancelRun}
                      className={`size-8 shrink-0 rounded-full flex items-center justify-center shadow-[var(--shadow-keiko-sm)] transition-[transform,opacity,background-color] duration-150 ease-[var(--ease-keiko-spring)] hover:scale-105 hover:opacity-90 active:scale-95 motion-reduce:transform-none cursor-pointer ${hasQuestion ? 'bg-destructive text-destructive-foreground' : 'bg-primary text-primary-foreground'}`}
                    >
                      <Square className="h-3 w-3 fill-current" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>中止当前运行任务</TooltipContent>
                </Tooltip>
              )}
              <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={isRunning ? '排队发送' : '发送消息'}
                      onClick={() => void handleSubmit()}
                      disabled={(!input.trim() && !attachments.length && !references.length) || blocked || disabled || isSyncing || submitting}
                      className="size-8 shrink-0 rounded-full bg-primary text-primary-foreground shadow-[var(--shadow-keiko-sm)] hover:scale-105 hover:opacity-90 active:scale-95 disabled:scale-100 disabled:bg-accent disabled:text-muted-foreground/60 disabled:shadow-none flex items-center justify-center transition-[transform,background-color,color,opacity,box-shadow] duration-150 ease-[var(--ease-keiko-spring)] motion-reduce:transform-none cursor-pointer disabled:cursor-default"
                    >
                      {submitting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ArrowUp className="h-4 w-4 stroke-[2.25]" />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{isRunning ? 'Enter 排队发送，Shift + Enter 换行' : 'Enter 发送，Shift + Enter 换行'}</TooltipContent>
                </Tooltip>
            </div>
          </div>
        </div>

        {/* 禁用原因提示 */}
        {disabled && disabledReason && (
          <div className="mt-1.5 px-2 text-[11px] text-destructive">
            {disabledReason}
          </div>
        )}

        {/* 卡片下方状态底栏 */}
        <div className="mt-2 px-1 flex items-center justify-between gap-3 text-xs text-muted-foreground select-none">
          {/* 左侧按项目/目录、工作位置、Git 分支排列；沙盒模式仅展示独立隔离状态。 */}
          {isSandbox ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex h-7 items-center gap-1.5 px-1 text-muted-foreground" title="脚本在断网环境中执行，仅可读取当前会话的文件">
                <Box className="h-4 w-4 shrink-0" aria-hidden="true" />沙盒
              </span>
              {!isGatewayHealthy && (
                <button
                  type="button"
                  onClick={onRetryHealthCheck}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-destructive hover:bg-destructive/5"
                  title="服务未连接，点击重试"
                >
                  <Laptop className="h-4 w-4 shrink-0" />
                  <span>未连接</span>
                </button>
              )}
            </div>
          ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {/* 项目/工作目录选择器：按当前名称占位，避免长选项撑大项间距。 */}
            <div title={workingDirectoryPath ?? undefined} className="relative -ml-1.5 inline-flex h-7 min-w-0 max-w-[174px] items-center gap-2 rounded-md px-1.5 transition-colors hover:text-foreground focus-within:text-foreground focus-within:ring-2 focus-within:ring-ring/30">
              <FolderOpen className="h-4 w-4 shrink-0" />
              <span className="truncate" aria-hidden="true">{directorySelectLabel}</span>
              <select
                aria-label="选择工作目录或项目"
                value={selectDirectoryValue}
                disabled={directoryDisabled || disabled || isRunning || submitting}
                onChange={(event) => handleDirectorySelectChange(event.target.value)}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
              >
                <option value="__default__">
                  {project?.name ?? formatDirectoryBasename(workspace) ?? '默认目录'}（默认）
                </option>
                {workDirectory && !selectedProject && (
                  <option value="__path__">{currentDirectoryLabel}</option>
                )}
                {projects.map((item) => (
                  <option key={item.id} value={`project:${item.id}`}>
                    {item.name}
                  </option>
                ))}
                <option value="__pick_folder__">选择本地文件夹...</option>
              </select>
            </div>

            {/* 已连接的项目使用工作位置菜单；连接失效时提供重连入口。 */}
            {isGatewayHealthy && worktreeControl ? worktreeControl : (
              <button
                type="button"
                onClick={!isGatewayHealthy ? onRetryHealthCheck : undefined}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 whitespace-nowrap transition-colors ${
                  isGatewayHealthy
                    ? 'text-muted-foreground cursor-default'
                    : 'text-destructive hover:bg-destructive/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30'
                }`}
                title={isGatewayHealthy ? '本地 Gateway 服务已连接' : '服务未连接，点击重试'}
              >
                <Laptop className="h-4 w-4 shrink-0" />
                <span>{isGatewayHealthy ? '本地' : '未连接'}</span>
              </button>
            )}

            {/* 当前工作目录（或多文件夹项目）的只读 Git 分支状态 */}
            {hasMultipleWorkspaceRoots ? (
              <div ref={branchMenuRef} className="relative min-w-0">
                <button
                  type="button"
                  aria-expanded={branchMenuOpen}
                  aria-haspopup="menu"
                  title={`${gitBranchLabel}（共 ${effectiveWorkspaceRoots.length} 个项目文件夹，点击查看全部分支）`}
                  aria-label={`Git 分支：${gitBranchLabel}，共 ${effectiveWorkspaceRoots.length} 个项目文件夹`}
                  onClick={() => setBranchMenuOpen((open) => !open)}
                  className="inline-flex h-7 max-w-[240px] min-w-0 items-center gap-1.5 rounded-lg px-2 text-muted-foreground transition-colors hover:bg-secondary/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                >
                  <GitBranch className="h-4 w-4 shrink-0" />
                  <span className="truncate">{gitBranchLabel}</span>
                  <Badge variant="default" className="shrink-0 px-1.5 py-0 font-mono text-[10px] tabular-nums">
                    +{effectiveWorkspaceRoots.length - 1}
                  </Badge>
                  <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${branchMenuOpen ? 'rotate-180' : ''}`} />
                </button>
                {branchMenuOpen && (
                  <div
                    role="menu"
                    aria-label="项目文件夹 Git 分支列表"
                    className="absolute bottom-9 left-0 z-30 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-[var(--shadow-keiko-lg)]"
                  >
                    <div className="mb-1 flex items-center justify-between px-2 py-1 text-[11px] text-muted-foreground">
                      <span className="font-medium text-foreground">项目文件夹分支</span>
                      {onFocusGitRoot && <span>点击查看变更</span>}
                    </div>
                    <div className="max-h-64 space-y-0.5 overflow-y-auto">
                      {effectiveWorkspaceRoots.map((root) => {
                        const status = gitStatuses?.[root.path] ?? null
                        const statusText = formatGitStatusLabel(root.path, status, isGatewayHealthy && Boolean(currentAgent))
                        const isRepo = status?.status === 'branch' || status?.status === 'detached'
                        const label = root.qualifier ?? root.label
                        return (
                          <button
                            key={root.path}
                            type="button"
                            role="menuitem"
                            title={`${root.path} · ${statusText}`}
                            onClick={() => {
                              setBranchMenuOpen(false)
                              onFocusGitRoot?.(root.path)
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent/70 focus-visible:bg-accent/70 focus-visible:outline-none"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  aria-hidden="true"
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${isRepo ? 'bg-primary' : 'bg-muted-foreground/50'}`}
                                />
                                <span className="truncate text-[12px] font-medium text-foreground">{label}</span>
                                {root.badge && (
                                  <Badge variant="outline" className="shrink-0 px-1 py-0 text-[10px]">{root.badge}</Badge>
                                )}
                              </div>
                              <div className="truncate pl-3 font-mono text-[11px] text-muted-foreground">{statusText}</div>
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div
                className="inline-flex h-7 min-w-0 max-w-[200px] items-center gap-1.5 px-1 text-muted-foreground"
                title={gitBranchLabel}
                aria-label={`Git 分支：${gitBranchLabel}`}
              >
                <GitBranch className="h-4 w-4 shrink-0" />
                <span className="truncate">{gitBranchLabel}</span>
              </div>
            )}
          </div>
          )}

          {/* 右侧：首 token 平均与平均速度指标位 */}
          <div className="hidden sm:flex items-center gap-3 shrink-0 text-muted-foreground/85" title="统计基于本会话最近 20 次有效的成功模型请求，跨模型统计">
            <span>
              首 token 平均 {performance?.averageFirstTokenMs == null ? '--' : `${(performance.averageFirstTokenMs / 1000).toFixed(1)}s`}
            </span>
            <span>
              平均速度 {performance?.tokensPerSecond == null ? '--' : `${Math.round(performance.tokensPerSecond)} token/s`}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
