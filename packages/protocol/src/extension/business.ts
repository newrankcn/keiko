import type * as D from '../domain/index.js'
import type * as G from '../gateway/index.js'
import type { IdempotentOptions, ListResult, RequestOptions } from './common.js'

/** 所有未分页查询返回完整列表，不以隐含上限静默截断。 */
export type AgentQuery = Readonly<Record<string, never>>
export interface AgentList extends ListResult<G.AgentSummary> { defaultAgentId: string }
export type AssignAgentModelInput = G.UpdateAgentModelInput
export type SetAgentAccessModeInput = G.UpdateAgentAccessModeInput
export type DeleteAgentConfirmation = Pick<G.DeleteAgentInput, 'impactRevision'>
export type CreateSessionInput = G.CreateSessionOptions
/** 游标是不透明字符串；缺省查询沿用宿主业务范围。 */
export interface SessionQuery { agentId?: string; projectId?: string; cursor?: string; limit?: number }
export interface SessionSummaryQuery extends SessionQuery { all?: boolean }
export type ConversationQuery = G.ConversationPageInput
export interface MessageQuery { after?: string; limit?: number }
/** 来源、Agent 与执行配置由宿主解析，不接受调用方伪造。 */
export interface StartRunInput extends G.StartRunRequest { sessionId: string }
export type EditRunInput = G.EditRunRequest
export interface RunDetails { run: D.Run; pendingApproval: D.Approval | null; pendingQuestion: D.RunQuestion | null }
/** 事件 type 决定 data 的判别联合；序号只用于同一 Run 内续读。 */
export type RunEvent = D.TypedRunEvent
export type RunEventPage = Omit<G.RunEventPage, 'events'> & { events: readonly RunEvent[] }
export interface RunEventQuery { after?: number; limit?: number }
export interface RunWatchInput { after?: number }
export interface EditQueuedInput extends G.EditSessionInputRequest { inputRef: string }
export interface CancelQueuedInput { inputRef: string; revision: number }
export interface SteerQueuedInput extends G.SteerSessionInputRequest { inputRef: string }
export type AnswerQuestionInput = D.ResolveQuestionInput & { runId: string; questionId: string }
/** 二进制独立计量，不转换为公开 JSON 数组或 Base64 参数。 */
export interface BinaryContent { bytes: Uint8Array; mimeType: string; fileName?: string }
/** 旧图片上传类型保留为别名，返回值仍须按 kind 收窄。 */
export type ImageUploadInput = AttachmentUploadInput
/** 名称与 MIME 仅作提示，最终类型由宿主检查二进制。 */
export interface AttachmentUploadInput { fileName: string; mimeType: string; bytes: Uint8Array }
export interface SessionFileUploadInput { fileName: string; mimeType: string; bytes: Uint8Array }
export type ImageLimits = typeof D.CHAT_IMAGE_LIMITS
export interface ProjectQuery { agentId?: string }
export interface WorktreeTarget { path: string }
/** 已有会话的目录访问偏好从宿主读取，显式 permissionMode 只供草稿。 */
export interface WorkspaceTarget extends G.DirectoryAccessContext { agentId: string; path: string }
export interface FileMentionQuery extends WorkspaceTarget { query?: string }
export interface FilePreviewInput extends G.DirectoryAccessContext { agentId: string; directory: string; filePath: string }
export interface PickDirectoryInput { prompt: string }
export interface DirectoryPickResult { path: string | null; cancelled: boolean }
export interface SkillQuery extends G.DirectoryAccessContext { directory?: string | null }
/** 凭据只返回存在性；禁止将管理接口的 apiKey 回显到公开 API。 */
export type ModelProviderView = Omit<G.ModelProviderView, 'apiKey'>
export interface DeleteMcpServerInput { expectedVersion: number }
export interface McpServerDetails { server: G.McpServerView; tools: D.McpToolDescriptor[] }
export interface McpConnectionResult { protocolVersion: string; serverName?: string }
export interface McpToolCatalog { catalogStatus: G.McpServerView['catalogStatus']; tools: D.McpToolDescriptor[] }
export interface McpDiscoveryResult { tools: D.McpToolDescriptor[]; warnings: string[] }
export interface CurationQuery { before?: string; limit?: number }
export interface CurationList extends ListResult<G.CurationJobSummary> { control: G.CurationControlSummary }
export interface CurationRevision { expectedRevision: string }
/** 保存与在线应用分别表达；applyErrorCode 不会抹除已保存的修订事实。 */
export type WecomChannelConfigurationResult = G.WecomChannelConfiguration
/** 扩展 Job 仅开放 Agent 删除，不能用任意 type 获取系统任务。 */
export type JobListInput = Omit<G.JobListInput, 'type'> & { type?: 'agent.delete' }
export interface TracePageQuery { cursor?: string; limit?: number }
export interface SpanPageQuery { cursor?: string; limit?: number }
export interface TelemetryEventQuery { after?: number; limit?: number }

/** Host 扩展可读取的当前 Gateway 实例状态摘要。 */
export interface GatewayStatusSummary {
  /** 数据目录的持久实例 ID，重启后保持不变。 */
  readonly instanceId: string
  /** 当前运行的 Gateway 版本。 */
  readonly version: string
  /** Gateway 进程的生命周期状态。 */
  readonly state: G.GatewayState
  /** Gateway 所在操作系统平台。 */
  readonly platform?: D.SandboxPlatform
  /** 实例级本地沙盒能力摘要。 */
  readonly sandbox?: D.SandboxCapabilitySummary
}

/** 内置业务 API 使用确定的输入和结果，传输路径与认证材料不属于作者契约。 */
export interface ExtensionBusinessApi {
  /** Agent 配置管理不改变已接管的执行快照。 */
  agents: {
    /** 基础只读；摘要和默认目标 */
    list(query: AgentQuery, options?: RequestOptions): Promise<AgentList>
    /** 基础只读；结构化有效配置 */
    get(agentId: string, options?: RequestOptions): Promise<G.AgentConfigurationView>
    /** agent:manage；初始化后登记，可立即创建会话 */
    create(input: G.CreateAgentInput, options?: RequestOptions): Promise<G.AgentConfigurationView>
    /** agent:manage；全量校验后原子保存提交字段 */
    update(agentId: string, input: G.UpdateAgentConfigurationInput, options?: RequestOptions): Promise<G.AgentConfigurationView>
    /** agent:manage；input.modelId 必须已启用 */
    setModel(agentId: string, input: AssignAgentModelInput, options?: RequestOptions): Promise<G.AgentSummary>
    /** agent:manage；input.accessMode 对后续执行生效 */
    setAccessMode(agentId: string, input: SetAgentAccessModeInput, options?: RequestOptions): Promise<G.AgentSummary>
    /** agent:manage；检查删除范围与影响修订 */
    previewDeletion(agentId: string, options?: RequestOptions): Promise<G.AgentDeletionPreview>
    /** agent:manage；input.impactRevision 必填，等待实际清理 */
    delete(agentId: string, input: DeleteAgentConfirmation, options: IdempotentOptions): Promise<G.JobSummary>
    instructions: {
      /** 基础只读；Agent 专属 AGENTS.md */
      get(agentId: string, options?: RequestOptions): Promise<G.AgentInstructionsDocument>
      /** agent:manage；正文及 expectedRevision */
      update(agentId: string, input: G.UpdateAgentInstructionsInput, options?: RequestOptions): Promise<G.AgentInstructionsDocument>
    }
  }
  /** 会话来源与归属由统一业务服务校验；inputRef 保留字符串身份。 */
  sessions: {
    /** 基础只读；支持 Agent/项目筛选和有界分页 */
    list(query: SessionQuery, options?: RequestOptions): Promise<ListResult<G.SessionListItem>>
    /** 基础只读；摘要读取 */
    listSummaries(query: SessionSummaryQuery, options?: RequestOptions): Promise<ListResult<G.SessionSummaryItem>>
    /** 基础只读；实体、路由和入口能力 */
    get(sessionId: string, options?: RequestOptions): Promise<G.SessionRouteResponse>
    /** 基础只读；稳定逻辑寻址 */
    findByKey(sessionKey: D.SessionKey, options?: RequestOptions): Promise<G.SessionRouteResponse>
    /** chat:write（启用或继承 full 模式另需 chat:full_access）；同次提交复用键 */
    create(input: CreateSessionInput, options: IdempotentOptions): Promise<D.Session>
    /** chat:write（启用或恢复继承 full 模式另需 chat:full_access）；偏好及标题更新 */
    update(sessionId: string, input: D.UpdateSessionInput, options?: RequestOptions): Promise<D.Session>
    /** chat:write；关闭队列并按统一业务清理 */
    delete(sessionId: string, options?: RequestOptions): Promise<void>
    /** 基础只读；历史展示快照 */
    getConversation(sessionId: string, input: ConversationQuery, options?: RequestOptions): Promise<G.ConversationSnapshot>
    /** 基础只读；精确字符串记录 ID 游标 */
    listMessages(sessionId: string, input: MessageQuery, options?: RequestOptions): Promise<ListResult<G.SessionMessageView>>
    /** 基础只读；列出本会话已提交的通用/沙盒文件附件 */
    listFiles(sessionId: string, options?: RequestOptions): Promise<ListResult<D.FileAttachment>>
    /** 基础只读；有界分页读取，与全量接口分开。 */
    listFilePage(sessionId: string, query: D.SessionFileQuery, options?: RequestOptions): Promise<D.SessionFilePage>
    /** chat:write；向本会话上传通用/沙盒数据文件（受 IPC 二进制输入上限约束） */
    uploadFile(sessionId: string, input: SessionFileUploadInput, options: IdempotentOptions): Promise<D.FileAttachment>
    inputs: {
      /** 基础只读；完整队列快照 */
      get(sessionId: string, options?: RequestOptions): Promise<D.SessionInputSnapshot>
      /** chat:write（full 会话另需 chat:full_access）；inputRef 是字符串，可能立即送达 */
      enqueue(sessionId: string, input: D.SubmitSessionInput, options: IdempotentOptions): Promise<G.SessionInputResponse>
      /** chat:write（full 会话另需 chat:full_access）；inputRef、revision 和编辑字段 */
      edit(sessionId: string, input: EditQueuedInput, options?: RequestOptions): Promise<D.SessionInputSnapshot>
      /** chat:write；inputRef、revision */
      cancel(sessionId: string, input: CancelQueuedInput, options?: RequestOptions): Promise<D.SessionInputSnapshot>
      /** chat:write（full 会话另需 chat:full_access）；inputRef、revision、明确目标及原业务校验 */
      steer(sessionId: string, input: SteerQueuedInput, options?: RequestOptions): Promise<D.SessionInputSnapshot>
      /** chat:write（full 会话另需 chat:full_access）；恢复自动发送，不改变历史事实 */
      resume(sessionId: string, options?: RequestOptions): Promise<D.SessionInputSnapshot>
      /** 基础只读；先交付快照，再合并最新变化 */
      watch(sessionId: string, options?: RequestOptions): AsyncIterable<D.SessionInputSnapshot>
    }
  }
  /** 创建受理不表示完成；同 Session 单活跃、终态及工具审批约束仍由宿主执行。 */
  runs: {
    /** chat:write（full 会话另需 chat:full_access）；创建原 Session 的一轮执行 */
    start(input: StartRunInput, options: IdempotentOptions): Promise<D.RunHandle>
    /** 基础只读；状态、待审批及待答问题 */
    get(runId: string, options?: RequestOptions): Promise<RunDetails>
    /** chat:write（full 会话另需 chat:full_access）；编辑最后一轮并重新生成 */
    edit(runId: string, input: EditRunInput, options: IdempotentOptions): Promise<D.RunHandle>
    /** chat:write（full 会话另需 chat:full_access）；继续最后一轮失败/停止的原 Run */
    continue(runId: string, options: IdempotentOptions): Promise<D.RunHandle>
    /** chat:write；请求取消，等待状态变化核对 */
    cancel(runId: string, options?: RequestOptions): Promise<D.RunHandle>
    /** chat:write（full 会话另需 chat:full_access）；恢复可恢复的未结束执行，受原准入限制 */
    resume(runId: string, options?: RequestOptions): Promise<D.RunHandle>
    /** 基础只读；读取已持久化 JSON 事件页 */
    listEvents(runId: string, input: RunEventQuery, options?: RequestOptions): Promise<RunEventPage>
    /** 基础只读；从 seq 水位读取并监听到本次终态 */
    watch(runId: string, input: RunWatchInput, options?: RequestOptions): AsyncIterable<RunEvent>
  }
  approvals: { /** chat:approve；提交真实用户决定 */
               resolve(approvalId: string, input: D.ApprovalDecision, options?: RequestOptions): Promise<D.Approval> }
  questions: { /** chat:write；runId、questionId、答案或显式 skip */
               answer(input: AnswerQuestionInput, options?: RequestOptions): Promise<D.RunQuestion> }
  /** 计划和附件沿用所属 Session 的资源与生命周期校验。 */
  plans: {
    /** 基础只读；会话计划目录 */
    list(sessionId: string, options?: RequestOptions): Promise<ListResult<D.SessionPlanSummary>>
    /** 基础只读；Markdown 正文及修订 */
    get(sessionId: string, planId: string, options?: RequestOptions): Promise<D.SessionPlanDocument>
    /** 基础只读；导出原 Markdown */
    download(sessionId: string, planId: string, options?: RequestOptions): Promise<BinaryContent>
  }
  attachments: {
    /** 基础只读；保留旧图片视图，attachmentLimits 为统一限制 */
    getLimits(options?: RequestOptions): Promise<ImageLimits & { attachmentLimits: typeof D.CHAT_ATTACHMENT_LIMITS }>
    /** chat:write；二进制独立传输预算 */
    upload(sessionId: string, input: AttachmentUploadInput, options?: RequestOptions): Promise<D.ChatAttachment>
    /** 基础只读；按 Session 鉴权读取 */
    get(sessionId: string, attachmentId: string, options?: RequestOptions): Promise<BinaryContent>
  }
  /** 项目删除不等于删除物理目录。 */
  projects: {
    /** 基础只读；按 Agent 范围查询 */
    list(query: ProjectQuery, options?: RequestOptions): Promise<ListResult<D.Project>>
    /** 基础只读 */
    get(projectId: string, options?: RequestOptions): Promise<D.Project>
    /** project:write；登记目录与资料 */
    create(input: D.CreateProjectInput, options?: RequestOptions): Promise<D.Project>
    /** project:write；只合并提交字段 */
    update(projectId: string, input: D.UpdateProjectInput, options?: RequestOptions): Promise<D.Project>
    /** project:write；归属会话受统一占用与删除规则约束 */
    delete(projectId: string, options?: RequestOptions): Promise<void>
  }
  /** 工作树以 Git 事实为准，预览修订与在途引用在实际删除时复核。 */
  worktrees: {
    /** 基础只读；包含支持状态、建议路径和工作树状态 */
    list(projectId: string, options?: RequestOptions): Promise<D.ProjectWorktrees>
    /** project:write；新分支和目标目录校验 */
    create(projectId: string, input: D.CreateProjectWorktreeInput, options?: RequestOptions): Promise<D.GitWorktree>
    /** project:write；input.path 指向目标工作树 */
    previewDeletion(projectId: string, input: WorktreeTarget, options?: RequestOptions): Promise<D.WorktreeRemovalPreview>
    /** project:write；确认预览修订后无 force 删除 */
    delete(projectId: string, input: D.RemoveProjectWorktreeInput, options?: RequestOptions): Promise<void>
  }
  workspace: {
    /** 基础只读（以 full 模式浏览目录另需 chat:full_access） */
    getGitStatus(input: WorkspaceTarget, options?: RequestOptions): Promise<G.GitStatus>
    /** 基础只读（以 full 模式浏览目录另需 chat:full_access）；有界路径候选，不读取正文 */
    listFileMentions(input: FileMentionQuery, options?: RequestOptions): Promise<G.FileMentionList>
    /** 基础只读（以 full 模式浏览目录另需 chat:full_access）；目录和文件授权、大小及类型限制 */
    previewFile(input: FilePreviewInput, options?: RequestOptions): Promise<G.FilePreview>
    /** chat:write | project:write | agent:manage；必须有明确用户交互 */
    pickDirectory(input: PickDirectoryInput, options?: RequestOptions): Promise<DirectoryPickResult>
  }
  skills: { /** 基础只读（以 full 模式解析目录另需 chat:full_access）；只读摘要和诊断 */
            list(agentId: string, input: SkillQuery, options?: RequestOptions): Promise<G.SkillListResponse> }
  /** 供应商凭据只写；模型绑定通过 agents.setModel 修改。 */
  models: {
    providers: {
      /** 基础只读；脱敏摘要 */
      list(options?: RequestOptions): Promise<ListResult<ModelProviderView>>
      /** provider:manage */
      create(input: G.CreateModelProviderInput, options?: RequestOptions): Promise<ModelProviderView>
      /** provider:manage；凭据只写，返回掩码/是否配置 */
      update(providerId: string, input: G.UpdateModelProviderInput, options?: RequestOptions): Promise<ModelProviderView>
      /** provider:manage；受 Agent 引用约束 */
      delete(providerId: string, options?: RequestOptions): Promise<void>
      /** provider:manage；连接远端供应商 */
      discover(providerId: string, options?: RequestOptions): Promise<ListResult<G.DiscoveredModel>>
    }
    /** provider:manage */
    create(providerId: string, input: G.CreateModelConfigInput, options?: RequestOptions): Promise<G.ModelConfigView>
    /** provider:manage */
    update(providerId: string, modelId: string, input: G.UpdateModelConfigInput, options?: RequestOptions): Promise<G.ModelConfigView>
    /** provider:manage */
    delete(providerId: string, modelId: string, options?: RequestOptions): Promise<void>
    /** 基础只读 */
    getThinkingDefaults(providerId: string, modelId: string, options?: RequestOptions): Promise<G.ModelThinkingDefaults>
  }
  /** 管理 API 不提供绕过 Run 工具链的 MCP execute。 */
  mcp: {
    servers: {
      /** 基础只读；脱敏配置及状态 */
      list(options?: RequestOptions): Promise<ListResult<G.McpServerView>>
      /** 基础只读；配置与缓存工具摘要 */
      get(serverId: string, options?: RequestOptions): Promise<McpServerDetails>
      /** mcp:manage */
      create(input: G.CreateMcpServerInput, options?: RequestOptions): Promise<G.McpServerView>
      /** mcp:manage；expectedVersion、凭据只写 */
      update(serverId: string, input: G.UpdateMcpServerInput, options?: RequestOptions): Promise<G.McpServerView>
      /** mcp:manage；expectedVersion 及活动引用保护 */
      delete(serverId: string, input: DeleteMcpServerInput, options?: RequestOptions): Promise<void>
      /** mcp:manage；有界连接测试 */
      test(serverId: string, options?: RequestOptions): Promise<McpConnectionResult>
    }
    tools: {
      /** 基础只读；缓存目录与目录状态 */
      list(serverId: string, options?: RequestOptions): Promise<McpToolCatalog>
      /** mcp:manage；远端发现、结果及警告 */
      refresh(serverId: string, options?: RequestOptions): Promise<McpDiscoveryResult>
    }
  }
  /** Markdown 路径是 Agent 逻辑路径，不能用于任意宿主文件访问。 */
  memory: {
    /** memory:manage；有效能力、路径摘要、预算 */
    getInfo(agentId: string, options?: RequestOptions): Promise<G.MemoryInfo>
    documents: {
      /** memory:manage */
      list(agentId: string, options?: RequestOptions): Promise<ListResult<G.MemoryDocumentSummary>>
      /** memory:manage；完整正文和 revision */
      get(agentId: string, path: string, options?: RequestOptions): Promise<G.MemoryDocument>
      /** memory:manage；expectedRevision、路径及字节限制 */
      write(agentId: string, input: G.WriteMemoryDocumentInput, options?: RequestOptions): Promise<G.MemoryMutationResult>
      /** memory:manage；path 和 expectedRevision */
      delete(agentId: string, input: D.DeleteMemoryDocumentInput, options?: RequestOptions): Promise<G.MemoryMutationResult>
    }
    /** memory:manage；记忆与正式历史召回 */
    search(agentId: string, input: G.RecallSearchInput, options?: RequestOptions): Promise<G.RecallSearchResult>
    /** memory:manage；命名联合类型按来源缩窄 */
    getFragment(agentId: string, input: G.RecallGetInput, options?: RequestOptions): Promise<G.MemoryFragment | G.HistoryFragment>
    history: {
      /** memory:manage */
      search(agentId: string, input: G.HistorySearchInput, options?: RequestOptions): Promise<G.HistorySearchResult>
      /** memory:manage */
      get(agentId: string, input: G.HistoryGetInput, options?: RequestOptions): Promise<G.HistoryFragment>
    }
    /** memory:manage */
    explain(agentId: string, input: G.MemoryExplainInput, options?: RequestOptions): Promise<G.MemoryExplanation>
    /** memory:manage；使用审计 */
    getRecallAudit(agentId: string, runId: string, options?: RequestOptions): Promise<G.MemoryRecallAudit>
    curations: {
      /** memory:manage；正文 requestId 识别同次维护请求 */
      create(agentId: string, input: G.CreateCurationInput, options?: RequestOptions): Promise<G.CurationJobSummary>
      /** memory:manage；分页并返回 control */
      list(agentId: string, input: CurationQuery, options?: RequestOptions): Promise<CurationList>
      /** memory:manage */
      preview(agentId: string, jobId: string, options?: RequestOptions): Promise<G.CurationPreview>
      /** memory:manage；审核后的候选及修订 */
      apply(agentId: string, jobId: string, input: G.ApplyCurationInput, options?: RequestOptions): Promise<G.CurationPreview>
      /** memory:manage；expectedRevision */
      cancel(agentId: string, jobId: string, input: CurationRevision, options?: RequestOptions): Promise<G.CurationJobSummary>
      /** memory:manage；丢弃未接受内容 */
      discard(agentId: string, jobId: string, input: CurationRevision, options?: RequestOptions): Promise<G.CurationJobSummary>
      /** memory:manage；从当前正式历史重建来源起点 */
      rebaseline(agentId: string, options?: RequestOptions): Promise<G.CurationControlSummary>
    }
  }
  /** 普通设置与凭据写入分别授权，结果保留已保存但在线应用失败的事实。 */
  channels: {
    accounts: { /** channel:manage；脱敏连接、认证和错误状态 */
                list(options?: RequestOptions): Promise<ListResult<G.ChannelAccountSummary>> }
    wecom: {
      /** channel:manage；普通配置及 settingsRevision */
      getConfiguration(options?: RequestOptions): Promise<G.WecomChannelConfiguration>
      /** channel:manage；expectedRevision、账号、路由及访问策略 */
      updateConfiguration(input: G.UpdateWecomChannelConfigurationInput, options?: RequestOptions): Promise<WecomChannelConfigurationResult>
      /** channel:manage；保存 Secret 或显式 null 删除 */
      setCredential(accountId: string, input: G.UpdateWecomChannelCredentialInput, options?: RequestOptions): Promise<G.UpdateWecomChannelCredentialResult>
    }
  }
  jobs: {
    /** 基础只读；扩展仅能访问 agent.delete 类型 */
    list(input: JobListInput, options?: RequestOptions): Promise<ListResult<G.JobSummary>>
    /** 基础只读；同上，父进程核验类型 */
    get(jobId: string, options?: RequestOptions): Promise<G.JobSummary>
    /** 基础只读；核对原删除请求 */
    findAgentDeletion(agentId: string, idempotencyKey: string, options?: RequestOptions): Promise<G.JobSummary | null>
    /** agent:manage；显式重试 agent.delete，等待清理完成 */
    retry(jobId: string, options?: RequestOptions): Promise<G.JobSummary>
    /** agent:manage；仅业务能证明安全撤销时允许 */
    cancel(jobId: string, options?: RequestOptions): Promise<G.JobSummary>
  }
  /** 只观察指定 Run 的关联链路，不能读取全局 Trace 或其他 Run 属性。 */
  telemetry: {
    /** 基础只读；指定 Run 的链路引用 */
    listRunTraces(runId: string, input: TracePageQuery, options?: RequestOptions): Promise<G.TelemetryTracePage>
    /** 基础只读；父进程裁剪其他 Run 的属性与事件 */
    getRunTrace(runId: string, traceId: string, input: SpanPageQuery, options?: RequestOptions): Promise<G.TelemetrySpanPage>
    /** 基础只读；核验 Run/Trace/Span 关联 */
    listRunSpanEvents(runId: string, traceId: string, spanId: string, input: TelemetryEventQuery, options?: RequestOptions): Promise<G.TelemetryEventPage>
  }
  gateway: {
    /** 基础只读，读取当前 Gateway 的实例状态摘要。 */
    getStatus(options?: RequestOptions): Promise<GatewayStatusSummary>
  }
}
