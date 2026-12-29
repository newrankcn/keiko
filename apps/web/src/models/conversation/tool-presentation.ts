import type { ConversationToolView } from '@keiko/protocol/gateway'

type ToolIcon = 'file' | 'edit' | 'search' | 'folder' | 'terminal' | 'plan' | 'web' | 'tool' | 'skill'

/** 工具展示只读取真实调用名、参数和状态；不从脚本源码猜测子调用或成功结果。 */
interface ToolKind {
  category: string
  running: string
  completed: string
  targetKey: string
  icon: ToolIcon
}

const TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
  codemode: { category: '脚本编排', running: '执行脚本', completed: '脚本', targetKey: '', icon: 'terminal' },
  sandbox_python: { category: '沙盒计算', running: '运行 Python 脚本', completed: '运行 Python 脚本', targetKey: '', icon: 'terminal' },
  sandbox_files: { category: '沙盒文件', running: '查看会话文件', completed: '查看会话文件', targetKey: '', icon: 'folder' },
  todowrite: { category: '任务规划', running: '更新任务规划', completed: '更新任务规划', targetKey: '', icon: 'plan' },
  todoread: { category: '任务读取', running: '读取任务规划', completed: '读取任务规划', targetKey: '', icon: 'plan' },
  plan_list: { category: '计划列表', running: '查询计划文档', completed: '查询计划文档', targetKey: '', icon: 'plan' },
  plan_get: { category: '计划读取', running: '读取计划文档', completed: '读取计划文档', targetKey: 'planId', icon: 'plan' },
  plan_write: { category: '计划保存', running: '保存计划文档', completed: '保存计划文档', targetKey: 'title', icon: 'plan' },
  read: { category: '文件读取', running: '读取文件', completed: '读取文件', targetKey: 'path', icon: 'file' },
  write: { category: '文件写入', running: '写入文件', completed: '写入文件', targetKey: 'path', icon: 'edit' },
  edit: { category: '文件编辑', running: '编辑文件', completed: '编辑文件', targetKey: 'path', icon: 'edit' },
  grep: { category: '代码搜索', running: '搜索代码', completed: '搜索代码', targetKey: 'pattern', icon: 'search' },
  find: { category: '文件搜索', running: '搜索文件', completed: '搜索文件', targetKey: 'pattern', icon: 'search' },
  ls: { category: '目录查看', running: '查看目录', completed: '查看目录', targetKey: 'path', icon: 'folder' },
  bash: { category: '命令执行', running: '执行命令', completed: '执行命令', targetKey: 'command', icon: 'terminal' },
  powershell: { category: '命令执行', running: '执行命令', completed: '执行命令', targetKey: 'command', icon: 'terminal' },
  websearch: { category: '网页搜索', running: '搜索网页', completed: '搜索网页', targetKey: 'query', icon: 'web' },
  webfetch: { category: '网页读取', running: '读取网页', completed: '读取网页', targetKey: 'url', icon: 'web' },
}

const FALLBACK_KIND: ToolKind = {
  category: '工具调用', running: '调用工具', completed: '调用工具', targetKey: '', icon: 'tool',
}

/** 折叠过程组运行态普通切换的固定合并窗口（毫秒）。 */
export const TOOL_GROUP_SWITCH_WINDOW_MS = 250

/** 单行工具摘要；target 只取已提交的路径、搜索词或命令，不展开任意参数正文。 */
export interface ToolPresentation {
  label: string
  target: string | null
  /** 命令类调用的完整原文，悬停浮层展示并保留原始换行和空格。 */
  targetTooltip?: string | null
  category: string
  icon: ToolIcon
  /** 折叠摘要与展开详情共用的错误码，结果未知优先。 */
  errorCode?: string
}

/** 折叠过程组展示快照；动作、行内目标、悬停命令与当前调用保持同一来源。 */
export interface ToolGroupPresentation {
  label: string
  target: string | null
  targetTooltip: string | null
  visible: readonly ConversationToolView[]
  current: ConversationToolView | undefined
  risk: 'unknown' | 'failed' | null
}

/** 折叠过程组展示选项。 */
export interface PresentToolGroupOptions {
  skillReads?: ReadonlyMap<string, string>
  loadedSkills?: number
  /** 当前已展示的调用 ID；只要该实际调用仍在运行或等待中，就不被并发新调用抢占。 */
  preferredToolCallId?: string | null
}

/** 过程组稳定展示控制器的输入快照。 */
export interface ToolGroupDisplayInput {
  tools: readonly ConversationToolView[]
  allTools: readonly ConversationToolView[]
  active: boolean
  skillReads?: ReadonlyMap<string, string>
  loadedSkills?: number
}

function kindOf(tool: ConversationToolView): ToolKind {
  return Object.hasOwn(TOOL_KINDS, tool.name) ? TOOL_KINDS[tool.name] : FALLBACK_KIND
}

function isCommandTool(name: string): boolean {
  return name === 'bash' || name === 'powershell'
}

function rawCommandOf(tool: ConversationToolView): string | null {
  if (!isCommandTool(tool.name)) return null
  if (!tool.arguments || typeof tool.arguments !== 'object' || Array.isArray(tool.arguments)) return null
  const value = (tool.arguments as Record<string, unknown>).command
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function targetOf(tool: ConversationToolView): string | null {
  const kind = kindOf(tool)
  if (kind === FALLBACK_KIND) return tool.name
  const rawCommand = rawCommandOf(tool)
  if (rawCommand !== null) {
    // 命令原文不预截断，单行折叠空白后由 CSS 控制溢出省略，悬停展示完整原文。
    return rawCommand.replace(/\s+/g, ' ').trim()
  }
  if (!tool.arguments || typeof tool.arguments !== 'object' || Array.isArray(tool.arguments)) return null
  const args = tool.arguments as Record<string, unknown>
  if (kind.targetKey) {
    const value = args[kind.targetKey]
    if (typeof value === 'string') {
      const formatted = value.replace(/\s+/g, ' ').trim().slice(0, 200)
      if (formatted) return formatted
    }
  }
  if (tool.name === 'grep' && Array.isArray(args.patterns)) {
    const joined = args.patterns
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' | ')
      .slice(0, 200)
    if (joined) return joined
  }
  return null
}

/** 显式记录的未知结果优先于失败；子调用风险在折叠入口可见。 */
export function getToolRisk(tools: readonly ConversationToolView[]): 'unknown' | 'failed' | null {
  if (tools.some((tool) => tool.status === 'unknown' || tool.errorCode === 'TOOL_OUTCOME_UNKNOWN' || tool.result?.errorCode === 'TOOL_OUTCOME_UNKNOWN')) return 'unknown'
  return tools.some((tool) => tool.status === 'failed' || tool.result?.status === 'failed') ? 'failed' : null
}

/** 沿真实父子关系收集调用，按 ID 去重；损坏的循环或重复记录不重复计数。 */
export function collectToolCalls(roots: readonly ConversationToolView[], all: readonly ConversationToolView[]): ConversationToolView[] {
  const children = new Map<string, ConversationToolView[]>()
  for (const tool of all) {
    if (!tool.parentToolCallId) continue
    const group = children.get(tool.parentToolCallId) ?? []
    group.push(tool)
    children.set(tool.parentToolCallId, group)
  }
  const calls: ConversationToolView[] = []
  const seen = new Set<string>()
  const visit = (tool: ConversationToolView) => {
    if (seen.has(tool.toolCallId)) return
    seen.add(tool.toolCallId)
    calls.push(tool)
    for (const child of children.get(tool.toolCallId) ?? []) visit(child)
  }
  for (const root of roots) visit(root)
  return calls
}

/** 以实际子调用替代脚本包装，但仍可查看脚本自身的异常或无子调用的结果。 */
export function filterVisibleToolCalls(calls: readonly ConversationToolView[]): ConversationToolView[] {
  const parents = new Set(calls.filter((tool) => tool.parentToolCallId !== tool.toolCallId).map((tool) => tool.parentToolCallId))
  return calls.filter((tool) => tool.name !== 'codemode' || !parents.has(tool.toolCallId) || getToolRisk([tool]) !== null)
}

/** 技能标识用空格分词显示；关联调用和原始标识不变。 */
export function formatSkillTitle(name: string): string {
  return name.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/** 根据真实生命周期生成文案；仅已确认成功的 read 可以显示为技能读取。 */
export function presentTool(tool: ConversationToolView, active: boolean, children: readonly ConversationToolView[] = [], skillName?: string): ToolPresentation {
  const kind = kindOf(tool)
  const risk = getToolRisk([tool])
  const reported = tool.errorCode ?? tool.result?.errorCode
  // 仅在失败脚本与实际子调用记录一致时，才可断言没有调用子工具。
  const errorCode = risk === 'unknown' ? 'TOOL_OUTCOME_UNKNOWN'
    : reported === 'CODEMODE_SYNTAX_ERROR' && (tool.name !== 'codemode' || children.length > 0 || risk !== 'failed') ? undefined
    : reported
  const label = risk === 'unknown' ? '执行结果未知'
    : errorCode === 'CODEMODE_SYNTAX_ERROR' ? '脚本语法错误 · 本次未调用子工具'
    : risk === 'failed' ? `${kind.category}失败`
    : tool.status === 'succeeded' ? kind.completed
    : active && tool.status === 'waiting_input' ? '等待你的回答'
    : active && tool.status === 'waiting_approval' ? `等待审批 · ${kind.category}`
    : !active ? `结果未记录 · ${kind.category}`
    : tool.status === 'pending' ? `等待执行 · ${kind.category}` : kind.running
  const waitingInput = active && tool.status === 'waiting_input'
  const readSkill = tool.name === 'read' && tool.status === 'succeeded' && !risk ? skillName : undefined
  const presentation: ToolPresentation = {
    label: readSkill ? `已读取 ${formatSkillTitle(readSkill)} 技能` : label,
    target: waitingInput ? null : targetOf(tool),
    targetTooltip: waitingInput ? null : rawCommandOf(tool),
    category: readSkill ? '技能读取' : kind.category,
    icon: readSkill ? 'skill' : kind.icon, errorCode,
  }
  if (tool.name !== 'codemode' || !children.length) return presentation
  const unique = [...new Map(children.map((child) => [child.toolCallId, child])).values()]
  const current = active && tool.status !== 'succeeded' && tool.status !== 'failed' && tool.status !== 'unknown'
    ? unique.filter((child) => child.status === 'running' || child.status === 'waiting_approval').at(-1) : undefined
  if (current && !risk) {
    const child = presentTool(current, active)
    return { ...presentation, label: `脚本 · ${child.label}`, target: child.target, targetTooltip: child.targetTooltip }
  }
  const counts = new Map<string, number>()
  for (const child of unique) {
    const category = kindOf(child).category
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  const summary = [...counts].map(([category, count]) => count > 1 ? `${category} ×${count}` : category).join('、')
  const firstTarget = unique.map(targetOf).find((target) => target)
  return { ...presentation, label: `${tool.status === 'succeeded' ? '脚本' : label} · ${summary}`,
    target: firstTarget ? `${firstTarget}${unique.length > 1 ? ` 等 ${unique.length} 项` : ''}` : null,
    targetTooltip: null }
}

/** 优先沿用仍在当前优先级候选集中的已展示调用，避免并发调用相互抢占。 */
function pickCandidate(candidates: readonly ConversationToolView[], preferredId?: string | null): ConversationToolView | undefined {
  if (!candidates.length) return undefined
  if (preferredId) {
    const kept = candidates.find((tool) => tool.toolCallId === preferredId)
    if (kept) return kept
  }
  return candidates.at(-1)
}

/** 已完成动作只统计真实成功的调用，不加「已」「了」；独立技能事件不冒充工具调用。 */
function completedActions(
  calls: readonly ConversationToolView[],
  skillReads: ReadonlyMap<string, string>,
  loadedSkills: number,
): string {
  const counts = new Map<string, number>()
  for (const call of calls) {
    if (call.status !== 'succeeded' || getToolRisk([call])) continue
    const action = skillReads.has(call.toolCallId) ? 'skill' : kindOf(call).running
    counts.set(action, (counts.get(action) ?? 0) + 1)
  }
  const actions = [...counts].map(([action, count]) => {
    if (action === 'skill') return count === 1 ? '读取技能' : `读取 ${count} 个技能`
    return count === 1 ? action : `${action} ×${count}`
  })
  if (loadedSkills > 0) actions.push(loadedSkills === 1 ? '加载技能' : `加载 ${loadedSkills} 个技能`)
  return actions.join('，')
}

/** 折叠过程优先展示需要回应或当前执行的真实调用及目标；结束后按成功动作简短汇总。 */
export function presentToolGroup(
  tools: readonly ConversationToolView[],
  all: readonly ConversationToolView[],
  active: boolean,
  options: PresentToolGroupOptions = {},
): ToolGroupPresentation {
  const calls = collectToolCalls(tools, all)
  const visible = filterVisibleToolCalls(calls)
  const risk = getToolRisk(visible)
  const preferred = options.preferredToolCallId
  const waitingApproval = calls.filter((tool) => tool.status === 'waiting_approval')
  const waitingInput = calls.filter((tool) => tool.status === 'waiting_input')
  const visibleRunning = visible.filter((tool) => tool.status === 'running')
  const nonScriptRunning = visibleRunning.filter((tool) => tool.name !== 'codemode')
  const visiblePending = visible.filter((tool) => tool.status === 'pending')
  const callsRunning = calls.filter((tool) => tool.status === 'running')
  const current = active
    ? pickCandidate(waitingApproval, preferred)
      ?? pickCandidate(waitingInput, preferred)
      ?? pickCandidate(nonScriptRunning, preferred)
      ?? pickCandidate(visibleRunning, preferred)
      ?? pickCandidate(visiblePending, preferred)
      // 子调用之间若脚本本身仍在运行，可以展示脚本状态，但不增加详情条数。
      ?? pickCandidate(callsRunning, preferred)
    : undefined
  if (current) {
    const presentation = presentTool(current, true)
    return {
      label: presentation.label,
      target: presentation.target,
      targetTooltip: presentation.targetTooltip ?? null,
      visible,
      current,
      risk,
    }
  }
  const loadedSkills = options.loadedSkills ?? 0
  const summary = completedActions(visible, options.skillReads ?? EMPTY_SKILL_READS, loadedSkills)
  return {
    label: summary || (visible.length ? '工具记录' : loadedSkills > 0 ? '过程记录' : '思考摘要'),
    target: null,
    targetTooltip: null,
    visible,
    current: undefined,
    risk,
  }
}

const EMPTY_SKILL_READS: ReadonlyMap<string, string> = new Map()

function isSameHeader(a: ToolGroupPresentation, b: ToolGroupPresentation): boolean {
  return (
    a.label === b.label &&
    a.target === b.target &&
    a.targetTooltip === b.targetTooltip &&
    a.risk === b.risk &&
    a.current?.toolCallId === b.current?.toolCallId &&
    a.current?.status === b.current?.status
  )
}

function isImmediateTransition(displayed: ToolGroupPresentation, next: ToolGroupPresentation, active: boolean): boolean {
  if (!active) return true
  if (next.risk !== displayed.risk) return true
  if (next.current?.status === 'waiting_approval' || next.current?.status === 'waiting_input') return true
  if (displayed.current?.status === 'waiting_approval' || displayed.current?.status === 'waiting_input') return true
  if (!displayed.current) return true
  if (displayed.current.toolCallId === next.current?.toolCallId && displayed.current.status === 'pending' && next.current.status === 'running') return true
  if (displayed.current.name === 'codemode' && next.current && next.current.name !== 'codemode') return true
  return false
}

/**
 * 稳定折叠过程组顶行的代表调用：首个动作、审批/提问、风险变化与终态立即更新，
 * 普通运行态切换在固定窗口内合并且不因连续事件推迟截止时间；卸载或切会话可随时取消待更新定时器。
 */
export function createToolGroupDisplayController(
  initialInput: ToolGroupDisplayInput,
  options: { windowMs?: number; now?: () => number } = {},
) {
  const windowMs = options.windowMs ?? TOOL_GROUP_SWITCH_WINDOW_MS
  const now = options.now ?? (() => Date.now())
  const listeners = new Set<() => void>()
  let displayed = presentToolGroup(initialInput.tools, initialInput.allTools, initialInput.active, {
    skillReads: initialInput.skillReads,
    loadedSkills: initialInput.loadedSkills,
  })
  let lastCommitAt: number | null = displayed.current ? now() : null
  let pendingInput: ToolGroupDisplayInput | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const notify = () => {
    for (const listener of listeners) listener()
  }

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    pendingInput = null
  }

  const commit = (next: ToolGroupPresentation, shouldNotify: boolean) => {
    displayed = next
    lastCommitAt = next.current ? now() : null
    if (shouldNotify) notify()
  }

  const flush = () => {
    timer = null
    if (!pendingInput) return
    const latest = pendingInput
    pendingInput = null
    const next = presentToolGroup(latest.tools, latest.allTools, latest.active, {
      skillReads: latest.skillReads,
      loadedSkills: latest.loadedSkills,
      preferredToolCallId: displayed.current?.toolCallId,
    })
    if (isSameHeader(displayed, next)) return
    commit(next, true)
  }

  const update = (input: ToolGroupDisplayInput): ToolGroupPresentation => {
    const next = presentToolGroup(input.tools, input.allTools, input.active, {
      skillReads: input.skillReads,
      loadedSkills: input.loadedSkills,
      preferredToolCallId: displayed.current?.toolCallId,
    })
    if (isSameHeader(displayed, next)) {
      clearTimer()
      return displayed
    }
    if (isImmediateTransition(displayed, next, input.active)) {
      clearTimer()
      commit(next, true)
      return displayed
    }
    const elapsed = lastCommitAt === null ? windowMs : now() - lastCommitAt
    // 运行中出现新代表调用且已超过合并窗口时直接切换；短暂空档保留到窗口结束，避免反复跳回汇总。
    if (next.current && elapsed >= windowMs) {
      clearTimer()
      commit(next, true)
      return displayed
    }
    pendingInput = input
    if (timer === null) {
      const remaining = lastCommitAt === null ? windowMs : Math.max(windowMs - elapsed, 0)
      const delay = next.current ? remaining : (remaining > 0 ? remaining : windowMs)
      timer = setTimeout(flush, delay)
    }
    return displayed
  }

  return {
    getSnapshot: () => displayed,
    update,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    cancel: clearTimer,
  }
}

/** 只格式化可确认的非负耗时；缺失或无效值不补造为 0。 */
export function formatToolDuration(milliseconds: number | undefined): string | null {
  if (milliseconds === undefined || !Number.isFinite(milliseconds) || milliseconds < 0) return null
  if (milliseconds < 1_000) return `${Math.round(milliseconds)}ms`
  if (milliseconds < 60_000) return `${Number((milliseconds / 1_000).toFixed(1))}s`
  return `${Math.floor(milliseconds / 60_000)}m ${Math.floor(milliseconds % 60_000 / 1_000)}s`
}
