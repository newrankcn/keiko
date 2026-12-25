import { createCodemodeExtension } from '@earendil-works/pi-coding-agent'
import type {
  AgentToolResult,
  CodemodeStoreEntryData,
  ExtensionAPI,
  ExtensionFactory,
  SessionEntry,
  ToolDefinition,
  ToolLoadout,
  ToolLoadoutChanges,
} from '@earendil-works/pi-coding-agent'

export const CODEMODE_TOOL_NAME = 'codemode'
export const CODEMODE_TOOL_VERSION = 'builtin'
const CODEMODE_STORE_ENTRY_TYPE = 'codemode-store'
const CODEMODE_STORE_MAX_VALUE_CHARS = 256 * 1024
const CODEMODE_STORE_MAX_TOTAL_CHARS = 1024 * 1024
const MAX_STORE_DIAGNOSTIC_KEYS = 20
const MAX_STORE_DIAGNOSTIC_KEY_CHARS = 300
const MAX_STORE_DIAGNOSTIC_CHARS = 2400
const CODEMODE_STORE_GLOBAL_PATTERN = /^- `store\(key, value\)` and `load\(key\)`[^\n]*$/m
const CODEMODE_STORE_INLINE_DEFAULT = '`store(key, value)`/`load(key)` across calls'
const CODEMODE_STORE_FULL_PATTERN = /(?:^|\n)Script error:\nRangeError: store is full: stored values would exceed \d+ characters of JSON\./
const CODEMODE_STORE_VALUE_LIMIT_PATTERN = /(?:^|\n)Script error:\nRangeError: store\([^\n]*\) value has \d+ characters of JSON, more than the limit of \d+\./

const CODEMODE_SOURCE_RULES = [
  'Code Mode source must be valid JavaScript. Ordinary single-quoted and double-quoted strings cannot contain physical line breaks; encode line breaks as \\n and escape quotes and backslashes at the JavaScript source layer.',
  'Prefer direct bash, powershell, write, or edit calls for multiline commands or file contents. A shell heredoc still needs valid JavaScript string encoding when embedded in Code Mode. If using a template literal, escape embedded backticks and literal ${...} sequences; do not interpolate command or file contents accidentally.',
].join('\n')
const CODEMODE_SYNTAX_RECOVERY = [
  'Prefer a direct tool call for the failed step.',
  'Only use a corrected script if orchestration is needed or a tool is Code Mode-only.',
  'Never retry the unchanged script or repeat completed steps.',
].join('\n')
const CODEMODE_GREP_RULES =
  'grep defaults to rg regex and smart-case. For fixed text or multiple code/JSON snippets, call grep directly with literal=true (and patterns[] for OR search, e.g. `constructor(`). In Code Mode regex calls, use `[(]` for a literal `(` or preserve required backslashes with a raw template such as String.raw`^\\s*constructor\\(`. Try complex patterns on one file first and fix invalid patterns before retrying.'
const CODEMODE_STORE_RULES =
  `store(key, value) is only for small cross-call state (IDs, cursors, summaries): max ${CODEMODE_STORE_MAX_VALUE_CHARS} JSON chars per value and ${CODEMODE_STORE_MAX_TOTAL_CHARS} total across the session. Keep large data in local variables or write it to a file with a tool, delete temporary keys with store(key, undefined), and note that keys only written before compacted history are cleared on context compaction.`
const CODEMODE_STORE_GLOBAL_LINE =
  `- \`store(key, value)\` and \`load(key)\` keep small JSON state (IDs, cursors, summaries) across codemode calls: max ${CODEMODE_STORE_MAX_VALUE_CHARS} JSON chars per value and ${CODEMODE_STORE_MAX_TOTAL_CHARS} total across the session. Delete unused keys with \`store(key, undefined)\`; keep large data in local variables or write it to a file with a tool. Keys only written before compacted history are cleared on context compaction.`
const CODEMODE_STORE_INLINE_REPLACEMENT =
  `\`store(key, value)\`/\`load(key)\` for small JSON state (max ${CODEMODE_STORE_MAX_VALUE_CHARS} chars/value, ${CODEMODE_STORE_MAX_TOTAL_CHARS} total; cleared on compaction; delete unused keys with \`store(key, undefined)\`)`
const CODEMODE_STORE_NOTE = `Store bounds: ${CODEMODE_STORE_RULES}`
export const CODEMODE_SYSTEM_RULES = [
  'Code Mode is available for batching tool calls, chaining results, and filtering output before returning it to the model. Use direct tools for simple calls.',
  CODEMODE_SOURCE_RULES,
  CODEMODE_GREP_RULES,
  CODEMODE_STORE_RULES,
  `If a script reports a syntax error before any tool calls: ${CODEMODE_SYNTAX_RECOVERY}`,
  'Keiko schedules tool calls sequentially, including calls submitted with Promise.allSettled(). Every nested call remains subject to its own policy and approval.',
  'Scripts have no models.* capability. A failed script does not roll back completed tools. Never blindly repeat a script that may already have changed resources.',
  'The host script budget equals the per-tool timeout, capped at 30 minutes, and pauses while nested tool calls are queued, executing, or awaiting approval. Each tool keeps its own timeout. A script timeout_ms option is a separate wall-clock deadline and may expire while waiting for tools or approval.',
  'If Code Mode is unavailable, continue with direct tools. Scripts interrupted by a Gateway restart are not replayed.',
].join('\n')

/** 在工具描述的 store/load 说明处补充静态容量与清理约束，保持跨会话稳定以利于提示词缓存。 */
export function enhanceCodemodeDescription(description: string): string {
  if (
    description.includes(CODEMODE_STORE_INLINE_REPLACEMENT) ||
    description.includes(CODEMODE_STORE_GLOBAL_LINE) ||
    description.includes(CODEMODE_STORE_NOTE)
  ) {
    return description
  }
  if (description.includes(CODEMODE_STORE_INLINE_DEFAULT)) {
    return description.replace(CODEMODE_STORE_INLINE_DEFAULT, () => CODEMODE_STORE_INLINE_REPLACEMENT)
  }
  if (CODEMODE_STORE_GLOBAL_PATTERN.test(description)) {
    return description.replace(CODEMODE_STORE_GLOBAL_PATTERN, () => CODEMODE_STORE_GLOBAL_LINE)
  }
  return description ? `${description}\n${CODEMODE_STORE_NOTE}` : CODEMODE_STORE_NOTE
}

/** 只装配 Pi 公开的原生扩展；代理注册入口与 prepareLoadout 以补充规则与宿主持久化，不替换执行器或上下文。 */
export function createManagedCodemodeExtension(
  wrap: (definition: ToolDefinition<any, any>) => ToolDefinition<any, any>,
): ExtensionFactory {
  const native = createCodemodeExtension({ mode: 'on', models: false })
  return (pi) => native({
    ...pi,
    registerTool: (definition) => {
      // Pi 的 ToolDefinition 以参数 schema 泛型化；先展开成对象字面量会丢失该泛型，
      // 使 renderCall 的参数逆变不可满足，故仍以注册入口收到的定义类型传递。
      const originalPrepareLoadout = definition.prepareLoadout
      const prepareLoadout = originalPrepareLoadout
        ? (loadout: ToolLoadout): ToolLoadoutChanges | undefined => {
            const changes = originalPrepareLoadout(loadout)
            const codemodeDescription = changes?.descriptions?.[CODEMODE_TOOL_NAME]
            if (!changes || codemodeDescription === undefined) return changes
            return {
              ...changes,
              descriptions: {
                ...changes.descriptions,
                [CODEMODE_TOOL_NAME]: enhanceCodemodeDescription(codemodeDescription),
              },
            }
          }
        : undefined
      const withGuidelines: typeof definition = {
        ...definition,
        description: enhanceCodemodeDescription(definition.description),
        promptGuidelines: [...(definition.promptGuidelines ?? []), CODEMODE_SOURCE_RULES, CODEMODE_GREP_RULES, CODEMODE_STORE_RULES],
        ...(prepareLoadout ? { prepareLoadout } : {}),
      }
      pi.registerTool(wrap(withGuidelines))
    },
  } satisfies ExtensionAPI)
}

/** 在自动或手动上下文压缩完成后回收已被摘要的旧 store key，避免长会话配额缓慢耗尽。 */
export function createCodemodeStoreCompactionExtension(): ExtensionFactory {
  return (pi) => {
    pi.on('session_compact', (event, ctx) => {
      const staleKeys = getCompactedCodemodeStoreKeys(
        ctx.sessionManager.getBranch(),
        event.compactionEntry.firstKeptEntryId,
      )
      if (staleKeys.length === 0) return
      const data: CodemodeStoreEntryData = { set: {}, delete: staleKeys }
      pi.appendEntry(CODEMODE_STORE_ENTRY_TYPE, data)
    })
  }
}

/** 以单调时间计算脚本预算；按子调用身份暂停排队、执行与审批等待，取消仍传递给 Worker 和子调用。 */
export class CodemodeBudget {
  readonly controller = new AbortController()
  private remainingMs: number
  private startedAt = performance.now()
  private timer?: NodeJS.Timeout
  private readonly pausedCalls = new Set<string>()
  private readonly cleanups: Array<() => void> = []

  constructor(timeoutMs: number, signals: readonly AbortSignal[]) {
    this.remainingMs = timeoutMs
    for (const signal of signals) {
      const abort = () => this.controller.abort(signal.reason)
      if (signal.aborted) abort()
      else {
        signal.addEventListener('abort', abort, { once: true })
        this.cleanups.push(() => signal.removeEventListener('abort', abort))
      }
    }
    this.arm()
  }

  /** 首个子调用开始时暂停；重复事件幂等，多次排队不重复扣减预算。 */
  pause(toolCallId: string): void {
    if (this.pausedCalls.has(toolCallId)) return
    if (this.pausedCalls.size === 0) {
      this.remainingMs -= performance.now() - this.startedAt
      clearTimeout(this.timer)
    }
    this.pausedCalls.add(toolCallId)
  }

  /** 最后一个子调用完成投影后恢复剩余预算；其他调用仍在等待时不提前计时。 */
  resume(toolCallId: string): void {
    if (!this.pausedCalls.delete(toolCallId) || this.pausedCalls.size > 0) return
    this.arm()
  }

  /** 释放计时器和上游取消监听；原生沙箱关闭由执行器负责。 */
  close(): void {
    clearTimeout(this.timer)
    for (const cleanup of this.cleanups) cleanup()
  }

  private arm(): void {
    if (this.controller.signal.aborted || this.pausedCalls.size > 0) return
    this.startedAt = performance.now()
    this.timer = setTimeout(() => this.controller.abort('codemode-timeout'), Math.max(0, this.remainingMs))
  }
}

/** 仅识别原生单帧语法错误。优先保留沙箱位置，不把包装后的列号当作源码列号；宿主另核对持久子调用。 */
export function getCodemodeSyntaxGuidance(result: AgentToolResult<unknown>): string | undefined {
  const details = result.details
  if (!result.isError || !details || typeof details !== 'object' || !('calls' in details) ||
      !Array.isArray(details.calls) || details.calls.length !== 0) return undefined
  const output = result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n')
  const match = /(?:^|\n)Script error:\n(SyntaxError:[^\n]*)\n[ \t]+at (codemode\.js:\d+(?::\d+)?)\n\nNo tool calls were made\.\s*$/.exec(output)
  if (!match) return undefined
  const [, message, location] = match
  return `CODEMODE_SYNTAX_ERROR: ${location} (sandbox) ${message}\nNo tools were called by this script. ${CODEMODE_SYNTAX_RECOVERY}`
}

/** 命中原生 store 总量或单值超限时，从当前分支投影已持久化 key 及占用字符数供模型精准清理。 */
export function getCodemodeStoreErrorGuidance(
  result: AgentToolResult<unknown>,
  branch: readonly SessionEntry[],
): string | undefined {
  if (!result.isError) return undefined
  const output = result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n')
  const isStoreFull = CODEMODE_STORE_FULL_PATTERN.test(output)
  const isValueLimit = !isStoreFull && CODEMODE_STORE_VALUE_LIMIT_PATTERN.test(output)
  if (!isStoreFull && !isValueLimit) return undefined

  const summary = formatPersistedStoreSummary(branch)
  if (isStoreFull) {
    if (summary.count === 0) {
      return `[Keiko store diagnostic] Persisted store is currently empty (0 / ${CODEMODE_STORE_MAX_TOTAL_CHARS} chars); this script exceeded the total limit within its own store() writes. Keep large data in local variables or write it to a file with a tool instead of store().`
    }
    return `[Keiko store diagnostic] Persisted store currently holds ${summary.count} key${summary.count === 1 ? '' : 's'} (${summary.totalChars} / ${CODEMODE_STORE_MAX_TOTAL_CHARS} chars): ${summary.listing}. Delete unneeded persisted keys with store(key, undefined) before storing new state, and keep large data in local variables or files instead of store().`
  }
  const persistedNote = summary.count === 0
    ? `Persisted store is currently empty (0 / ${CODEMODE_STORE_MAX_TOTAL_CHARS} chars).`
    : `Persisted store currently holds ${summary.count} key${summary.count === 1 ? '' : 's'} (${summary.totalChars} / ${CODEMODE_STORE_MAX_TOTAL_CHARS} chars): ${summary.listing}.`
  return `[Keiko store diagnostic] A single store() value cannot exceed ${CODEMODE_STORE_MAX_VALUE_CHARS} JSON chars; keep large data in local variables or write it to a file with a tool rather than splitting it across multiple keys. ${persistedNote}`
}

/** 仅收集压缩保留边界之前仍存活、且未在保留区间内重新写入或删除的旧 store key。 */
export function getCompactedCodemodeStoreKeys(
  branch: readonly SessionEntry[],
  firstKeptEntryId: string,
): string[] {
  const cutIndex = branch.findIndex((entry) => entry.id === firstKeptEntryId)
  if (cutIndex <= 0) return []
  const aliveBeforeCut = new Set<string>(readCodemodeStoreEntries(branch.slice(0, cutIndex)).keys())
  if (aliveBeforeCut.size === 0) return []
  for (const entry of branch.slice(cutIndex)) {
    if (entry.type !== 'custom' || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isCodemodeStoreData(entry.data)) {
      continue
    }
    for (const key of entry.data.delete) aliveBeforeCut.delete(key)
    for (const key of Object.keys(entry.data.set)) aliveBeforeCut.delete(key)
  }
  return [...aliveBeforeCut]
}

function isCodemodeStoreData(data: unknown): data is CodemodeStoreEntryData {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false
  const record = data as Record<string, unknown>
  return typeof record.set === 'object' && record.set !== null && !Array.isArray(record.set) &&
    Array.isArray(record.delete) && record.delete.every((key) => typeof key === 'string')
}

function readCodemodeStoreEntries(branch: readonly SessionEntry[]): Map<string, string> {
  const store = new Map<string, string>()
  for (const entry of branch) {
    if (entry.type !== 'custom' || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isCodemodeStoreData(entry.data)) {
      continue
    }
    for (const key of entry.data.delete) store.delete(key)
    for (const [key, value] of Object.entries(entry.data.set)) {
      let json: string | undefined
      try { json = JSON.stringify(value) } catch { continue }
      if (json !== undefined) store.set(key, json)
    }
  }
  return store
}

function formatPersistedStoreSummary(branch: readonly SessionEntry[]): {
  count: number
  totalChars: number
  listing: string
} {
  const entries = [...readCodemodeStoreEntries(branch).entries()]
    .map(([key, json]) => ({ key, chars: key.length + json.length }))
    .sort((a, b) => b.chars - a.chars || a.key.localeCompare(b.key))
  const totalChars = entries.reduce((sum, item) => sum + item.chars, 0)
  if (entries.length === 0) return { count: 0, totalChars: 0, listing: '' }
  const shown: string[] = []
  let shownChars = 0
  let usedTextChars = 0
  for (const item of entries) {
    if (shown.length >= MAX_STORE_DIAGNOSTIC_KEYS) break
    const keyLiteral = JSON.stringify(item.key)
    const token = keyLiteral.length <= MAX_STORE_DIAGNOSTIC_KEY_CHARS
      ? `${keyLiteral} (${item.chars} chars)`
      : `${JSON.stringify(`${item.key.slice(0, 80)}...`)} [key length ${item.key.length} chars, truncated] (${item.chars} chars)`
    const extra = shown.length > 0 ? 2 : 0
    if (shown.length > 0 && usedTextChars + extra + token.length > MAX_STORE_DIAGNOSTIC_CHARS) break
    shown.push(token)
    shownChars += item.chars
    usedTextChars += extra + token.length
  }
  const remaining = entries.length - shown.length
  const remainingChars = totalChars - shownChars
  const suffix = remaining > 0 ? `, ... and ${remaining} more key${remaining === 1 ? '' : 's'} (${remainingChars} chars)` : ''
  return { count: entries.length, totalChars, listing: `${shown.join(', ')}${suffix}` }
}

/** 同时限制传给模型和落库的文本；富内容及原生执行详情保持原有形态。 */
export function limitCodemodeOutput(result: AgentToolResult<any>, limit: number): { result: AgentToolResult<any>; truncated: boolean } {
  let remaining = limit
  let truncated = false
  const content: AgentToolResult<any>['content'] = []
  for (const item of result.content) {
    const separator = content.length ? 1 : 0
    const size = item.type === 'text' ? Buffer.byteLength(item.text) : Buffer.byteLength(`[image:${item.mimeType}]`)
    if (separator + size <= remaining) {
      content.push(item)
      remaining -= separator + size
      continue
    }
    truncated = true
    if (item.type !== 'text') continue
    remaining = Math.max(0, remaining - separator)
    const bytes = Buffer.from(item.text, 'utf8')
    const marker = '\n[Keiko: output truncated]'
    const textBytes = Math.max(0, remaining - Buffer.byteLength(marker))
    let end = Math.min(textBytes, bytes.length)
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
    const text = remaining >= Buffer.byteLength(marker) ? bytes.subarray(0, end).toString('utf8') + marker : ''
    if (text) content.push({ ...item, text })
    remaining = 0
  }
  return { result: { ...result, content }, truncated }
}
