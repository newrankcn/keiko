import type { Message, Session } from '../domain/session.js'
import type { ToolCall, ToolResult } from '../domain/tool.js'
import type { ConversationContextAnchor, ConversationContextPrefixEntry } from '../domain/conversation-context-anchor.js'

export type { SessionRecordType } from '../domain/session-record.js'
export {
  CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
  CONVERSATION_CONTEXT_PREFIX_ID_PREFIX,
  isSyntheticContextPrefixEntryId,
  parseConversationContextAnchor,
  foldConversationContextPrefixEntries,
  type ConversationAssistantUsageSummary,
  type ConversationContextAnchor,
  type ConversationContextPrefixEntry,
} from '../domain/conversation-context-anchor.js'

/** 从完整物理历史读取的正文；不使用压缩后的模型上下文，也不触发执行。 */
export interface ConversationContent {
  sourceRef: string
  runId: string | null
  role: Message['role']
  content: string
  /** 与原始正文同记录保存的引用快照；不解析展开后的模型提示词。 */
  references?: readonly import('../domain/content-reference.js').ContentReference[]
  /** 用户确认的命令在原文中的位置。 */
  commandSpans?: readonly import('../domain/command.js').CommandSpan[]
  /** 与用户正文同记录保存的有序图片清单；Run 只投影初始输入，补充图片属于各自消息。 */
  attachments?: readonly import('../domain/attachment.js').ImageAttachment[]
  toolCalls?: readonly ToolCall[]
  toolCallId?: string
  /** 非模型参数记录只用于工具意图引用，不能替代正式助手消息。 */
  toolCallOnly?: true
  /** 宿主确认的完整结果；正文、差异与恢复信息从同库正文记录投影。 */
  toolResult?: ToolResult
}

/** 存储边界的原生 Entry；Pi SDK 类型只在适配器内部使用，宿主保存完整 JSON。 */
export interface ConversationEntry {
  id: string
  parentId: string | null
  type: string
  timestamp: string
  [key: string]: unknown
}

/** 宿主序列化图片的精确位置；只允许适配器识别的图片结构，不解释普通文本标记。 */
export interface ConversationAttachmentBinding {
  path: readonly (string | number)[]
  attachment: import('../domain/attachment.js').Attachment
}

/** 与正文同记录保存；进入 Pi 前还原图片并移除宿主清单。 */
export interface ConversationAttachmentManifest {
  version: 1
  bindings: readonly ConversationAttachmentBinding[]
}

/** 行 ID 使用十进制字符串，跨 JSON / JavaScript 边界不损失 SQLite 整数精度。 */
export interface ConversationEntryRecord {
  sourceRef: string
  runId: string | null
  entry: ConversationEntry
}

/** 历史兼容常量：早期全历史祖先占位类型，禁止作为真实 Entry 持久化落库。 */
export const CONVERSATION_CONTEXT_ANCESTOR_TYPE = 'keiko.context-ancestor'

/** 读取分支执行窗口时的可选定位参数；缺省时沿用该会话最新一条 Pi Entry 作为叶子。 */
export interface ConversationContextReadOptions {
  /** 指定目标分支叶子 Entry ID；传 null 表示切回空根位置，undefined 表示取最新 Pi Entry。 */
  leafEntryId?: string | null
}

/** O(1) 水位采样结果，用于热窗口缓存一致性校验与增量追平判断。 */
export interface ConversationContextWatermark {
  /** 该会话最新一条 Pi Entry 的 SQLite 行 ID；空会话为 null。 */
  latestRowId: string | null
  /** 当前目标分支叶子的 SQLite 行 ID；空窗口或根节点为 null。 */
  leafRowId: string | null
  /** 当前目标分支叶子的原生 Entry ID；空窗口或根节点为 null。 */
  leafEntryId: string | null
}

/**
 * 面向执行器的有界上下文窗口快照。
 * 存在安全压缩检查点时仅返回边界前折叠后的最小前置状态与窗口内真实 Entry（O(K)），
 * 完整物理 Entry 与历史查询仍保留在 SQLite。
 */
export interface ConversationContextWindow {
  latestRowId: string | null
  leafRowId: string | null
  leafEntryId: string | null
  /** 窗口首条真实 Entry 的 SQLite 行 ID；空窗口为 null。 */
  boundaryRowId: string | null
  /** 是否基于安全压缩检查点进行了前置截断。 */
  truncated: boolean
  /** 截断边界之前按原始拓扑序折叠的最小只读前置状态；未截断时为空数组。 */
  prefixEntries: readonly ConversationContextPrefixEntry[]
  /** 当前活跃分支从边界到叶子的有序真实 Entry，保留原 id 与 parentId。 */
  entries: readonly ConversationEntryRecord[]
}

/** 事务提交后的内存唤醒元信息；用于把高频流式 delta 与概览、控制面变更通知解耦。 */
export interface TransactionCommitNotice {
  /** 是否可能影响会话列表概览（新增/删除/改名/Run 活跃状态变化等）；默认 true，纯流式 delta 传 false。 */
  affectsOverview?: boolean
  /** 已知受影响的会话 ID；省略时唤醒所属 Agent 下的全部会话订阅者。 */
  sessionId?: string
  /** 仅包含流式正文或思考增量（model.text_delta / model.reasoning_delta），不改变会话模式、输入队列或任务组。 */
  deltasOnly?: boolean
}

/** 宿主提供同一受管 SQLite 连接；追加必须处于业务事务内，不能自行另开写连接。 */
export interface ConversationEntryStoragePort {
  transaction<T>(agentId: string, mutation: () => T, notice?: TransactionCommitNotice): T
  session(session: Pick<Session, 'id' | 'agentId'>): Pick<Session, 'id' | 'createdAt'>
  /**
   * 沿当前活跃分支叶子反向早停装载有界执行窗口：
   * 命中安全压缩检查点时仅加载保留区间与当前 Run 所需记录，并附带边界前折叠后的最小只读状态前缀；
   * 无安全检查点时返回该活跃分支的完整记录。返回值不用于历史展示或回写。
   */
  readContextWindow(
    session: Pick<Session, 'id' | 'agentId'>,
    runId: string,
    options?: ConversationContextReadOptions,
  ): ConversationContextWindow
  /** O(1) 查询会话当前 Pi Entry 水位与目标叶子位置，用于热窗口缓存校验。 */
  readContextWatermark(
    session: Pick<Session, 'id' | 'agentId'>,
    leafEntryId?: string | null,
  ): ConversationContextWatermark
  /** 读取指定行 ID 之后追加的 Pi Entry，用于热窗口缓存的增量追平。 */
  readEntriesAfter(
    session: Pick<Session, 'id' | 'agentId'>,
    afterRowId: string,
    limit?: number,
  ): readonly ConversationEntryRecord[]
  /** 在当前业务写事务中保存绑定到指定 compaction Entry 的不可变上下文锚点。 */
  saveContextAnchor(
    session: Pick<Session, 'id' | 'agentId'>,
    runId: string | null,
    anchor: ConversationContextAnchor,
  ): void
  /** 沿父链按需读取从 fromEntryId 回溯至 stopAtEntryId（不含）的有序真实 Entry，供分支摘要使用。 */
  readBranchRange(
    session: Pick<Session, 'id' | 'agentId'>,
    fromEntryId: string,
    stopAtEntryId: string | null,
  ): readonly ConversationEntryRecord[]
  read(session: Pick<Session, 'id' | 'agentId'>, query: {
    sourceRefs?: readonly string[]
    runId?: string
    entryId?: string
    /** 通过正式助手提交元数据定位包含该调用的原生消息，不扫描工具结果正文。 */
    committedToolCallId?: string
    afterId?: string
    limit?: number
    latest?: boolean
    contentOnly?: boolean
  }): readonly ConversationEntryRecord[]
  append(session: Pick<Session, 'id' | 'agentId'>, runId: string | null,
    entries: readonly ConversationEntry[]): readonly ConversationEntryRecord[]
  /** 编辑先由业务事务清除旧提交/工具引用，再修剪原生依赖并覆盖保留的输入。 */
  replaceInput(session: Pick<Session, 'id' | 'agentId'>, runId: string, sourceRef: string, input: string,
    references?: readonly import('../domain/content-reference.js').ContentReference[], attachments?: readonly import('../domain/attachment.js').ImageAttachment[], commandSpans?: readonly import('../domain/command.js').CommandSpan[]): void
}

/** 校验正文记录引用并精确转换为 SQLite 整数；不接受文件引用或非规范数字。 */
export function conversationRecordId(reference: string): bigint {
  if (!/^[1-9][0-9]*$/.test(reference)) throw Object.assign(new Error('Invalid conversation record reference'), { code: 'STORAGE_CONSISTENCY_ERROR' })
  const id = BigInt(reference)
  if (id > 9223372036854775807n) throw Object.assign(new Error('Conversation record reference is out of range'), { code: 'STORAGE_CONSISTENCY_ERROR' })
  return id
}

/** 正文与提交事实共用宿主事务；执行期只暂存尚未提交的完整 Pi Entry。 */
export interface ConversationContentPort {
  /** 在同步事务前完成目标 Session 待提交图片归档；不得跨会话等待，事务内不执行文件 I/O。 */
  prepare(agentId: string, sessionId: string): Promise<void>
  transaction<T>(agentId: string, mutation: () => T, notice?: TransactionCommitNotice): T
  /** 仅在业务事务中刷新该会话的待提交原生记录。 */
  flush(session: Pick<Session, 'id' | 'agentId'>, includeModelResponse?: boolean, inputRef?: string): void
  read(session: Pick<Session, 'id' | 'agentId'>): readonly ConversationContent[]
  /** 只查询命中引用的正文；空集合不读取历史。 */
  readReferences(session: Pick<Session, 'id' | 'agentId'>, sourceRefs: readonly string[]): readonly ConversationContent[]
  /** 在意图提交前保存实际执行参数；可复用完整原生 assistant Entry，子调用使用非模型 custom Entry。 */
  persistToolCall(session: Pick<Session, 'id' | 'agentId'>, runId: string, call: ToolCall): string
  /** 在结果提交前保存正文、错误、耗时与文件差异；重复提交复用相同引用，不自动重放工具。 */
  persistToolResult(session: Pick<Session, 'id' | 'agentId'>, runId: string, result: ToolResult): string
  /** 覆盖最后一轮原始输入并截去其模型上下文；调用前须确认执行器已完全退出。 */
  replaceInput(session: Pick<Session, 'id' | 'agentId'>, runId: string, sourceRef: string, input: string,
    references?: readonly import('../domain/content-reference.js').ContentReference[], attachments?: readonly import('../domain/attachment.js').ImageAttachment[], commandSpans?: readonly import('../domain/command.js').CommandSpan[]): void
  /** 完整模型消息必须已存在；原始输入与宿主确认可追加非模型 custom Entry，重试沿用原引用。 */
  persist(session: Pick<Session, 'id' | 'agentId'>, message: Message,
    usedRefs: readonly string[], requireNative: boolean, inputRef?: string): string
  /** 失效单个会话的内存热上下文窗口缓存（删除、重置或外部写入后调用）。 */
  invalidateSession(sessionId: string): void
  /** 失效指定 Agent 下全部会话的内存热上下文窗口缓存（关闭或隔离 Agent 库时调用）。 */
  invalidateAgent(agentId: string): void
}
