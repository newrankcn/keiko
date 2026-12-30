import { SKILL_NAME_PATTERN } from './skill.js'

/** 用户确认的命令在原文中的 UTF-16 半开区间，按文档顺序排列。 */
export interface CommandSpan {
  readonly start: number
  readonly end: number
}

export const MAX_COMMAND_SPANS = 128

/** 命令身份仅取自原文，不信任客户端提供的名称、描述或权限。 */
export function parseCommandToken(token: string) {
  if (token === '/plan' || token === '/new' || token === '/compact') return { kind: 'command' as const, name: token }
  if (token.startsWith('/skill:')) {
    const name = token.slice(7)
    if (name.length <= 64 && SKILL_NAME_PATTERN.test(name)) return { kind: 'skill' as const, name }
  }
  if (token.startsWith('/mcp:')) {
    const name = token.slice(5)
    if (/^[\p{L}\p{N}_-]{1,32}$/u.test(name)) return { kind: 'mcp' as const, name }
  }
  throw invalid('无效的命令标签')
}

/** 校验并复制位置；空数组与缺省等价，禁止排序、截断或部分接受。 */
export function parseCommandSpans(input: string, value: unknown): readonly CommandSpan[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_COMMAND_SPANS) throw invalid('命令标签必须是数组，每条消息最多 128 枚')
  let previous = 0
  const spans: CommandSpan[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 2 ||
        !Object.hasOwn(item, 'start') || !Object.hasOwn(item, 'end')) throw invalid('命令标签只允许 start 和 end')
    const { start, end } = item as CommandSpan
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previous || end <= start || end > input.length ||
        end - start > 71 || splitsSurrogatePair(input, start) || splitsSurrogatePair(input, end)) throw invalid('命令标签位置无效或重叠')
    parseCommandToken(input.slice(start, end))
    spans.push({ start, end })
    previous = end
  }
  return spans
}

/** 命令边界和行内引用共用正文的 UTF-16 坐标，不允许落在代理对中间。 */
export function splitsSurrogatePair(input: string, at: number): boolean {
  return /[\uD800-\uDBFF]/.test(input.charAt(at - 1)) && /[\uDC00-\uDFFF]/.test(input.charAt(at))
}

/** 编辑时未声明新位置只能保留未修改的原文；显式空数组清除所有标签。 */
export function editCommandSpans(previous: { input: string | null; commandSpans?: readonly CommandSpan[] }, input: string, value: unknown) {
  if (value !== undefined || !previous.commandSpans?.length) return parseCommandSpans(input, value)
  if (previous.input !== input) throw invalid('此消息包含命令标签，请升级客户端并提交新的标签位置')
  return previous.commandSpans
}

/** 仅识别消息开头的完整 /plan 词元；null 表示普通输入，空字符串仅表示没有文字需求，是否只切换模式还需核对附件。 */
export function parsePlanCommand(input: string): string | null {
  const match = /^\s*\/plan(?:\s+([\s\S]*))?$/u.exec(input)
  return match ? (match[1] ?? '').trim() : null
}

function legacySkillName(token: string): string | undefined {
  const name = token.slice('/skill:'.length)
  return SKILL_NAME_PATTERN.test(name) ? name : undefined
}

/** 仅在原文的前缀位置兼容手写语法；不会因删除标签而把正文提升为指令。 */
function leadingCommands(input: string, spans: readonly CommandSpan[]) {
  const manual: CommandSpan[] = []
  let invalidSkill = false
  let match = /\S+/u.exec(input)
  if (match?.[0] === '/plan') {
    const end = match.index + match[0].length
    const overlap = spans[0]!.start < end
    if (overlap && (spans[0]!.start !== match.index || spans[0]!.end !== end)) return { manual, invalidSkill }
    if (!overlap) manual.push({ start: match.index, end })
    match = /\S+/u.exec(input.slice(end))
    if (match) match.index += end
  }
  if (match?.[0].startsWith('/skill:')) {
    const end = match.index + match[0].length
    if (!spans.some((span) => span.start < end && span.end > match!.index)) {
      if (legacySkillName(match[0])) manual.push({ start: match.index, end })
      else invalidSkill = true
    }
  }
  return { manual, invalidSkill }
}

/** 只生成执行视图，不修改消息原文；无标签时保留原有单技能语法。 */
export function classifyInput(input: string, spans: readonly CommandSpan[] = [], attachmentCount = 0) {
  const trimmed = input.trim()
  let plan = false
  let control = ['/new', '/compact', '/clear', '/stop'].includes(trimmed) ? trimmed : undefined
  const skills = new Set<string>()
  let invalidSkill = false
  let task = input
  if (!spans.length) {
    const demand = parsePlanCommand(input)
    plan = demand !== null
    task = demand ?? input
    if (task.trim().startsWith('/skill:')) {
      const match = /^(\/skill:\S+)(?:\s+([\s\S]*))?$/.exec(task.trim())
      const name = match && legacySkillName(match[1]!)
      if (!name) invalidSkill = true
      else { skills.add(name); task = match[2] ?? '' }
    }
  } else {
    const prefix = leadingCommands(input, spans)
    invalidSkill = prefix.invalidSkill
    const commands = [...prefix.manual, ...spans].sort((a, b) => a.start - b.start)
    let offset = 0
    task = ''
    let atCommand = false
    const append = (text: string) => {
      if (!text) return
      if (atCommand && task.endsWith(' ') && text.startsWith(' ')) text = text.slice(1)
      else if (atCommand && /\S$/.test(task) && /^\S/.test(text)) task += ' '
      task += text
      atCommand = false
    }
    for (const span of commands) {
      append(input.slice(offset, span.start))
      const raw = input.slice(span.start, span.end)
      // 手写技能沿用旧名称语法，标签名称受目录长度限制。
      const token = prefix.manual.includes(span) && raw.startsWith('/skill:')
        ? { kind: 'skill' as const, name: legacySkillName(raw)! } : parseCommandToken(raw)
      if (token.kind === 'skill') skills.add(token.name)
      else if (token.kind === 'mcp') {
        const standalone = commands.length === 1 && !input.slice(0, span.start).trim() && !input.slice(span.end).trim()
        if (/\S$/.test(task)) task += ' '
        task += standalone ? `请使用 MCP 服务 ${token.name} 协助完成以下任务：\n` : `请使用 MCP 服务 ${token.name} 协助完成任务。`
      } else if (token.name === '/plan') plan = true
      else if (spans.length !== 1 || trimmed !== token.name) throw invalid('/new 和 /compact 需单独发送')
      atCommand = true
      offset = span.end
    }
    append(input.slice(offset))
    if (!task.trim()) task = ''
  }
  if (plan && !attachmentCount && !skills.size && !task.trim() && !invalidSkill) control = '/plan'
  return { plan, control, skills: [...skills], task, invalidSkill }
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
