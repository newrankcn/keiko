import type { Message, Session } from '../domain/session.js'
import type { ToolCall, ToolResult } from '../domain/tool.js'

export type { SessionRecordType } from '../domain/session-record.js'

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

/** 仅用于执行快照的无正文祖先；保留原生身份与父链，禁止作为真实 Entry 追加落库。 */
export const CONVERSATION_CONTEXT_ANCESTOR_TYPE = 'keiko.context-ancestor'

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
   * 读取执行快照：安全压缩边界之前的旧正文使用只读祖先占位，原 ID、父链及叶子不变。
   * 必须保留有效上下文、模型状态与当前 Run 的完整恢复记录；无安全检查点时读取完整历史。
   * 返回值不用于历史展示或回写；完整物理 Entry 仍通过 read 查询。
   */
  readContext(session: Pick<Session, 'id' | 'agentId'>, runId: string): readonly ConversationEntryRecord[]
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
}
