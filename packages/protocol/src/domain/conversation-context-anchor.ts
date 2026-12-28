/** 复用 run_events 存储压缩检查点前置折叠状态的内部记录类型；不进入 SSE 与正式历史。 */
export const CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE = 'conversation.context_anchor' as const

/** 内存中合成只读前置状态条目的保留 ID 前缀；禁止持久化落库或作为父引用。 */
export const CONVERSATION_CONTEXT_PREFIX_ID_PREFIX = 'keiko-prefix:'

const VIRTUAL_MODEL_API = 'pi-virtual'
const VIRTUAL_MODEL_STATE_CUSTOM_TYPE = 'pi.virtual-model-state'
const CODEMODE_STORE_CUSTOM_TYPE = 'codemode-store'
const RUN_MARKER_CUSTOM_TYPE = 'keiko.run'

/** 剥离正文后保留的助手消息用量元信息，供模型状态推导与 Prompt Cache 评估使用。 */
export interface ConversationAssistantUsageSummary {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
}

/** 压缩边界之前需跨检查点保留的最小只读状态条目，按原始拓扑先后顺序排列。 */
export type ConversationContextPrefixEntry =
  | {
    kind: 'thinking_level_change'
    timestamp: string
    thinkingLevel: string
  }
  | {
    kind: 'model_change'
    timestamp: string
    provider: string
    modelId: string
  }
  | {
    kind: 'assistant_model_state'
    timestamp: string
    provider: string
    model: string
    api: string
    stopReason: string
    messageTimestamp: number
    usage: ConversationAssistantUsageSummary
  }
  | {
    kind: 'virtual_model_state'
    timestamp: string
    provider: string
    modelId: string
    state: unknown
  }
  | {
    kind: 'codemode_store'
    timestamp: string
    set: Record<string, unknown>
  }
  | {
    kind: 'session_info'
    timestamp: string
    name?: string
  }
  | {
    kind: 'run_marker'
    timestamp: string
    runId: string
  }

/**
 * 绑定到单个 compaction Entry 的不可变上下文锚点。
 * 记录 firstKeptEntryId 之前已折叠的最小前置状态，支持多分支独立截断而无需遍历全历史。
 */
export interface ConversationContextAnchor {
  version: 1
  compactionEntryId: string
  firstKeptEntryId: string
  prefixEntries: readonly ConversationContextPrefixEntry[]
}

/** 判断 Entry ID 是否属于仅用于内存只读视图的合成前缀。 */
export function isSyntheticContextPrefixEntryId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(CONVERSATION_CONTEXT_PREFIX_ID_PREFIX)
}

/** 校验并规范化持久化的上下文锚点记录；结构非法时抛 STORAGE_CONSISTENCY_ERROR。 */
export function parseConversationContextAnchor(value: unknown): ConversationContextAnchor {
  if (!isObject(value)) throw anchorError('root')
  if (value.version !== 1) throw anchorError('version')
  if (!isNonEmptyString(value.compactionEntryId) || isSyntheticContextPrefixEntryId(value.compactionEntryId)) {
    throw anchorError('compactionEntryId')
  }
  if (!isNonEmptyString(value.firstKeptEntryId) || isSyntheticContextPrefixEntryId(value.firstKeptEntryId)) {
    throw anchorError('firstKeptEntryId')
  }
  if (!Array.isArray(value.prefixEntries)) throw anchorError('prefixEntries')
  const prefixEntries = value.prefixEntries.map((item, index) => parsePrefixEntry(item, index))
  return {
    version: 1,
    compactionEntryId: value.compactionEntryId,
    firstKeptEntryId: value.firstKeptEntryId,
    prefixEntries,
  }
}

/**
 * 将压缩保留边界之前的分支条目折叠为最小等价前置状态列表。
 * 保留模型切换与物理/虚拟助手响应之间的真实先后顺序，并聚合存活的 codemode-store 键值。
 */
export function foldConversationContextPrefixEntries(
  entries: readonly { type: string; timestamp: string; [key: string]: unknown }[],
): readonly ConversationContextPrefixEntry[] {
  let lastThinking: { index: number; entry: ConversationContextPrefixEntry } | undefined
  let lastModelChange: { index: number; entry: ConversationContextPrefixEntry } | undefined
  let lastAssistant: { index: number; entry: ConversationContextPrefixEntry } | undefined
  let lastPhysicalAssistant: { index: number; entry: ConversationContextPrefixEntry } | undefined
  let lastSessionInfo: { index: number; entry: ConversationContextPrefixEntry } | undefined
  let lastRunMarker: { index: number; entry: ConversationContextPrefixEntry } | undefined
  const virtualStates = new Map<string, { index: number; entry: ConversationContextPrefixEntry }>()
  const codemodeStore = new Map<string, unknown>()
  let lastCodemodeStoreIndex = -1
  let lastCodemodeStoreTimestamp = ''

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    const timestamp = isValidTimestamp(entry.timestamp) ? entry.timestamp : new Date(0).toISOString()

    if (entry.type === 'thinking_level_change' && typeof entry.thinkingLevel === 'string') {
      lastThinking = {
        index,
        entry: { kind: 'thinking_level_change', timestamp, thinkingLevel: entry.thinkingLevel },
      }
      continue
    }

    if (entry.type === 'model_change' && isNonEmptyString(entry.provider) && isNonEmptyString(entry.modelId)) {
      lastModelChange = {
        index,
        entry: { kind: 'model_change', timestamp, provider: entry.provider, modelId: entry.modelId },
      }
      continue
    }

    if (entry.type === 'message' && isObject(entry.message) && entry.message.role === 'assistant') {
      const msg = entry.message
      const provider = typeof msg.provider === 'string' ? msg.provider : ''
      const model = typeof msg.model === 'string' ? msg.model : ''
      const api = typeof msg.api === 'string' ? msg.api : ''
      const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : 'stop'
      const messageTimestamp = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
        ? msg.timestamp
        : Date.parse(timestamp)
      const usage = normalizeUsage(msg.usage)
      const projected: ConversationContextPrefixEntry = {
        kind: 'assistant_model_state',
        timestamp,
        provider,
        model,
        api,
        stopReason,
        messageTimestamp,
        usage,
      }
      lastAssistant = { index, entry: projected }
      if (api !== VIRTUAL_MODEL_API) {
        lastPhysicalAssistant = { index, entry: projected }
      }
      continue
    }

    if (entry.type === 'session_info') {
      lastSessionInfo = {
        index,
        entry: {
          kind: 'session_info',
          timestamp,
          ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
        },
      }
      continue
    }

    if (entry.type !== 'custom') continue

    if (entry.customType === VIRTUAL_MODEL_STATE_CUSTOM_TYPE && isObject(entry.data)) {
      const { provider, modelId, state } = entry.data
      if (isNonEmptyString(provider) && isNonEmptyString(modelId)) {
        virtualStates.set(`${provider}\u0000${modelId}`, {
          index,
          entry: { kind: 'virtual_model_state', timestamp, provider, modelId, state },
        })
      }
      continue
    }

    if (entry.customType === CODEMODE_STORE_CUSTOM_TYPE && isObject(entry.data)) {
      const { set, delete: deleted } = entry.data
      if (isObject(set) && Array.isArray(deleted) && deleted.every((key) => typeof key === 'string')) {
        for (const key of deleted) codemodeStore.delete(key)
        for (const [key, value] of Object.entries(set)) codemodeStore.set(key, value)
        lastCodemodeStoreIndex = index
        lastCodemodeStoreTimestamp = timestamp
      }
      continue
    }

    if (entry.customType === RUN_MARKER_CUSTOM_TYPE && isObject(entry.data) && isNonEmptyString(entry.data.runId)) {
      lastRunMarker = {
        index,
        entry: { kind: 'run_marker', timestamp, runId: entry.data.runId },
      }
    }
  }

  const ordered: Array<{ index: number; entry: ConversationContextPrefixEntry }> = []
  if (lastThinking) ordered.push(lastThinking)
  if (lastModelChange) ordered.push(lastModelChange)
  if (lastPhysicalAssistant && lastPhysicalAssistant.index !== lastAssistant?.index) {
    ordered.push(lastPhysicalAssistant)
  }
  if (lastAssistant) ordered.push(lastAssistant)
  if (lastSessionInfo) ordered.push(lastSessionInfo)
  if (lastRunMarker) ordered.push(lastRunMarker)
  for (const state of virtualStates.values()) ordered.push(state)
  if (codemodeStore.size > 0 && lastCodemodeStoreIndex >= 0) {
    ordered.push({
      index: lastCodemodeStoreIndex,
      entry: {
        kind: 'codemode_store',
        timestamp: lastCodemodeStoreTimestamp,
        set: Object.fromEntries(codemodeStore.entries()),
      },
    })
  }
  ordered.sort((left, right) => left.index - right.index)
  return ordered.map((item) => item.entry)
}

function anchorError(reason: string): Error & { code: string } {
  return Object.assign(new Error(`Invalid conversation context anchor: ${reason}`), {
    code: 'STORAGE_CONSISTENCY_ERROR',
  })
}

function parsePrefixEntry(
  value: unknown,
  index: number,
): ConversationContextPrefixEntry {
  if (!isObject(value)) throw anchorError(`prefixEntries[${index}]`)
  const kind = value.kind
  if (!isValidTimestamp(value.timestamp)) throw anchorError(`prefixEntries[${index}].timestamp`)
  const timestamp = value.timestamp
  switch (kind) {
    case 'thinking_level_change':
      if (typeof value.thinkingLevel !== 'string') throw anchorError(`prefixEntries[${index}].thinkingLevel`)
      return { kind, timestamp, thinkingLevel: value.thinkingLevel }
    case 'model_change':
      if (!isNonEmptyString(value.provider) || !isNonEmptyString(value.modelId)) throw anchorError(`prefixEntries[${index}].model`)
      return { kind, timestamp, provider: value.provider, modelId: value.modelId }
    case 'assistant_model_state':
      if (
        typeof value.provider !== 'string' ||
        typeof value.model !== 'string' ||
        typeof value.api !== 'string' ||
        typeof value.stopReason !== 'string' ||
        typeof value.messageTimestamp !== 'number' ||
        !Number.isFinite(value.messageTimestamp)
      ) {
        throw anchorError(`prefixEntries[${index}].assistant`)
      }
      return {
        kind,
        timestamp,
        provider: value.provider,
        model: value.model,
        api: value.api,
        stopReason: value.stopReason,
        messageTimestamp: value.messageTimestamp,
        usage: parseUsage(value.usage, `prefixEntries[${index}].usage`),
      }
    case 'virtual_model_state':
      if (!isNonEmptyString(value.provider) || !isNonEmptyString(value.modelId)) {
        throw anchorError(`prefixEntries[${index}].virtualModel`)
      }
      return { kind, timestamp, provider: value.provider, modelId: value.modelId, state: value.state }
    case 'codemode_store':
      if (!isObject(value.set)) throw anchorError(`prefixEntries[${index}].set`)
      return { kind, timestamp, set: value.set }
    case 'session_info':
      if (value.name !== undefined && typeof value.name !== 'string') throw anchorError(`prefixEntries[${index}].name`)
      return { kind, timestamp, ...(value.name !== undefined ? { name: value.name } : {}) }
    case 'run_marker':
      if (!isNonEmptyString(value.runId)) throw anchorError(`prefixEntries[${index}].runId`)
      return { kind, timestamp, runId: value.runId }
    default:
      throw anchorError(`prefixEntries[${index}].kind`)
  }
}

function parseUsage(
  value: unknown,
  path: string,
): ConversationAssistantUsageSummary {
  if (!isObject(value) || !isObject(value.cost)) throw anchorError(path)
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const
  for (const field of fields) {
    if (typeof value[field] !== 'number' || !Number.isFinite(value[field])) throw anchorError(`${path}.${field}`)
  }
  const costFields = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const
  for (const field of costFields) {
    if (typeof value.cost[field] !== 'number' || !Number.isFinite(value.cost[field])) throw anchorError(`${path}.cost.${field}`)
  }
  return {
    input: value.input as number,
    output: value.output as number,
    cacheRead: value.cacheRead as number,
    cacheWrite: value.cacheWrite as number,
    totalTokens: value.totalTokens as number,
    cost: {
      input: value.cost.input as number,
      output: value.cost.output as number,
      cacheRead: value.cost.cacheRead as number,
      cacheWrite: value.cost.cacheWrite as number,
      total: value.cost.total as number,
    },
  }
}

function normalizeUsage(value: unknown): ConversationAssistantUsageSummary {
  const usage = isObject(value) ? value : {}
  const cost = isObject(usage.cost) ? usage.cost : {}
  const num = (candidate: unknown): number => typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : 0
  return {
    input: num(usage.input),
    output: num(usage.output),
    cacheRead: num(usage.cacheRead),
    cacheWrite: num(usage.cacheWrite),
    totalTokens: num(usage.totalTokens),
    cost: {
      input: num(cost.input),
      output: num(cost.output),
      cacheRead: num(cost.cacheRead),
      cacheWrite: num(cost.cacheWrite),
      total: num(cost.total),
    },
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isValidTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value))
}
