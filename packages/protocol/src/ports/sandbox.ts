import type { FileAttachment, FileAttachmentCategory, SessionFilePage, SessionFileQuery } from '../domain/attachment.js'
import type {
  SandboxCapabilitySummary,
  SandboxEffectiveLimits,
  SandboxResetNotice,
  SandboxResetReason,
  StagedSandboxFileRef,
} from '../domain/sandbox.js'
import type { Session } from '../domain/session.js'

/** 实例级沙盒能力探测与执行前复核端口。 */
export interface SandboxCapabilityPort {
  /** 返回非敏感的沙盒能力摘要；不暴露宿主路径。 */
  getSummary(): SandboxCapabilitySummary
  /** 返回当前生效限额（无论沙盒是否可用均返回解析后的数值）。 */
  getEffectiveLimits(): SandboxEffectiveLimits
  /** 保存沙盒配置或发起沙盒执行前复核能力；不可用时抛出带稳定原因码的错误。 */
  assertAvailable(): void
  /** 重新执行实例级沙盒自检并热刷新缓存摘要；非 Linux 或显式关闭时直接返回当前结果。 */
  reprobe?(): Promise<SandboxCapabilitySummary>
}

/** MCP 大结果与沙盒产物暂存端口（在存储锁外落同盘 .staging，由上层同事务发布）。 */
export interface SandboxFileStagingPort {
  /** 将已脱敏的完整 MCP structuredContent 暂存为只读 JSON 文件，返回待提交句柄。 */
  stageMcpStructuredResult(input: {
    agentId: string
    sessionId: string
    runId: string
    toolCallId: string
    serverId: string
    toolName: string
    value: unknown
    displayName?: string
  }): Promise<StagedSandboxFileRef>
  /** 将沙盒脚本正文或 Python /outputs 产物暂存至同盘 .staging，返回待提交句柄。 */
  stageSandboxOutputFile(input: {
    agentId: string
    sessionId: string
    runId: string
    toolCallId: string
    category: Extract<FileAttachmentCategory, 'script' | 'report'>
    fileName: string
    mimeType: string
    bytes: Buffer
    summary?: Record<string, unknown>
  }): Promise<StagedSandboxFileRef>
  /** 丢弃尚未进入 ready 的暂存文件（取消、失败或异常回滚时清理）。 */
  discardStagedFiles(session: Pick<Session, 'id' | 'agentId'>, fileIds: readonly string[]): Promise<void>
}

/** 会话级沙盒文件存储端口（复用 Agent 库 attachments 表 kind='file'）。 */
export interface SandboxFileStorePort extends SandboxFileStagingPort {
  /** 列出指定会话全部已提交的独立资源，不返回聊天副本。 */
  listFiles(sessionId: string): Promise<readonly FileAttachment[]>
  /** 按稳定游标分页；不传参数的旧 listFiles 仍返回完整列表。 */
  listFilePage(sessionId: string, query: SessionFileQuery): Promise<SessionFilePage>
  /** 任务前上传通用数据文件并立即发布为 ready；支持 Idempotency-Key 去重。 */
  uploadFile(input: {
    sessionId: string
    fileName: string
    mimeType: string
    bytes: Buffer
    idempotencyKey?: string
  }): Promise<FileAttachment>
  /** 按 ID 读取已提交文件字节与元数据。 */
  readFileContent(sessionId: string, fileId: string): Promise<{ bytes: Buffer; attachment: FileAttachment }>
}

/** 沙盒 Python 脚本执行入参。 */
export interface SandboxPythonExecuteInput {
  agentId: string
  sessionId: string
  runId: string
  toolCallId: string
  code: string
  /** 可选：显式声明需要从 /outputs/ 交回宿主提交的相对文件名列表。 */
  outputFiles?: readonly string[]
  /** 综合 Agent 限额与沙盒上限计算出的有效超时（毫秒）。 */
  timeoutMs: number
  /** 输出文本截断上限（字节）。 */
  maxOutputBytes: number
  signal: AbortSignal
}

/** 沙盒 Python 脚本执行结果（含暂存待提交文件列表及可能的重置提示）。 */
export interface SandboxPythonExecuteOutput {
  status: 'succeeded' | 'failed'
  stdout: string
  stderr: string
  errorCode?: string
  isTruncated: boolean
  durationMs: number
  /** 宿主已落盘暂存的脚本与报告文件句柄；需与工具结果同事务提交。 */
  stagedFiles: readonly StagedSandboxFileRef[]
  /** 若本次调用前旧解释器曾被回收或重置，携带明确提示。 */
  resetNotice?: SandboxResetNotice
}

/** 本地沙盒 Python 解释器池端口；由 KeikoApp 显式装配，Pi Runtime 不直接依赖 Linux 实现。 */
export interface SandboxExecutorPort {
  /** 在独立会话隔离进程中执行 Python 脚本。 */
  executePython(input: SandboxPythonExecuteInput): Promise<SandboxPythonExecuteOutput>
  /** 回收指定 Agent 下全部空闲沙盒解释器（如切换 executionMode 后）。 */
  reclaimAgentIdle(agentId: string): Promise<void>
  /** 销毁指定会话的解释器并记录重置原因。 */
  destroySession(sessionId: string, reason: SandboxResetReason): Promise<void>
  /** 判断指定会话是否存在正在执行或收口中的沙盒进程。 */
  isSessionActive(sessionId: string): boolean
  /** 停机时终止全部沙盒解释器并等待退出。 */
  stop(): Promise<void>
}
