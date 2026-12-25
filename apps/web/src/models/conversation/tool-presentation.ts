import type { ConversationToolView } from '@keiko/protocol/gateway'

type ToolIcon = 'file' | 'edit' | 'search' | 'folder' | 'terminal' | 'plan' | 'web' | 'tool'

/** 工具展示只读取真实调用名、参数和状态；不从脚本源码猜测子调用或成功结果。 */
interface ToolKind {
  category: string
  running: string
  completed: string
  targetKey: string
  icon: ToolIcon
}

const TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
  codemode: { category: '脚本编排', running: '正在执行脚本', completed: '脚本', targetKey: '', icon: 'terminal' },
  todowrite: { category: '任务规划', running: '正在更新任务规划', completed: '已更新任务规划', targetKey: '', icon: 'plan' },
  todoread: { category: '任务读取', running: '正在读取任务规划', completed: '已读取任务规划', targetKey: '', icon: 'plan' },
  plan_list: { category: '计划列表', running: '正在查询计划文档', completed: '已查询计划文档', targetKey: '', icon: 'plan' },
  plan_get: { category: '计划读取', running: '正在读取计划文档', completed: '已读取计划文档', targetKey: 'planId', icon: 'plan' },
  plan_write: { category: '计划保存', running: '正在保存计划文档', completed: '已保存计划文档', targetKey: 'title', icon: 'plan' },
  read: { category: '文件读取', running: '正在读取文件', completed: '已读取文件', targetKey: 'path', icon: 'file' },
  write: { category: '文件写入', running: '正在写入文件', completed: '已写入文件', targetKey: 'path', icon: 'edit' },
  edit: { category: '文件编辑', running: '正在编辑文件', completed: '已编辑文件', targetKey: 'path', icon: 'edit' },
  grep: { category: '代码搜索', running: '正在搜索代码', completed: '已搜索代码', targetKey: 'pattern', icon: 'search' },
  find: { category: '文件搜索', running: '正在搜索文件', completed: '已搜索文件', targetKey: 'pattern', icon: 'search' },
  ls: { category: '目录查看', running: '正在查看目录', completed: '已查看目录', targetKey: 'path', icon: 'folder' },
  bash: { category: '命令执行', running: '正在运行命令', completed: '已运行命令', targetKey: 'command', icon: 'terminal' },
  powershell: { category: '命令执行', running: '正在运行命令', completed: '已运行命令', targetKey: 'command', icon: 'terminal' },
  websearch: { category: '网页搜索', running: '正在搜索网页', completed: '已搜索网页', targetKey: 'query', icon: 'web' },
  webfetch: { category: '网页读取', running: '正在读取网页', completed: '已读取网页', targetKey: 'url', icon: 'web' },
}

const FALLBACK_KIND: ToolKind = {
  category: '工具调用', running: '正在调用工具', completed: '已调用工具', targetKey: '', icon: 'tool',
}

/** 单行工具摘要；target 只取已提交的路径、搜索词或命令，不展开任意参数正文。 */
export interface ToolPresentation {
  label: string
  target: string | null
  category: string
  icon: ToolIcon
  /** 折叠摘要与展开详情共用的错误码，结果未知优先。 */
  errorCode?: string
}

function kindOf(tool: ConversationToolView): ToolKind {
  return Object.hasOwn(TOOL_KINDS, tool.name) ? TOOL_KINDS[tool.name] : FALLBACK_KIND
}

function targetOf(tool: ConversationToolView): string | null {
  const kind = kindOf(tool)
  if (kind === FALLBACK_KIND) return tool.name
  if (!tool.arguments || typeof tool.arguments !== 'object' || Array.isArray(tool.arguments)) return null
  const args = tool.arguments as Record<string, unknown>
  const value = args[kind.targetKey]
  if (typeof value === 'string') {
    const formatted = value.replace(/\s+/g, ' ').trim().slice(0, 200)
    if (formatted) return formatted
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

/** 显式记录的未知结果优先于失败；仅含可自纠参数错误时降级为 argument_invalid，子调用风险在折叠入口可见。 */
export function getToolRisk(tools: readonly ConversationToolView[]): 'unknown' | 'failed' | 'argument_invalid' | null {
  if (tools.some((tool) => tool.status === 'unknown' || tool.errorCode === 'TOOL_OUTCOME_UNKNOWN' || tool.result?.errorCode === 'TOOL_OUTCOME_UNKNOWN')) return 'unknown'
  const failed = tools.filter((tool) => tool.status === 'failed' || tool.result?.status === 'failed')
  if (failed.length === 0) return null
  if (failed.every((tool) => (tool.errorCode ?? tool.result?.errorCode) === 'TOOL_ARGUMENT_INVALID')) return 'argument_invalid'
  return 'failed'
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

/** 根据真实生命周期生成文案；非活动 Run 的悬空状态不能被展示成成功或正在执行。 */
export function presentTool(tool: ConversationToolView, active: boolean, children: readonly ConversationToolView[] = []): ToolPresentation {
  const kind = kindOf(tool)
  const risk = getToolRisk([tool])
  const reported = tool.errorCode ?? tool.result?.errorCode
  // 仅在失败脚本与实际子调用记录一致时，才可断言没有调用子工具。
  const errorCode = risk === 'unknown' ? 'TOOL_OUTCOME_UNKNOWN'
    : reported === 'CODEMODE_SYNTAX_ERROR' && (tool.name !== 'codemode' || children.length > 0 || risk !== 'failed') ? undefined
    : reported
  const label = risk === 'unknown' ? '执行结果未知'
    : errorCode === 'CODEMODE_SYNTAX_ERROR' ? '脚本语法错误 · 本次未调用子工具'
    : risk === 'argument_invalid' ? `${kind.category}参数需修正`
    : risk === 'failed' ? `${kind.category}失败`
    : tool.status === 'succeeded' ? kind.completed
    : active && tool.status === 'waiting_input' ? '等待你的回答'
    : active && tool.status === 'waiting_approval' ? `等待审批 · ${kind.category}`
    : !active ? `结果未记录 · ${kind.category}`
    : tool.status === 'pending' ? `等待执行 · ${kind.category}` : kind.running
  const presentation = { label, target: targetOf(tool), category: kind.category, icon: kind.icon, errorCode }
  if (tool.name !== 'codemode' || !children.length) return presentation
  const unique = [...new Map(children.map((child) => [child.toolCallId, child])).values()]
  const current = active && tool.status !== 'succeeded' && tool.status !== 'failed' && tool.status !== 'unknown'
    ? unique.filter((child) => child.status === 'running' || child.status === 'waiting_approval').at(-1) : undefined
  if (current && !risk) {
    const child = presentTool(current, active)
    return { ...presentation, label: `脚本 · ${child.label}`, target: child.target }
  }
  const counts = new Map<string, number>()
  for (const child of unique) {
    const category = kindOf(child).category
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  const summary = [...counts].map(([category, count]) => count > 1 ? `${category} ×${count}` : category).join('、')
  const firstTarget = unique.map(targetOf).find((target) => target)
  return { ...presentation, label: `${tool.status === 'succeeded' ? '脚本' : label} · ${summary}`,
    target: firstTarget ? `${firstTarget}${unique.length > 1 ? ` 等 ${unique.length} 项` : ''}` : null }
}

/** 分组标题包含实际子调用类别；次数只统计顶层调用，避免脚本与子调用重复计数。 */
export function presentToolGroup(tools: readonly ConversationToolView[], all: readonly ConversationToolView[], active: boolean) {
  const unique = [...new Map(tools.map((tool) => [tool.toolCallId, tool])).values()]
  const calls = collectToolCalls(unique, all)
  const current = active ? calls.filter((tool) => tool.status === 'running').at(-1)
    ?? calls.filter((tool) => tool.status === 'waiting_approval' || tool.status === 'pending').at(-1) : undefined
  const categories = [...new Set(calls.map((tool) => kindOf(tool).category))]
  const presentation = current ? presentTool(current, true) : undefined
  return {
    label: presentation ? [presentation.label, presentation.target].filter(Boolean).join(' ') : categories.join('、') || '思考摘要',
    count: unique.length,
    current,
    risk: getToolRisk(calls),
    waiting: active && calls.some((tool) => tool.status === 'waiting_approval'),
  }
}

/** 只格式化可确认的非负耗时；缺失或无效值不补造为 0。 */
export function formatToolDuration(milliseconds: number | undefined): string | null {
  if (milliseconds === undefined || !Number.isFinite(milliseconds) || milliseconds < 0) return null
  if (milliseconds < 1_000) return `${Math.round(milliseconds)}ms`
  if (milliseconds < 60_000) return `${Number((milliseconds / 1_000).toFixed(1))}s`
  return `${Math.floor(milliseconds / 60_000)}m ${Math.floor(milliseconds % 60_000 / 1_000)}s`
}
