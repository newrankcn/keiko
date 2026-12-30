/** 工具副作用分类。 */
export type ToolEffect = 'read' | 'write' | 'execute'

/** Keiko 内部工具定义；模型侧名称由运行时统一投影，不作为授权身份。 */
export interface ToolDefinition {
  /** 稳定工具名称（如 Pi 原生 `read`、`write`、`bash`）。 */
  name: string
  /** 工具描述。 */
  description: string
  /** JSON Schema 参数结构。 */
  parameters: Record<string, unknown>
  /** 副作用分类。 */
  effect: ToolEffect
}

/** 模型完整提交后的工具调用指令。 */
export interface ToolCall {
  /** 唯一调用标识。 */
  toolCallId: string
  /** Keiko 内部稳定工具名；模型返回的名称须先经精确映射。 */
  name: string
  /** JSON 格式的参数字符串。 */
  arguments: string
}

/** 一次原生文件操作的实际差异；大文件或无法读取旧内容时不补造行数与补丁。 */
export interface ToolFileChange {
  /** 规范化绝对路径，用于同一 Run 内合并文件。 */
  path: string
  kind: 'added' | 'modified'
  additions: number | null
  deletions: number | null
  patch: string | null
  patchTruncated: boolean
}

/** 工具执行结果。 */
export interface ToolResult {
  /** 调用的 toolCallId。 */
  toolCallId: string
  /** 执行成功与否。 */
  status: 'succeeded' | 'failed'
  /** 规范化文本或序列化输出。 */
  output: string
  /** 规范化错误码（若失败）。 */
  errorCode?: string
  /** 输出是否发生截断。 */
  isTruncated: boolean
  /** 执行耗时（毫秒）。 */
  durationMs: number
  /** 原生 edit/write 的历史差异；null 表示确认无内容变化，省略表示未采集。 */
  fileChange?: ToolFileChange | null
  /** 非模型子调用的图片或会话文件描述；正文不内联大文件，文件随所属 Session 保存。 */
  attachments?: readonly import('./attachment.js').Attachment[]
  /** 仅在来源调用与受管文件同事务提交成功后保存；普通结果不得伪造。 */
  fileRef?: import('./session-file.js').FileRef
  /** 仅进程内暂存句柄：待与结果同事务发布的文件 ID，不直接持久化。 */
  stagedFileIds?: readonly string[]
  /** 沙盒解释器重置提示；若存在则一并呈现给用户与模型。 */
  sandboxResetNotice?: import('./sandbox.js').SandboxResetNotice
}

/** 活动模型会话可消费的最小富工具结果；持久化结果从 Session 的 SQLite Entry 投影。 */
export type ToolResultContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

/** 工具网关分发响应：执行完毕返回结果，或需审批返回 approvalId。 */
export type ToolDispatch =
  | { type: 'result'; result: ToolResult; content?: readonly ToolResultContent[] }
  | { type: 'approval_required'; approvalId: string }
  | { type: 'input_required'; question: import('./question.js').RunQuestion }

/** 工具持久化调用记录状态。 */
export type ToolInvocationStatus =
  | 'pending'
  | 'waiting_approval'
  | 'waiting_input'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'unknown'
