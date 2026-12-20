import { getModelThinkingLevels, getDefaultThinkingLevel, parsePlanCommand, assertContentReferenceCommand, canSyncWebReply, type ContentReference, type SessionMode, type ThinkingLevel } from '@keiko/protocol/domain'
import { ContentReferenceCards } from './ContentReferences.js'
import { PromptModelMenu } from './PromptModelMenu.js'
import { appStore } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'
import { EMPTY_PROMPT_DRAFT, promptDraftStore } from '../../models/conversation/prompt-draft-store.js'
import React, { useState, useRef, useEffect, useMemo } from 'react'
import type { CHAT_IMAGE_LIMITS } from '@keiko/protocol/domain'
import type { GitStatus } from '@keiko/protocol/gateway'
import type { DraftImage, ImageProgress } from '../../models/conversation/chat-images.js'
import { createUuid } from '../../ui/uuid.js'
import { gatewayClient } from '../../models/gateway/api.js'
import {
  ArrowUp,
  Bot,
  ChevronDown,
  ClipboardList,
  FolderOpen,
  GitBranch,
  Laptop,
  Loader2,
  Shield,
  Square,
  X,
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
import { Attachment, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentGroup, AttachmentMedia, AttachmentTitle } from '../../ui/attachment.js'
import type { AttachmentState } from '../../ui/attachment.js'
import { Badge } from '../../ui/badge.js'
import { ImagePreview } from '../../ui/ImagePreview.js'
import { Textarea } from '../../ui/textarea.js'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip.js'

export interface AvailableModelOption {
  /** 复合模型 ID，格式为 providerId/modelId */
  compositeId: string
  /** 显示名称 */
  label: string
  providerName: string
  supportsImages?: boolean
  /** 服务端模型配置决定可选等级与默认值。 */
  capabilities: string[]
  thinkingLevels?: ThinkingLevel[]
  defaultThinkingLevel?: ThinkingLevel
}

interface PromptComposerProps {
  draftKey: string
  /** 选中文本添加引用后，由页面恢复同一个输入框的焦点。 */
  inputRef?: React.RefObject<HTMLTextAreaElement | null>
  /** 在原输入卡片内展示答题正文；普通草稿独立保留，权限仍可运行中切换。 */
  questionContent?: React.ReactNode
  queueContent?: React.ReactNode
  replyControl?: React.ReactNode
  directoryDisabled?: boolean
  supportsImages?: boolean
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
  /** 外部 Git 写操作完成后递增，用于刷新分支显示。 */
  gitRefreshKey?: number
  isPickingDirectory?: boolean
  onWorkDirectoryChange: (path: string | null, projectId?: string) => void
  onPickDirectory: () => Promise<void>
  onSaveProject?: () => void
  onSubmit: (text: string, workDirectory: string | null, images?: readonly DraftImage[], onProgress?: ImageProgress, onSessionCreated?: (id: string) => void, thinkingLevel?: ThinkingLevel, references?: readonly ContentReference[]) => Promise<boolean>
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
  supportsImages = false,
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
  const { input, images, references } = draft
  const setInput = (value: React.SetStateAction<string>) => updateDraft(draftKey, (current) => ({
    ...current, input: typeof value === 'function' ? value(current.input) : value,
  }))
  const [imageError, setImageError] = useState<string | null>(null)
  const [imageLimits, setImageLimits] = useState<typeof CHAT_IMAGE_LIMITS | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const activeDraftKey = useRef(draftKey)
  activeDraftKey.current = draftKey
  useEffect(() => { setImageError(null) }, [draftKey])
  useEffect(() => {
    if (!supportsImages || !isGatewayHealthy) { setImageLimits(null); return }
    const controller = new AbortController()
    void gatewayClient.getImageLimits(controller.signal).then((limits) => {
      if (!controller.signal.aborted) setImageLimits(limits)
    }).catch(() => { if (!controller.signal.aborted) setImageError('图片上传限制加载失败，请检查 Gateway 连接') })
    return () => controller.abort()
  }, [supportsImages, isGatewayHealthy])
  const addImages = (files: readonly File[]) => {
    if (disabled || submitting || !supportsImages || !imageLimits) return
    if (modelSupportsImages === false) { setImageError('当前模型不支持图片，请选择支持视觉的模型'); return }
    const previous = promptDraftStore.getState().drafts[draftKey]?.images ?? []
    if (previous.length + files.length > imageLimits.maxCount) { setImageError(`每条消息最多添加 ${imageLimits.maxCount} 张图片`); return }
    if (files.some((file) => !(imageLimits.mimeTypes as readonly string[]).includes(file.type) || !file.size || file.size > imageLimits.maxFileBytes)) {
      setImageError('请选择不超过 10 MiB 的 PNG、JPEG 或 WebP 静态图片'); return
    }
    if ([...previous.map((image) => image.file), ...files].reduce((sum, file) => sum + file.size, 0) > imageLimits.maxTotalBytes) {
      setImageError('每条消息的图片合计不能超过 20 MiB'); return
    }
    const next = [...previous, ...files.map((file) => ({ id: createUuid(), file, previewUrl: URL.createObjectURL(file), status: 'pending' as const }))]
    updateDraft(draftKey, (current) => ({ ...current, images: next }))
    setImageError(null)
  }
  const [submitting, setSubmitting] = useState(false)
  const isComposingRef = useRef(false)
  const localTextareaRef = useRef<HTMLTextAreaElement>(null)
  const textareaRef = inputRef ?? localTextareaRef
  useEffect(() => { isComposingRef.current = false }, [draftKey, hasQuestion])

  const handleSubmit = async () => {
    const submitted = promptDraftStore.getState().drafts[draftKey] ?? EMPTY_PROMPT_DRAFT
    const { input, images, references } = submitted
    const trimmed = input.trim()
    if ((!trimmed && !images.length && !references.length) || (images.length && modelSupportsImages === false) || disabled || isSyncing || submitting || isComposingRef.current) {
      return
    }

    try { assertContentReferenceCommand(trimmed, references) }
    catch (cause) { setImageError((cause as Error).message); return }
    if (images.length && (trimmed === '/new' || trimmed === '/compact' || parsePlanCommand(trimmed) === '')) {
      setImageError('独立指令不能附带图片；计划模式可在填写需求后附图')
      return
    }
    if (trimmed === '/new' && onNewSession) {
      setInput('')
      fileMentions.close()
      slashCommands.close()
      onNewSession()
      return
    }

    setSubmitting(true)
    let submittedKey = draftKey
    const updateImage: ImageProgress = (id, patch) => promptDraftStore.getState().patchImage(submittedKey, id, patch)
    try {
      const accepted = parsePlanCommand(trimmed) === '' && onSelectSessionMode && !isRunning
        ? await onSelectSessionMode('plan')
        : await onSubmit(trimmed, workDirectory, images, updateImage, (id) => {
          const sessionKey = `session:${id}`
          promptDraftStore.getState().moveDraft(submittedKey, sessionKey)
          submittedKey = sessionKey
        }, selectedThinkingLevel, references)
      if (!accepted) return
      promptDraftStore.getState().completeDraft(submittedKey, submitted)
      if (activeDraftKey.current === submittedKey) {
        fileMentions.close()
        slashCommands.close()
        setImageError(null)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
      return
    }
    if (slashCommands.handleKeyDown(e) || fileMentions.handleKeyDown(e)) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
    }
  }

  /** 菜单选择后恢复输入焦点与末尾光标，方便继续填写任务。 */
  const focusInputEnd = () => {
    fileMentions.close()
    slashCommands.close()
    requestAnimationFrame(() => {
      const textarea = textareaRef.current
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })
  }

  /** 显式技能命令必须位于消息开头；切换技能时替换旧前缀并保留任务正文。 */
  const handleSelectSkill = (name: string) => {
    setInput((value) => `/skill:${name} ${value.replace(/^\s*\/skill:\S+\s*/, '')}`)
    focusInputEnd()
  }

  /** MCP 选择作为用户消息中的使用提示，实际发现、调用与审批仍由 Runtime 执行。 */
  const handleSelectMcp = (serverId: string) => {
    setInput((value) => value.trim()
      ? `${value.trimEnd()}\n\n请使用 MCP 服务 ${serverId} 协助完成任务。`
      : `请使用 MCP 服务 ${serverId} 完成以下任务：\n`)
    focusInputEnd()
  }

  // 自动根据输入内容调整高度（最高 180px）
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto'
      const newHeight = Math.min(textareaRef.current.scrollHeight, 180)
      textareaRef.current.style.height = `${Math.max(newHeight, 64)}px`
    }
  }, [input, hasQuestion, textareaRef])

  const placeholderText = disabled
    ? disabledReason || '当前状态下不可输入...'
    : isRunning
      ? '补充消息，Enter 排队发送，Shift + Enter 换行…'
      : '输入消息，/ 选择指令、技能或 MCP，@ 引用文件…'

  const accessMode = effectiveAccessMode ?? permissionMode ?? currentAgent?.accessMode ?? 'auto'
  const isFullAccess = accessMode === 'full'

  const activeAgentLabel = currentAgent
    ? currentAgent.id === defaultAgentId && !currentAgent.name
      ? '默认智能体'
      : currentAgent.name || currentAgent.id
    : '默认智能体'

  const currentModelId = modelId ?? currentAgent?.modelId ?? ''
  const currentModel = availableModels.find((model) => model.compositeId === currentModelId)
  const modelLabel = currentModel?.label ?? formatShortModelId(currentModelId)
  const thinkingLevels = currentModel ? getModelThinkingLevels(currentModel) : []
  const rememberedThinkingLevel = thinkingLevel
  const selectedThinkingLevel = currentModel
    ? rememberedThinkingLevel !== undefined && thinkingLevels.includes(rememberedThinkingLevel)
      ? rememberedThinkingLevel : getDefaultThinkingLevel(currentModel)
    : undefined

  // 与服务端保持一致：显式路径优先，其次所属项目和 Agent 默认目录。
  const workingDirectoryPath = workDirectory ?? project?.directory ?? workspace ?? null
  const directoryAccess = sessionId ? { sessionId } : { permissionMode }
  const inputContextKey = JSON.stringify([draftKey, currentAgent?.id, workingDirectoryPath, accessMode])
  const inputMenusDisabled = disabled || submitting || !isGatewayHealthy
  const fileMentions = useFileMentions({
    input, setInput, textareaRef, agentId: currentAgent?.id, directory: workingDirectoryPath,
    contextKey: inputContextKey, directoryAccess, disabled: inputMenusDisabled,
  })
  const slashCommands = useSlashCommands({
    input, setInput, textareaRef, agentId: currentAgent?.id, directory: workingDirectoryPath,
    contextKey: inputContextKey, directoryAccess, disabled: inputMenusDisabled,
    canStartNewSession: Boolean(onNewSession), hasImages: images.length > 0,
  })
  const inputMenu = slashCommands.open ? slashCommands : fileMentions
  const closeInputMenus = () => { fileMentions.close(); slashCommands.close() }
  const syncInputMenus = (textarea: HTMLTextAreaElement) => {
    if (isComposingRef.current) return
    fileMentions.sync(textarea.value, textarea.selectionStart, textarea.selectionEnd)
    slashCommands.sync(textarea.value, textarea.selectionStart, textarea.selectionEnd)
  }
  const effectiveWorkspaceRoots = useMemo<readonly FileRootDescriptor[]>(() => {
    if (workspaceRoots && workspaceRoots.length > 0) return workspaceRoots
    if (!workingDirectoryPath) return []
    return [{ path: workingDirectoryPath, label: formatDirectoryBasename(workingDirectoryPath) ?? workingDirectoryPath }]
  }, [workspaceRoots, workingDirectoryPath])
  const gitRootPaths = useMemo(() => effectiveWorkspaceRoots.map((root) => root.path), [effectiveWorkspaceRoots])
  const gitRootPathsKey = JSON.stringify(gitRootPaths)
  const gitStatuses = useGitStatuses(currentAgent?.id, gitRootPaths, isGatewayHealthy, isRunning, directoryAccess, gitRefreshKey)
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
      onDragOver={(event) => { if (supportsImages && event.dataTransfer.types.includes('Files')) event.preventDefault() }}
      onDrop={(event) => {
        if (!supportsImages || !event.dataTransfer.files.length) return
        event.preventDefault()
        addImages(Array.from(event.dataTransfer.files))
      }}
      className="bg-background px-4 pt-2 pb-3 shrink-0 z-10"
    >
      <div className="max-w-[780px] mx-auto w-full">
        {queueContent}
        {/* 圆角输入主卡片 */}
        <div className="relative rounded-[24px] border border-border bg-card shadow-[var(--shadow-keiko-md)] focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/10 transition-[border-color,box-shadow] duration-200 ease-[var(--ease-keiko-out)]">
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
            <input ref={fileInput} type="file" accept={imageLimits?.mimeTypes.join(',')} multiple className="hidden" aria-label="选择图片"
              onChange={(event) => { addImages(Array.from(event.target.files ?? [])); event.target.value = '' }} />
            {images.length > 0 && <AttachmentGroup className="px-4 pt-3">
              {images.map((image) => {
                const state: AttachmentState = image.status === 'uploading' ? 'uploading'
                  : image.status === 'uploaded' ? 'done'
                  : image.status === 'error' ? 'error' : 'idle'
                return <Attachment key={image.id} state={state} orientation="vertical" className="w-28">
                  <AttachmentMedia variant="image" className="h-20 w-full bg-muted/40">
                    <ImagePreview src={image.previewUrl} fileName={image.file.name} className="h-20 w-full rounded-md object-cover" />
                    {image.status === 'uploading' && <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/60">
                      <Loader2 className="h-4 w-4 animate-spin text-foreground" />
                    </div>}
                  </AttachmentMedia>
                  <AttachmentActions className="absolute -right-1.5 -top-1.5 z-10">
                    <button type="button" aria-label={`移除图片 ${image.file.name}`} disabled={submitting}
                      className="flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-xs transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      onClick={() => updateDraft(draftKey, (current) => ({ ...current, images: current.images.filter((item) => item.id !== image.id) }))}>
                      <X className="h-3 w-3" />
                    </button>
                  </AttachmentActions>
                  <AttachmentContent>
                    <AttachmentTitle title={image.file.name}>{image.file.name}</AttachmentTitle>
                    <AttachmentDescription role="status" tone={image.status === 'error' ? 'error' : 'muted'}>
                      {image.status === 'uploading' ? '上传中…' : image.status === 'uploaded' ? '已上传' : image.status === 'error' ? '上传失败，发送可重试' : '待发送'}
                    </AttachmentDescription>
                    {image.error && <AttachmentDescription role="alert" tone="error">{image.error}</AttachmentDescription>}
                  </AttachmentContent>
                </Attachment>
              })}
            </AttachmentGroup>}
            {(imageError || (images.length > 0 && modelSupportsImages === false)) && <div role="alert" className="px-4 pt-2 text-xs text-destructive">{images.length > 0 && modelSupportsImages === false ? '当前模型不支持图片，请选择支持视觉的模型' : imageError}</div>}
            {references.length > 0 && <div className="mx-4 mt-3 border-b border-border pb-3">
              <ContentReferenceCards references={references} disabled={disabled || submitting}
                onRemove={(id) => updateDraft(draftKey, (current) => ({ ...current,
                  references: current.references.filter((reference) => reference.id !== id) }))} />
            </div>}
            <FileMentionMenu menu={fileMentions} />
            <SlashCommandMenu menu={slashCommands} />
            <Textarea
              ref={textareaRef}
              value={input}
              onChange={(event) => {
                setInput(event.target.value)
                syncInputMenus(event.target)
              }}
              onSelect={(event) => syncInputMenus(event.currentTarget)}
              onBlur={closeInputMenus}
              aria-expanded={inputMenu.open}
              aria-controls={inputMenu.open ? inputMenu.listId : undefined}
              aria-activedescendant={inputMenu.open && inputMenu.activeEntry ? `${inputMenu.listId}-${inputMenu.activeIndex}` : undefined}
              aria-autocomplete="list"
              onKeyDown={handleKeyDown}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.items).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => file !== null)
                if (supportsImages && files.length) { event.preventDefault(); addImages(files) }
              }}
              onCompositionStart={() => {
                isComposingRef.current = true
                closeInputMenus()
              }}
              onCompositionEnd={(event) => {
                isComposingRef.current = false
                syncInputMenus(event.currentTarget)
              }}
              placeholder={placeholderText}
              disabled={disabled}
              rows={2}
              className="border-0 bg-transparent shadow-none resize-none px-4 pt-3.5 pb-2 text-[14px] leading-relaxed text-foreground placeholder:text-muted-foreground/80 focus-visible:ring-0 focus-visible:ring-offset-0 max-h-[180px]"
            />
          </>

          {/* 卡片底部胶囊工具栏 */}
          <div className={`flex flex-wrap items-center justify-between gap-2 pb-2.5 ${hasQuestion ? 'mx-3 border-t border-border/60 pt-2.5' : 'px-3 pt-1'}`}>
            {/* 左侧：+ 按钮、访问模式胶囊、智能体胶囊 */}
            <div className="flex items-center gap-2 flex-wrap">
              {/* 按当前目录选择技能、MCP 或文件夹 */}
              <PromptAddMenu
                agentId={currentAgent?.id}
                directory={workingDirectoryPath}
                directoryAccess={directoryAccess}
                contextKey={inputContextKey}
                disabled={disabled || submitting}
                directoryDisabled={directoryDisabled || isRunning || hasQuestion}
                isPickingDirectory={isPickingDirectory}
                onAddImages={supportsImages && imageLimits ? () => fileInput.current?.click() : undefined}
                onSelectSkill={handleSelectSkill}
                onSelectMcp={handleSelectMcp}
                onPickDirectory={onPickDirectory}
                onSaveProject={workDirectory ? onSaveProject : undefined}
              />

              {/* 访问模式胶囊 */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className="relative inline-flex items-center">
                    <Shield className={`h-3.5 w-3.5 absolute left-2.5 pointer-events-none ${isFullAccess ? 'text-destructive' : 'text-foreground/80'}`} />
                    <select
                      aria-label="选择权限策略"
                      value={permissionMode ?? 'inherit'}
                      disabled={!canSelectPermissionMode || !currentAgent || !onSelectPermissionMode}
                      onChange={(event) => {
                        const value = event.target.value
                        if (value === 'inherit') void onSelectPermissionMode?.(null)
                        else if (value === 'auto' || value === 'full') void onSelectPermissionMode?.(value)
                      }}
                      className={`h-7 appearance-none rounded-full border pl-7 pr-6 text-[12px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 cursor-pointer transition-[border-color,background-color,color] duration-150 disabled:opacity-50 disabled:cursor-not-allowed ${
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
                            ? (allowFullAccess ? '完全访问' : '完全访问・无权限')
                            : '自动访问'
                        }）
                      </option>
                      <option value="auto">自动访问</option>
                      <option value="full" disabled={!allowFullAccess}>
                        {allowFullAccess ? '完全访问' : '完全访问（无权限）'}
                      </option>
                    </select>
                    <ChevronDown className="h-3 w-3 absolute right-2 pointer-events-none opacity-60" />
                  </div>
                </TooltipTrigger>
                <TooltipContent className="text-xs">
                  {isFullAccess
                    ? '完全访问：已启用且未禁用的工具自动授权；保存后尚未开始执行的工具操作立即生效'
                    : '自动访问：按策略请求审批；保存后尚未开始执行的工具操作立即生效'}
                </TooltipContent>
              </Tooltip>

              {/* 智能体选择胶囊 */}
              <div className="relative inline-flex items-center">
                <Bot className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 pointer-events-none" />
                <select
                  aria-label="选择负责的智能体"
                  value={currentAgent?.id ?? defaultAgentId ?? ''}
                  disabled={disabled || isRunning || submitting || agents.length === 0}
                  onChange={(event) => onSelectAgent?.(event.target.value)}
                  className="h-7 appearance-none rounded-full border border-border bg-secondary/60 hover:border-border-strong hover:bg-secondary pl-7 pr-6 text-[12px] font-medium text-foreground/85 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 cursor-pointer transition-[border-color,background-color] duration-150 disabled:opacity-50"
                >
                  {agents.length === 0 ? (
                    <option value="">{activeAgentLabel}</option>
                  ) : (
                    agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name || (agent.id === defaultAgentId ? '默认智能体' : agent.id)}
                      </option>
                    ))
                  )}
                </select>
                <ChevronDown className="h-3 w-3 text-muted-foreground absolute right-2 pointer-events-none" />
              </div>
              {hasQuestion && sessionMode === 'plan' && <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-secondary/60 px-2.5 text-xs text-muted-foreground">
                <ClipboardList aria-hidden="true" className="h-3.5 w-3.5" />计划模式
              </span>}
            </div>

            {/* 右侧：模型选择胶囊与圆形发送按钮 */}
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              <PromptModelMenu
                contextKey={`${draftKey}:${currentAgent?.id}`}
                models={availableModels}
                currentModelId={currentModelId}
                modelLabel={modelLabel}
                providerName={currentModel?.providerName}
                thinkingLevels={thinkingLevels}
                thinkingLevel={selectedThinkingLevel}
                disabled={disabled || !canSelectModelSettings || submitting}
                onSelectModel={onSelectModel}
                onSelectThinkingLevel={(level) => { void onSelectThinkingLevel?.(level) }}
              />
              {canSyncWebReply(input) && replyControl}
              {/* 圆形发送或停止按钮 */}
              {(isRunning || hasQuestion) && onCancelRun && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="中止任务"
                      onClick={onCancelRun}
                      className={`h-8 w-8 rounded-full flex items-center justify-center shadow-[var(--shadow-keiko-sm)] transition-[transform,opacity,background-color] duration-150 ease-[var(--ease-keiko-spring)] hover:scale-105 hover:opacity-90 active:scale-95 motion-reduce:transform-none cursor-pointer ${hasQuestion ? 'bg-destructive text-destructive-foreground' : 'bg-primary text-primary-foreground'}`}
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
                      disabled={(!input.trim() && !images.length && !references.length) || (images.length > 0 && modelSupportsImages === false) || disabled || isSyncing || submitting}
                      className="h-8 w-8 rounded-full bg-primary text-primary-foreground shadow-[var(--shadow-keiko-sm)] hover:scale-105 hover:opacity-90 active:scale-95 disabled:scale-100 disabled:bg-accent disabled:text-muted-foreground/60 disabled:shadow-none flex items-center justify-center transition-[transform,background-color,color,opacity,box-shadow] duration-150 ease-[var(--ease-keiko-spring)] motion-reduce:transform-none cursor-pointer disabled:cursor-default"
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
          {/* 左侧按项目/目录、工作位置、Git 分支排列。 */}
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

          {/* 右侧：首 token 平均与平均速度指标位 */}
          <div className="hidden sm:flex items-center gap-3 shrink-0 text-muted-foreground/85" title="统计仅覆盖近期可用的成功模型请求">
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
