# 声明生成参考

> 由 `packages/protocol/scripts/extension-reference.mjs` 从唯一公开类型源生成；请修改源声明后重新生成。

API 版本：`1.0.0-alpha.1`。包未发布，尚未运行验收。下列类型名也可能属于返回对象的嵌套声明；实际可导入名称以公开根入口为准。业务权限、取消和错误语义见相邻主题页。

## 方法签名

| 方法 | TypeScript 签名 | 说明 |
| --- | --- | --- |
| `Host ctx.api.agents.list` | `(query: AgentQuery, options?: RequestOptions): Promise<AgentList>` | 基础只读；摘要和默认目标 |
| `Host ctx.api.agents.get` | `(agentId: string, options?: RequestOptions): Promise<AgentConfigurationView>` | 基础只读；结构化有效配置 |
| `Host ctx.api.agents.create` | `(input: CreateAgentInput, options?: RequestOptions): Promise<AgentConfigurationView>` | agent:manage；初始化后登记，可立即创建会话 |
| `Host ctx.api.agents.update` | `(agentId: string, input: UpdateAgentConfigurationInput, options?: RequestOptions): Promise<AgentConfigurationView>` | agent:manage；全量校验后原子保存提交字段 |
| `Host ctx.api.agents.setModel` | `(agentId: string, input: AssignAgentModelInput, options?: RequestOptions): Promise<AgentSummary>` | agent:manage；input.modelId 必须已启用 |
| `Host ctx.api.agents.setAccessMode` | `(agentId: string, input: SetAgentAccessModeInput, options?: RequestOptions): Promise<AgentSummary>` | agent:manage；input.accessMode 对后续执行生效 |
| `Host ctx.api.agents.previewDeletion` | `(agentId: string, options?: RequestOptions): Promise<AgentDeletionPreview>` | agent:manage；检查删除范围与影响修订 |
| `Host ctx.api.agents.delete` | `(agentId: string, input: DeleteAgentConfirmation, options: IdempotentOptions): Promise<JobSummary>` | agent:manage；input.impactRevision 必填，等待实际清理 |
| `Host ctx.api.agents.instructions.get` | `(agentId: string, options?: RequestOptions): Promise<AgentInstructionsDocument>` | 基础只读；Agent 专属 AGENTS.md |
| `Host ctx.api.agents.instructions.update` | `(agentId: string, input: UpdateAgentInstructionsInput, options?: RequestOptions): Promise<AgentInstructionsDocument>` | agent:manage；正文及 expectedRevision |
| `Host ctx.api.sessions.list` | `(query: SessionQuery, options?: RequestOptions): Promise<ListResult<SessionListItem>>` | 基础只读；支持 Agent/项目筛选和有界分页 |
| `Host ctx.api.sessions.listSummaries` | `(query: SessionSummaryQuery, options?: RequestOptions): Promise<ListResult<SessionSummaryItem>>` | 基础只读；摘要读取 |
| `Host ctx.api.sessions.get` | `(sessionId: string, options?: RequestOptions): Promise<SessionRouteResponse>` | 基础只读；实体、路由和入口能力 |
| `Host ctx.api.sessions.findByKey` | `(sessionKey: SessionKey, options?: RequestOptions): Promise<SessionRouteResponse>` | 基础只读；稳定逻辑寻址 |
| `Host ctx.api.sessions.create` | `(input: CreateSessionInput, options: IdempotentOptions): Promise<Session>` | chat:write（启用或继承 full 模式另需 chat:full_access）；同次提交复用键 |
| `Host ctx.api.sessions.update` | `(sessionId: string, input: UpdateSessionInput, options?: RequestOptions): Promise<Session>` | chat:write（启用或恢复继承 full 模式另需 chat:full_access）；偏好及标题更新 |
| `Host ctx.api.sessions.delete` | `(sessionId: string, options?: RequestOptions): Promise<void>` | chat:write；关闭队列并按统一业务清理 |
| `Host ctx.api.sessions.getConversation` | `(sessionId: string, input: ConversationQuery, options?: RequestOptions): Promise<ConversationSnapshot>` | 基础只读；历史展示快照 |
| `Host ctx.api.sessions.listMessages` | `(sessionId: string, input: MessageQuery, options?: RequestOptions): Promise<ListResult<SessionMessageView>>` | 基础只读；精确字符串记录 ID 游标 |
| `Host ctx.api.sessions.listFiles` | `(sessionId: string, options?: RequestOptions): Promise<ListResult<FileAttachment>>` | 基础只读；列出本会话已提交的通用/沙盒文件附件 |
| `Host ctx.api.sessions.listFilePage` | `(sessionId: string, query: SessionFileQuery, options?: RequestOptions): Promise<SessionFilePage>` | 基础只读；有界分页读取，与全量接口分开。 |
| `Host ctx.api.sessions.uploadFile` | `(sessionId: string, input: SessionFileUploadInput, options: IdempotentOptions): Promise<FileAttachment>` | chat:write；向本会话上传通用/沙盒数据文件（受 IPC 二进制输入上限约束） |
| `Host ctx.api.sessions.inputs.get` | `(sessionId: string, options?: RequestOptions): Promise<SessionInputSnapshot>` | 基础只读；完整队列快照 |
| `Host ctx.api.sessions.inputs.enqueue` | `(sessionId: string, input: SubmitSessionInput, options: IdempotentOptions): Promise<SessionInputResponse>` | chat:write（full 会话另需 chat:full_access）；inputRef 是字符串，可能立即送达 |
| `Host ctx.api.sessions.inputs.edit` | `(sessionId: string, input: EditQueuedInput, options?: RequestOptions): Promise<SessionInputSnapshot>` | chat:write（full 会话另需 chat:full_access）；inputRef、revision 和编辑字段 |
| `Host ctx.api.sessions.inputs.cancel` | `(sessionId: string, input: CancelQueuedInput, options?: RequestOptions): Promise<SessionInputSnapshot>` | chat:write；inputRef、revision |
| `Host ctx.api.sessions.inputs.steer` | `(sessionId: string, input: SteerQueuedInput, options?: RequestOptions): Promise<SessionInputSnapshot>` | chat:write（full 会话另需 chat:full_access）；inputRef、revision、明确目标及原业务校验 |
| `Host ctx.api.sessions.inputs.resume` | `(sessionId: string, options?: RequestOptions): Promise<SessionInputSnapshot>` | chat:write（full 会话另需 chat:full_access）；恢复自动发送，不改变历史事实 |
| `Host ctx.api.sessions.inputs.watch` | `(sessionId: string, options?: RequestOptions): AsyncIterable<SessionInputSnapshot>` | 基础只读；先交付快照，再合并最新变化 |
| `Host ctx.api.runs.start` | `(input: StartRunInput, options: IdempotentOptions): Promise<RunHandle>` | chat:write（full 会话另需 chat:full_access）；创建原 Session 的一轮执行 |
| `Host ctx.api.runs.get` | `(runId: string, options?: RequestOptions): Promise<RunDetails>` | 基础只读；状态、待审批及待答问题 |
| `Host ctx.api.runs.edit` | `(runId: string, input: EditRunInput, options: IdempotentOptions): Promise<RunHandle>` | chat:write（full 会话另需 chat:full_access）；编辑最后一轮并重新生成 |
| `Host ctx.api.runs.continue` | `(runId: string, options: IdempotentOptions): Promise<RunHandle>` | chat:write（full 会话另需 chat:full_access）；继续最后一轮失败/停止的原 Run |
| `Host ctx.api.runs.cancel` | `(runId: string, options?: RequestOptions): Promise<RunHandle>` | chat:write；请求取消，等待状态变化核对 |
| `Host ctx.api.runs.resume` | `(runId: string, options?: RequestOptions): Promise<RunHandle>` | chat:write（full 会话另需 chat:full_access）；恢复可恢复的未结束执行，受原准入限制 |
| `Host ctx.api.runs.listEvents` | `(runId: string, input: RunEventQuery, options?: RequestOptions): Promise<RunEventPage>` | 基础只读；读取已持久化 JSON 事件页 |
| `Host ctx.api.runs.watch` | `(runId: string, input: RunWatchInput, options?: RequestOptions): AsyncIterable<RunEvent>` | 基础只读；从 seq 水位读取并监听到本次终态 |
| `Host ctx.api.approvals.resolve` | `(approvalId: string, input: ApprovalDecision, options?: RequestOptions): Promise<Approval>` |  |
| `Host ctx.api.questions.answer` | `(input: AnswerQuestionInput, options?: RequestOptions): Promise<RunQuestion>` |  |
| `Host ctx.api.plans.list` | `(sessionId: string, options?: RequestOptions): Promise<ListResult<SessionPlanSummary>>` | 基础只读；会话计划目录 |
| `Host ctx.api.plans.get` | `(sessionId: string, planId: string, options?: RequestOptions): Promise<SessionPlanDocument>` | 基础只读；Markdown 正文及修订 |
| `Host ctx.api.plans.download` | `(sessionId: string, planId: string, options?: RequestOptions): Promise<BinaryContent>` | 基础只读；导出原 Markdown |
| `Host ctx.api.attachments.getLimits` | `(options?: RequestOptions): Promise<ImageLimits & { attachmentLimits: typeof CHAT_ATTACHMENT_LIMITS; }>` | 基础只读；保留旧图片视图，attachmentLimits 为统一限制 |
| `Host ctx.api.attachments.upload` | `(sessionId: string, input: AttachmentUploadInput, options?: RequestOptions): Promise<ChatAttachment>` | chat:write；二进制独立传输预算 |
| `Host ctx.api.attachments.get` | `(sessionId: string, attachmentId: string, options?: RequestOptions): Promise<BinaryContent>` | 基础只读；按 Session 鉴权读取 |
| `Host ctx.api.projects.list` | `(query: ProjectQuery, options?: RequestOptions): Promise<ListResult<Project>>` | 基础只读；按 Agent 范围查询 |
| `Host ctx.api.projects.get` | `(projectId: string, options?: RequestOptions): Promise<Project>` | 基础只读 |
| `Host ctx.api.projects.create` | `(input: CreateProjectInput, options?: RequestOptions): Promise<Project>` | project:write；登记目录与资料 |
| `Host ctx.api.projects.update` | `(projectId: string, input: UpdateProjectInput, options?: RequestOptions): Promise<Project>` | project:write；只合并提交字段 |
| `Host ctx.api.projects.delete` | `(projectId: string, options?: RequestOptions): Promise<void>` | project:write；归属会话受统一占用与删除规则约束 |
| `Host ctx.api.worktrees.list` | `(projectId: string, options?: RequestOptions): Promise<ProjectWorktrees>` | 基础只读；包含支持状态、建议路径和工作树状态 |
| `Host ctx.api.worktrees.create` | `(projectId: string, input: CreateProjectWorktreeInput, options?: RequestOptions): Promise<GitWorktree>` | project:write；新分支和目标目录校验 |
| `Host ctx.api.worktrees.previewDeletion` | `(projectId: string, input: WorktreeTarget, options?: RequestOptions): Promise<WorktreeRemovalPreview>` | project:write；input.path 指向目标工作树 |
| `Host ctx.api.worktrees.delete` | `(projectId: string, input: RemoveProjectWorktreeInput, options?: RequestOptions): Promise<void>` | project:write；确认预览修订后无 force 删除 |
| `Host ctx.api.workspace.getGitStatus` | `(input: WorkspaceTarget, options?: RequestOptions): Promise<GitStatus>` | 基础只读（以 full 模式浏览目录另需 chat:full_access） |
| `Host ctx.api.workspace.listFileMentions` | `(input: FileMentionQuery, options?: RequestOptions): Promise<FileMentionList>` | 基础只读（以 full 模式浏览目录另需 chat:full_access）；有界路径候选，不读取正文 |
| `Host ctx.api.workspace.previewFile` | `(input: FilePreviewInput, options?: RequestOptions): Promise<FilePreview>` | 基础只读（以 full 模式浏览目录另需 chat:full_access）；目录和文件授权、大小及类型限制 |
| `Host ctx.api.workspace.pickDirectory` | `(input: PickDirectoryInput, options?: RequestOptions): Promise<DirectoryPickResult>` | chat:write &#124; project:write &#124; agent:manage；必须有明确用户交互 |
| `Host ctx.api.skills.list` | `(agentId: string, input: SkillQuery, options?: RequestOptions): Promise<SkillListResponse>` |  |
| `Host ctx.api.models.providers.list` | `(options?: RequestOptions): Promise<ListResult<ModelProviderView>>` | 基础只读；脱敏摘要 |
| `Host ctx.api.models.providers.create` | `(input: CreateModelProviderInput, options?: RequestOptions): Promise<ModelProviderView>` | provider:manage |
| `Host ctx.api.models.providers.update` | `(providerId: string, input: UpdateModelProviderInput, options?: RequestOptions): Promise<ModelProviderView>` | provider:manage；凭据只写，返回掩码/是否配置 |
| `Host ctx.api.models.providers.delete` | `(providerId: string, options?: RequestOptions): Promise<void>` | provider:manage；受 Agent 引用约束 |
| `Host ctx.api.models.providers.discover` | `(providerId: string, options?: RequestOptions): Promise<ListResult<DiscoveredModel>>` | provider:manage；连接远端供应商 |
| `Host ctx.api.models.create` | `(providerId: string, input: CreateModelConfigInput, options?: RequestOptions): Promise<ModelConfigView>` | provider:manage |
| `Host ctx.api.models.update` | `(providerId: string, modelId: string, input: UpdateModelConfigInput, options?: RequestOptions): Promise<ModelConfigView>` | provider:manage |
| `Host ctx.api.models.delete` | `(providerId: string, modelId: string, options?: RequestOptions): Promise<void>` | provider:manage |
| `Host ctx.api.models.getThinkingDefaults` | `(providerId: string, modelId: string, options?: RequestOptions): Promise<ModelThinkingDefaults>` | 基础只读 |
| `Host ctx.api.mcp.servers.list` | `(options?: RequestOptions): Promise<ListResult<McpServerView>>` | 基础只读；脱敏配置及状态 |
| `Host ctx.api.mcp.servers.get` | `(serverId: string, options?: RequestOptions): Promise<McpServerDetails>` | 基础只读；配置与缓存工具摘要 |
| `Host ctx.api.mcp.servers.create` | `(input: CreateMcpServerInput, options?: RequestOptions): Promise<McpServerView>` | mcp:manage |
| `Host ctx.api.mcp.servers.update` | `(serverId: string, input: UpdateMcpServerInput, options?: RequestOptions): Promise<McpServerView>` | mcp:manage；expectedVersion、凭据只写 |
| `Host ctx.api.mcp.servers.delete` | `(serverId: string, input: DeleteMcpServerInput, options?: RequestOptions): Promise<void>` | mcp:manage；expectedVersion 及活动引用保护 |
| `Host ctx.api.mcp.servers.test` | `(serverId: string, options?: RequestOptions): Promise<McpConnectionResult>` | mcp:manage；有界连接测试 |
| `Host ctx.api.mcp.tools.list` | `(serverId: string, options?: RequestOptions): Promise<McpToolCatalog>` | 基础只读；缓存目录与目录状态 |
| `Host ctx.api.mcp.tools.refresh` | `(serverId: string, options?: RequestOptions): Promise<McpDiscoveryResult>` | mcp:manage；远端发现、结果及警告 |
| `Host ctx.api.memory.getInfo` | `(agentId: string, options?: RequestOptions): Promise<MemoryInfo>` | memory:manage；有效能力、路径摘要、预算 |
| `Host ctx.api.memory.documents.list` | `(agentId: string, options?: RequestOptions): Promise<ListResult<MemoryDocumentSummary>>` | memory:manage |
| `Host ctx.api.memory.documents.get` | `(agentId: string, path: string, options?: RequestOptions): Promise<MemoryDocument>` | memory:manage；完整正文和 revision |
| `Host ctx.api.memory.documents.write` | `(agentId: string, input: WriteMemoryDocumentInput, options?: RequestOptions): Promise<MemoryMutationResult>` | memory:manage；expectedRevision、路径及字节限制 |
| `Host ctx.api.memory.documents.delete` | `(agentId: string, input: DeleteMemoryDocumentInput, options?: RequestOptions): Promise<MemoryMutationResult>` | memory:manage；path 和 expectedRevision |
| `Host ctx.api.memory.search` | `(agentId: string, input: RecallSearchInput, options?: RequestOptions): Promise<RecallSearchResult>` | memory:manage；记忆与正式历史召回 |
| `Host ctx.api.memory.getFragment` | `(agentId: string, input: RecallGetInput, options?: RequestOptions): Promise<MemoryFragment &#124; HistoryFragment>` | memory:manage；命名联合类型按来源缩窄 |
| `Host ctx.api.memory.history.search` | `(agentId: string, input: HistorySearchInput, options?: RequestOptions): Promise<HistorySearchResult>` | memory:manage |
| `Host ctx.api.memory.history.get` | `(agentId: string, input: HistoryGetInput, options?: RequestOptions): Promise<HistoryFragment>` | memory:manage |
| `Host ctx.api.memory.explain` | `(agentId: string, input: MemoryExplainInput, options?: RequestOptions): Promise<MemoryExplanation>` | memory:manage |
| `Host ctx.api.memory.getRecallAudit` | `(agentId: string, runId: string, options?: RequestOptions): Promise<MemoryRecallAudit>` | memory:manage；使用审计 |
| `Host ctx.api.memory.curations.create` | `(agentId: string, input: CreateCurationInput, options?: RequestOptions): Promise<CurationJobSummary>` | memory:manage；正文 requestId 识别同次维护请求 |
| `Host ctx.api.memory.curations.list` | `(agentId: string, input: CurationQuery, options?: RequestOptions): Promise<CurationList>` | memory:manage；分页并返回 control |
| `Host ctx.api.memory.curations.preview` | `(agentId: string, jobId: string, options?: RequestOptions): Promise<CurationPreview>` | memory:manage |
| `Host ctx.api.memory.curations.apply` | `(agentId: string, jobId: string, input: ApplyCurationInput, options?: RequestOptions): Promise<CurationPreview>` | memory:manage；审核后的候选及修订 |
| `Host ctx.api.memory.curations.cancel` | `(agentId: string, jobId: string, input: CurationRevision, options?: RequestOptions): Promise<CurationJobSummary>` | memory:manage；expectedRevision |
| `Host ctx.api.memory.curations.discard` | `(agentId: string, jobId: string, input: CurationRevision, options?: RequestOptions): Promise<CurationJobSummary>` | memory:manage；丢弃未接受内容 |
| `Host ctx.api.memory.curations.rebaseline` | `(agentId: string, options?: RequestOptions): Promise<CurationControlSummary>` | memory:manage；从当前正式历史重建来源起点 |
| `Host ctx.api.channels.accounts.list` | `(options?: RequestOptions): Promise<ListResult<ChannelAccountSummary>>` |  |
| `Host ctx.api.channels.wecom.getConfiguration` | `(options?: RequestOptions): Promise<WecomChannelConfiguration>` | channel:manage；普通配置及 settingsRevision |
| `Host ctx.api.channels.wecom.updateConfiguration` | `(input: UpdateWecomChannelConfigurationInput, options?: RequestOptions): Promise<WecomChannelConfigurationResult>` | channel:manage；expectedRevision、账号、路由及访问策略 |
| `Host ctx.api.channels.wecom.setCredential` | `(accountId: string, input: UpdateWecomChannelCredentialInput, options?: RequestOptions): Promise<UpdateWecomChannelCredentialResult>` | channel:manage；保存 Secret 或显式 null 删除 |
| `Host ctx.api.jobs.list` | `(input: JobListInput, options?: RequestOptions): Promise<ListResult<JobSummary>>` | 基础只读；扩展仅能访问 agent.delete 类型 |
| `Host ctx.api.jobs.get` | `(jobId: string, options?: RequestOptions): Promise<JobSummary>` | 基础只读；同上，父进程核验类型 |
| `Host ctx.api.jobs.findAgentDeletion` | `(agentId: string, idempotencyKey: string, options?: RequestOptions): Promise<JobSummary &#124; null>` | 基础只读；核对原删除请求 |
| `Host ctx.api.jobs.retry` | `(jobId: string, options?: RequestOptions): Promise<JobSummary>` | agent:manage；显式重试 agent.delete，等待清理完成 |
| `Host ctx.api.jobs.cancel` | `(jobId: string, options?: RequestOptions): Promise<JobSummary>` | agent:manage；仅业务能证明安全撤销时允许 |
| `Host ctx.api.telemetry.listRunTraces` | `(runId: string, input: TracePageQuery, options?: RequestOptions): Promise<TelemetryTracePage>` | 基础只读；指定 Run 的链路引用 |
| `Host ctx.api.telemetry.getRunTrace` | `(runId: string, traceId: string, input: SpanPageQuery, options?: RequestOptions): Promise<TelemetrySpanPage>` | 基础只读；父进程裁剪其他 Run 的属性与事件 |
| `Host ctx.api.telemetry.listRunSpanEvents` | `(runId: string, traceId: string, spanId: string, input: TelemetryEventQuery, options?: RequestOptions): Promise<TelemetryEventPage>` | 基础只读；核验 Run/Trace/Span 关联 |
| `Host ctx.api.gateway.getStatus` | `(options?: RequestOptions): Promise<GatewayStatusSummary>` | 基础只读，读取当前 Gateway 的实例状态摘要。 |
| `Host ctx.commands.register` | `(localId: string, handler: ExtensionHandler, options?: ExtensionCallableOptions): Disposable` |  |
| `Host ctx.commands.execute` | `(localId: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue>` |  |
| `Host ctx.tools.register` | `(tool: ExtensionToolRegistration): Disposable` | 同一工具须且只能绑定一次；返回可交给 subscriptions 的释放句柄。 |
| `Host ctx.services.get` | `<T = unknown>(serviceId: string): T &#124; undefined` | 读取已声明依赖的服务；可选依赖缺失时返回 undefined。 |
| `Host ctx.services.require` | `<T = unknown>(serviceId: string): T` | 读取必需依赖的服务；缺失时抛出受管错误。 |
| `Host ctx.services.provide` | `<T = unknown>(serviceId: string, service: T): void` | 激活时发布清单声明的服务；该服务随本次激活退场。 |
| `Host ctx.permissions.has` | `(permission: ExtensionPermission): boolean` | 查询本次激活已批准能力，不授予权限。 |
| `Host ctx.secrets.get` | `(key: string): Promise<string &#124; undefined>` | 读取本扩展指定键的密钥；缺失时返回 undefined。 |
| `Host ctx.secrets.store` | `(key: string, value: string): Promise<void>` | 原子保存本扩展密钥；失败不会回显正文。 |
| `Host ctx.secrets.delete` | `(key: string): Promise<void>` | 删除本扩展的指定密钥。 |
| `Client ctx.commands.execute` | `(localId: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue>` | 调用本扩展已激活的 Host 命令。 |
| `Client ctx.ui.registerView` | `(registration: ExtensionViewRegistration): Disposable` | 注册一个插槽视图组件；返回释放句柄并在插件退场时自动注销。 |
| `Client ctx.ui.registerAction` | `(registration: ExtensionActionRegistration): Disposable` | 注册一个动作贡献；返回释放句柄并在插件退场时自动注销。 |
| `Client ctx.services.get` | `<T = unknown>(serviceId: string): T &#124; undefined` | 读取已声明依赖的服务；可选依赖缺失时返回 undefined。 |
| `Client ctx.services.require` | `<T = unknown>(serviceId: string): T` | 读取必需依赖的服务；缺失时抛出受管错误。 |
| `Client ctx.services.provide` | `<T = unknown>(serviceId: string, service: T): void` | 激活时发布清单声明的服务；该服务随本次激活退场。 |
| `Client ctx.permissions.has` | `(permission: ExtensionPermission): boolean` | 查询本次激活已批准能力，不授予权限。 |

## 公开类型与字段

### AccessMode

[声明来源](../../../packages/protocol/src/domain/agent.ts)。Agent 的本地工具访问模式；配置缺省时由宿主解析为 auto。

```ts
type AccessMode = 'auto' | 'full'
```

### AgentConfigurationView

[声明来源](../../../packages/protocol/src/gateway/index.ts)。Agent 管理详情与摘要共享结构化字段；档案正文通过独立接口管理。

```ts
type AgentConfigurationView = AgentSummary
```

### AgentDeletionPreview

[声明来源](../../../packages/protocol/src/gateway/jobs.ts)。预览列出固定清理范围，不冻结运行状态；执行时在准入内重新核验。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `canDelete` | `boolean` |  |
| `blockers` | `string[]` |  |
| `remove` | `string[]` |  |
| `preserve` | `string[]` |  |
| `accounts` | `string[]` |  |
| `projectIds` | `string[]` |  |
| `impactRevision` | `string` |  |

### AgentInstructionsDocument

[声明来源](../../../packages/protocol/src/gateway/index.ts)。Agent 默认工作约定的完整正文与字节版本；仅对应专属目录中的 AGENTS.md。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `content` | `string` |  |
| `revision` | `string` |  |

### AgentList

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `defaultAgentId` | `string` |  |
| `items` | `readonly AgentSummary[]` |  |
| `nextCursor` | `string &#124; null` |  |

### AgentQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。所有未分页查询返回完整列表，不以隐含上限静默截断。

```ts
type AgentQuery = Readonly<Record<string, never>>
```

### AgentSummary

[声明来源](../../../packages/protocol/src/gateway/index.ts)。客户端可见的 Agent 摘要，不包含提示词或模型凭据。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `name?` | `string &#124; undefined` |  |
| `modelId` | `string` | Agent 默认模型的复合 ID；空字符串表示尚未绑定模型，仍可通过管理接口完成配置。 |
| `workspace?` | `string &#124; undefined` | 新 Run 将继承的目录，含 Gateway 自动创建的默认目录；沙盒模式下省略。 |
| `accessMode` | `"auto" &#124; "full"` |  |
| `executionMode?` | `AgentExecutionMode &#124; undefined` | Agent 配置的执行模式；缺省为 host。 |
| `toolCapabilities?` | `AgentToolCapabilities &#124; undefined` | Agent 可配置工具能力组；省略项按执行模式默认值生效。 |
| `executionModeAvailable?` | `boolean &#124; undefined` | 运行时投影：当前 Gateway 是否支持该 Agent 配置的 executionMode（不纳入 revision）。 |
| `executionModeUnavailableReason?` | `SandboxCapabilityReasonCode &#124; undefined` | 运行时投影：当 executionModeAvailable 为 false 时的稳定不可用原因码（不纳入 revision）。 |
| `revision?` | `string &#124; undefined` | 智能体配置的乐观锁修订令牌（不透明字符串，回传至 If-Match）。 |

### AnswerQuestionInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type AnswerQuestionInput = ResolveQuestionInput & { runId: string; questionId: string }
```

### ApplyCurationInput

[声明来源](../../../packages/protocol/src/domain/memory-curation.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `expectedRevision` | `string` |  |
| `indices` | `number[]` |  |

### Approval

[声明来源](../../../packages/protocol/src/domain/approval.ts)。审批对外投影契约；Run 与工具身份来自关联调用，审批持久化只保存调用关联和决定事实。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 审批唯一标识 |
| `runId` | `string` | 所属 Run 标识 |
| `toolCallId` | `string` | 关联的具体工具调用标识 |
| `toolName` | `string` | 工具名称 |
| `toolVersion` | `string` | 工具版本 |
| `argumentsSummary` | `string` | 规范化参数展示；Vault 写调用保留完整业务参数，秘密绑定保留完整脱敏参数与引用，其余调用使用限长摘要。 |
| `status` | `ApprovalStatus` | 当前审批状态 |
| `createdAt` | `string` | 申请时间（ISO 8601） |
| `expiresAt` | `string` | 过期时间（ISO 8601） |
| `resolvedAt?` | `string &#124; null &#124; undefined` | 处理完成时间（若已决） |
| `decision?` | `ApprovalDecision &#124; null &#124; undefined` | 决断结果（approve / reject） |
| `authorizationRequest` | `AuthorizationRequest` | 审批申请时的访问模式，以及适用的操作与目标。 |

### ApprovalDecision

[声明来源](../../../packages/protocol/src/domain/approval.ts)。审批决定动作

```ts
type ApprovalDecision = 'approve' | 'reject'
```

### AssignAgentModelInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type AssignAgentModelInput = UpdateAgentModelInput
```

### AttachmentUploadInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。名称与 MIME 仅作提示，最终类型由宿主检查二进制。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `fileName` | `string` |  |
| `mimeType` | `string` |  |
| `bytes` | `Uint8Array<ArrayBufferLike>` |  |

### BaseExtensionContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。公共配置是单次激活的固定快照；资源取得后应立即登记清理。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `extension` | `ExtensionDescriptor` |  |
| `configuration` | `Readonly<JsonObject>` |  |
| `signal` | `AbortSignal` |  |
| `logger` | `ExtensionLogger` |  |
| `subscriptions` | `Disposable[]` |  |
| `services` | `ExtensionServiceRegistry` |  |
| `permissions` | `{ has(permission: ExtensionPermission): boolean; }` |  |

### BinaryContent

[声明来源](../../../packages/protocol/src/extension/business.ts)。二进制独立计量，不转换为公开 JSON 数组或 Base64 参数。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `bytes` | `Uint8Array<ArrayBufferLike>` |  |
| `mimeType` | `string` |  |
| `fileName?` | `string &#124; undefined` |  |

### CancelQueuedInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `inputRef` | `string` |  |
| `revision` | `number` |  |

### ChannelAccountSummary

[声明来源](../../../packages/protocol/src/gateway/index.ts)。GET /v1/channels 返回的单账号非敏感状态。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `channelType` | `string` |  |
| `accountId` | `string` |  |
| `configured` | `boolean` |  |
| `enabled` | `boolean` |  |
| `defaultAgentId` | `string &#124; null` |  |
| `agentIds` | `string[]` |  |
| `peerBindingCount` | `number` |  |
| `status` | `ChannelAccountStatus` |  |
| `identityStatus` | `ChannelIdentityStatus` |  |
| `hasCredentials` | `boolean` |  |
| `ingressBlockedCode` | `string &#124; null` |  |
| `queueBlockedCode` | `string &#124; null` |  |
| `deliveryBlockedCode` | `string &#124; null` |  |
| `queuedCount` | `number` |  |
| `startingCount` | `number` |  |
| `activeRunCount` | `number` |  |
| `noRunTerminalCount` | `number` |  |
| `ingressRecordLimitReached` | `boolean` |  |
| `pendingDeliveryCount` | `number` |  |
| `failedDeliveryCount` | `number` |  |
| `abandonedDeliveryCount` | `number` |  |
| `interruptedRunCount` | `number` |  |
| `waitingApprovalRunCount` | `number` |  |
| `lastConnectedAt` | `string &#124; null` |  |
| `lastErrorCode` | `string &#124; null` |  |
| `lastErrorMessage` | `string &#124; null` | 脱敏后的最近错误摘要；无错误或无可用摘要时为 null。 |
| `lastErrorAt` | `string &#124; null` |  |

### ChatAttachment

[声明来源](../../../packages/protocol/src/domain/attachment.ts)。同一条消息按用户选择顺序排列的附件项，消费时才按 kind 区分。

```ts
type ChatAttachment = ImageAttachment | ChatFileAttachment
```

### ChatFileAttachment

[声明来源](../../../packages/protocol/src/domain/attachment.ts)。消息只投影公开文件字段，不携带存储路径、来源或上传幂等键。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `kind` | `"file"` |  |
| `id` | `string` |  |
| `fileName` | `string` |  |
| `mimeType` | `string` |  |
| `byteSize` | `number` |  |
| `sha256` | `string` |  |

### ClientExtensionContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。Client 侧运行上下文（浏览器及未来桌面客户端，对应 exports["./client"]）。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `runtime` | `"client"` |  |
| `ui` | `ExtensionUiApi` |  |
| `commands` | `{ execute(localId: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue>; }` |  |
| `extension` | `ExtensionDescriptor` |  |
| `configuration` | `Readonly<JsonObject>` |  |
| `signal` | `AbortSignal` |  |
| `logger` | `ExtensionLogger` |  |
| `subscriptions` | `Disposable[]` |  |
| `services` | `ExtensionServiceRegistry` |  |
| `permissions` | `{ has(permission: ExtensionPermission): boolean; }` |  |

### CommandSpan

[声明来源](../../../packages/protocol/src/domain/command.ts)。用户确认的命令在原文中的 UTF-16 半开区间，按文档顺序排列。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `start` | `number` |  |
| `end` | `number` |  |

### ContentReference

[声明来源](../../../packages/protocol/src/domain/content-reference.ts)。用户选中后随消息提交的纯文本快照；不依赖来源消息或 DOM 偏移。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `content` | `string` |  |
| `comment?` | `string &#124; undefined` | 用户针对这段原文补充的反馈，与引用原文和消息正文分开保存。 |
| `offset?` | `number &#124; undefined` | 在本条原始正文中的 UTF-16 插入点（不是摘录来源的位置）；旧列表全量缺省。 |

### ConversationBlock

[声明来源](../../../packages/protocol/src/gateway/conversation.ts)。对话内容的稳定展示单元；provisional 只表示尚未提交的模型输出。

```ts
type ConversationBlock = | { id: string; type: 'text' | 'reasoning'; text: string; messageId?: string; provisional: boolean }
  | { id: string; type: 'tool'; toolCallId: string }
  /** 自动读取可以关联原工具；显式调用和历史事件允许无调用 ID。 */
  | { id: string; type: 'skill'; name: string; bundleId: string; toolCallId?: string }
  /** 运行中追加的正式引导；初始用户输入由 messages 独立展示。 */
  | { id: string; type: 'user'; messageId: string }
```

### ConversationQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type ConversationQuery = ConversationPageInput
```

### ConversationRunView

[声明来源](../../../packages/protocol/src/gateway/conversation.ts)。一次 Run 的正式消息、可见过程和事件水位；不作为模型执行输入。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `run` | `Run` |  |
| `executionStartedAt?` | `string &#124; undefined` | 本次启动或中断后接续进入运行的事件时间；不因审批或提问恢复而重置。 |
| `reply?` | `WebReplyStatus &#124; undefined` | 历史页的投递快照，当前页还可由队列订阅更新。 |
| `messages` | `readonly Message[]` |  |
| `origin` | `{ kind: "local"; } &#124; WebInputOrigin &#124; AutomationOrigin &#124; { kind: "channel"; channelType: string; accountId: string; peer: ChannelPeer; senderId: string; inboundMessageId: string; } &#124; null` |  |
| `blocks` | `readonly ConversationBlock[]` |  |
| `tools` | `readonly ConversationToolView[]` |  |
| `pendingApproval` | `Approval &#124; null` |  |
| `questions` | `readonly RunQuestion[]` | 当前 Run 的持久化问题及答案；无问题时为空数组。 |
| `pendingQuestion` | `RunQuestion &#124; null` |  |
| `compactionAttemptId` | `string &#124; null` |  |
| `interruptedText?` | `string &#124; undefined` | 最后一次失败响应的可见正文；与正式消息分开，成功响应提交后清除。 |
| `retry?` | `ModelRetryEventData &#124; null &#124; undefined` | Pi 当前自动重试的只读状态；不改变 Run 生命周期。 |
| `lastEventSeq` | `number` |  |

### ConversationSnapshot

[声明来源](../../../packages/protocol/src/gateway/conversation.ts)。同一 Agent 库读事务捕获的对话页；runs 按创建顺序排列。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `sessionId` | `string` |  |
| `mode` | `SessionMode` | 当前会话模式，用于刷新和多入口提交后校准输入区。 |
| `runs` | `readonly ConversationRunView[]` |  |
| `activeRunId` | `string &#124; null` |  |
| `latestRecordId?` | `string &#124; undefined` | 同一读事务内最新一条公开 Run 事件的数据库记录 ID（无事件时为 "0"），供控制面 WS 续读。 |
| `nextCursor` | `string &#124; null` |  |
| `prevCursor?` | `string &#124; null &#124; undefined` | 存在更新方向历史页时返回，用于历史锚点页向最新方向翻页。 |
| `isLatestPage?` | `boolean &#124; undefined` | 当前页是否已到达会话最新一轮；false 时客户端不向尾部叠加实时 SSE。 |
| `capabilities` | `SessionCapabilities` |  |
| `contextUsage` | `ConversationContextUsage` |  |
| `performance` | `SessionPerformance` |  |
| `inputQueue` | `SessionInputSnapshot` |  |
| `currentTaskGroup` | `SessionTaskGroup &#124; null` | 当前会话优先展示的任务组（active 优先，否则最近 paused，否则 null）。 |

### ConversationToolView

[声明来源](../../../packages/protocol/src/gateway/conversation.ts)。工具执行的只读展示数据，不携带 MCP 凭据或扩展运行身份。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `toolCallId` | `string` |  |
| `parentToolCallId?` | `string &#124; null &#124; undefined` |  |
| `name` | `string` |  |
| `arguments` | `unknown` |  |
| `status` | `ToolInvocationStatus` |  |
| `result?` | `ToolResult &#124; undefined` |  |
| `errorCode?` | `string &#124; undefined` |  |
| `finishedEventSeq?` | `number &#124; undefined` | 完成事件在 Run 内的序号，用于精确排列顶层及 Code Mode 子调用的成功更新。 |
| `createdAt` | `string` |  |
| `updatedAt` | `string` |  |

### CreateAgentInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。创建 Agent；ID 大小写不敏感，其余字段省略时继承应用默认值，不接受 null。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `name?` | `string &#124; undefined` |  |
| `modelId?` | `string &#124; undefined` |  |
| `workspace?` | `string &#124; undefined` | 绝对路径或 ~/；保存时校验格式，新 Run 校验目录存在性与资源授权。 |
| `accessMode?` | `AccessMode &#124; undefined` |  |
| `executionMode?` | `AgentExecutionMode &#124; undefined` |  |
| `toolCapabilities?` | `AgentToolCapabilities &#124; undefined` |  |

### CreateCurationInput

[声明来源](../../../packages/protocol/src/domain/memory-curation.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `requestId` | `string` |  |
| `mode` | `"record" &#124; "refine" &#124; "forget"` |  |
| `sessionId?` | `string &#124; undefined` |  |
| `from?` | `string &#124; undefined` |  |
| `to?` | `string &#124; undefined` |  |
| `query?` | `string &#124; undefined` |  |
| `paths?` | `string[] &#124; undefined` |  |

### CreateMcpServerInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `name` | `string` |  |
| `transport` | `McpTransportConfig` |  |

### CreateModelConfigInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。新增模型配置；`id` 是 Provider 内唯一且发送给供应商的实际模型 ID。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `name` | `string` |  |
| `enabled?` | `boolean &#124; undefined` |  |
| `capabilities?` | `ModelCapability[] &#124; undefined` |  |
| `contextWindow?` | `number &#124; undefined` | 本地上下文上限；省略时不限制，也不按窗口自动压缩。 |
| `maxOutputTokens` | `number` | 单次模型响应的最大输出 Token 上限，必须为正整数。 |
| `thinkingLevels?` | `("off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max")[] &#124; undefined` | 可选择的 Pi 思考等级；空数组禁用思考控制。 |
| `thinkingMode?` | `ThinkingMode &#124; undefined` | 仅 Claude 原生协议支持；省略时尝试读取内置目录。 |
| `defaultThinkingLevel?` | `"off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max" &#124; undefined` | 新任务未显式选择时使用的等级。 |
| `reasoningSummary?` | `ReasoningSummary &#124; undefined` | 仅 openai-responses 协议支持；省略时按关闭处理，请求不携带 reasoning.summary。 |
| `strictTools?` | `boolean &#124; undefined` | 工具严格 Schema 校验开关；仅 google-generative-ai / openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 |
| `promptCacheKeyMode?` | `"enabled" &#124; "auto" &#124; "disabled" &#124; undefined` | 提示词缓存键发送策略；仅 openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 |

### CreateModelProviderInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。创建模型供应商时可同时提交凭据；凭据由 Gateway 单独安全保存。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `name` | `string` |  |
| `api` | `ModelProviderApi` |  |
| `baseUrl` | `string` |  |
| `enabled?` | `boolean &#124; undefined` |  |
| `apiKey?` | `string &#124; undefined` |  |

### CreateProjectInput

[声明来源](../../../packages/protocol/src/domain/workspace.ts)。创建项目时全部文件夹必须已存在且通过当前资源校验。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `name` | `string` |  |
| `description?` | `string &#124; undefined` |  |
| `directory` | `string` |  |
| `additionalDirectories?` | `readonly string[] &#124; undefined` |  |
| `agentId?` | `string &#124; undefined` |  |

### CreateProjectWorktreeInput

[声明来源](../../../packages/protocol/src/domain/worktree.ts)。显式创建新分支；省略目标目录时使用宿主管理的工作树目录。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `branch` | `string` |  |
| `startPoint?` | `string &#124; undefined` |  |
| `targetPath?` | `string &#124; undefined` |  |
| `worktreePath?` | `string &#124; undefined` |  |

### CreateSessionInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type CreateSessionInput = CreateSessionOptions
```

### CurationControlSummary

[声明来源](../../../packages/protocol/src/domain/memory-curation.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `initialized` | `boolean` |  |
| `state` | `"ready" &#124; "needs_rebaseline" &#124; "paused" &#124; "uninitialized"` |  |
| `reason?` | `string &#124; undefined` |  |
| `dailyCalls` | `number` |  |
| `lastAutomaticAt` | `string &#124; null` |  |
| `lastSkippedMessages?` | `number &#124; undefined` |  |

### CurationJobSummary

[声明来源](../../../packages/protocol/src/domain/memory-curation.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `revision` | `string` |  |
| `status` | `CurationStatus` |  |
| `version` | `1` |  |
| `agentId` | `string` |  |
| `requestId` | `string` |  |
| `requestDigest` | `string` |  |
| `automatic` | `boolean` |  |
| `createdAt` | `string` |  |
| `updatedAt` | `string` |  |
| `expiresAt` | `string` |  |
| `timeZone` | `string` |  |
| `baselineFingerprint` | `string` |  |
| `modelId` | `string` |  |
| `modelConfigFingerprint` | `string` |  |
| `coverage` | `{ messages: number; bytes: number; incomplete: boolean; excluded: number; }` |  |
| `candidates` | `CurationCandidate[]` |  |
| `usage` | `{ input: number; output: number; } &#124; null` | 计量不可得时为 null，不伪造零用量。 |
| `errorCode?` | `string &#124; undefined` |  |
| `automaticThrough?` | `Record<string, string> &#124; undefined` |  |

### CurationList

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `control` | `CurationControlSummary` |  |
| `items` | `readonly CurationJobSummary[]` |  |
| `nextCursor` | `string &#124; null` |  |

### CurationPreview

[声明来源](../../../packages/protocol/src/domain/memory-curation.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `job` | `CurationJob` |  |
| `candidates` | `{ candidate: CurationCandidate; before: string; after: string; }[]` |  |

### CurationQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `before?` | `string &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### CurationRevision

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `expectedRevision` | `string` |  |

### DeleteAgentConfirmation

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type DeleteAgentConfirmation = Pick<DeleteAgentInput, 'impactRevision'>
```

### DeleteMcpServerInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `expectedVersion` | `number` |  |

### DeleteMemoryDocumentInput

[声明来源](../../../packages/protocol/src/domain/memory.ts)。删除以文件为单位；删除段落通过完整正文更新完成。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` |  |
| `expectedRevision` | `string` |  |

### DirectoryPickResult

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string &#124; null` |  |
| `cancelled` | `boolean` |  |

### DiscoveredModel

[声明来源](../../../packages/protocol/src/gateway/index.ts)。模型供应商远端发现接口返回的最小模型信息。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `name?` | `string &#124; undefined` |  |
| `maxOutputTokens?` | `number &#124; undefined` | 远端发现接口或 Pi 内置目录可识别的建议最大输出 Token；未知时省略。 |

### Disposable

[声明来源](../../../packages/protocol/src/extension/common.ts)。释放可以异步完成；宿主等待实际退出后才放开资源引用。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `dispose` | `() => void &#124; Promise<void>` |  |

### EditQueuedInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `inputRef` | `string` |  |
| `revision` | `number` |  |
| `input` | `string` |  |
| `attachmentIds?` | `readonly string[] &#124; undefined` |  |
| `references?` | `readonly ContentReference[] &#124; undefined` |  |
| `commandSpans?` | `readonly CommandSpan[] &#124; undefined` | 用户确认的命令位置，按原文顺序保存。 |

### EditRunInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type EditRunInput = EditRunRequest
```

### ExtensionActionRegistration

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。插件向动作插槽注册条目动作时的声明。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `slot` | `"sidebar.left.project.action"` |  |
| `contractVersion` | `1` |  |
| `id` | `string` | 插件作者自定义的插件内局部唯一 ID。 |
| `title` | `string` |  |
| `order?` | `number &#124; undefined` |  |
| `when?` | `((context: SidebarProjectActionContext) => boolean) &#124; undefined` |  |
| `handler` | `(context: SidebarProjectActionContext) => void &#124; Promise<void>` |  |

### ExtensionActivationEvents

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。某域省略时使用启动激活，必需服务依赖可优先激活提供方。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `host?` | `ExtensionHostActivationEvent[] &#124; undefined` |  |
| `client?` | `("onStartupFinished" &#124; "onView:settings.section" &#124; "onView:sidebar.right.tab")[] &#124; undefined` |  |

### ExtensionCallableOptions

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。动态注册命令时的可选元信息；若清单已静态声明同 ID 则沿用清单标题。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `title?` | `string &#124; undefined` |  |

### ExtensionCallContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。实例和调用身份由宿主绑定，作者只能响应取消，不能更换调用归属。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `callId` | `string` |  |
| `signal` | `AbortSignal` |  |

### ExtensionClientViewEvent

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。

```ts
type ExtensionClientViewEvent = typeof EXTENSION_CLIENT_VIEW_EVENTS[number]
```

### ExtensionCommandDeclaration

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。扩展可在清单声明命令的局部标识与可选展示标题，并在 Host 激活时注册处理器。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `title?` | `string &#124; undefined` |  |

### ExtensionConfigurationContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。配置入口独立于业务激活，仅在 Host 侧执行，不得提交 Run 或建立长期业务连接。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `extension` | `ExtensionDescriptor` |  |
| `dataDirectory` | `string` |  |
| `secrets` | `SecretStorage` |  |
| `signal` | `AbortSignal` |  |
| `logger` | `ExtensionLogger` |  |
| `subscriptions` | `Disposable[]` |  |

### ExtensionConfigurationDeclaration

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。普通配置和只写输入分离，只写输入仅交付 Host 侧 configure。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `number` |  |
| `schema` | `JsonObject` |  |
| `inputSchema?` | `JsonObject &#124; undefined` |  |

### ExtensionContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。

```ts
type ExtensionContext = HostExtensionContext | ClientExtensionContext
```

### ExtensionDescriptor

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。软件身份只用于归属和诊断，不能由调用方用作授权凭据。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `name` | `string` |  |
| `version` | `string` |  |
| `api` | `string` |  |
| `activationId` | `string` |  |

### ExtensionDomainServicesDeclaration

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。单一运行域（host 或 client）内的 Cordis 服务依赖与提供声明。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `requires?` | `Record<string, ExtensionServiceRequirement> &#124; undefined` |  |
| `provides?` | `Record<string, ExtensionServiceProvision> &#124; undefined` |  |

### ExtensionHandler

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。用户或客户端触发的扩展处理器。

```ts
type ExtensionHandler = (input: JsonValue, call: ExtensionCallContext) => JsonValue | Promise<JsonValue>
```

### ExtensionHostActivationEvent

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。Host 的静态贡献可以触发同域按需激活。

```ts
type ExtensionHostActivationEvent = 'onStartupFinished' | `onCommand:${string}`
```

### ExtensionLogger

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。有界诊断信息；不写入密钥、管理 Token 或未经处理的业务正文。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `info` | `(message: string, fields?: JsonObject) => void` | 写入有界诊断信息，禁止包含凭据正文。 |
| `warn` | `(message: string, fields?: JsonObject) => void` | 写入有界告警，禁止包含凭据正文。 |
| `error` | `(message: string, fields?: JsonObject) => void` | 写入有界错误诊断，禁止包含凭据正文。 |

### ExtensionManifest

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。package.json.keiko 的完整开发契约。包身份与入口沿用标准 npm 字段（"." 为 Host，"./client" 为 Client）。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `manifestVersion` | `1` |  |
| `api` | `string` |  |
| `permissions?` | `("chat:write" &#124; "chat:approve" &#124; "chat:full_access" &#124; "project:write" &#124; "agent:manage" &#124; "provider:manage" &#124; "mcp:manage" &#124; "channel:manage" &#124; "memory:manage")[] &#124; undefined` |  |
| `activationEvents?` | `ExtensionActivationEvents &#124; undefined` |  |
| `services?` | `ExtensionServicesDeclaration &#124; undefined` |  |
| `contributes?` | `{ commands?: ExtensionCommandDeclaration[]; tools?: ExtensionToolDeclaration[]; configuration?: ExtensionConfigurationDeclaration; } &#124; undefined` |  |

### ExtensionModule

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。Host 或 Client 模块从 activate 获得单次激活的运行能力。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `activate` | `(context: TContext) => void &#124; Promise<void>` |  |
| `deactivate?` | `(() => void &#124; Promise<void>) &#124; undefined` | 成功激活的实例退场时调用，此时信号已取消，宿主随后逆序释放 subscriptions。 |
| `configure?` | `((input: Readonly<JsonObject>, context: ExtensionConfigurationContext) => void &#124; Promise<void>) &#124; undefined` | 可选的 Host 只写配置入口，使用独立的管理作用域。 |

### ExtensionPackage

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。只描述宿主读取的 npm 字段，不禁止 package.json 中其他标准元数据。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `name` | `string` |  |
| `version` | `string` |  |
| `description?` | `string &#124; undefined` |  |
| `type` | `"module"` |  |
| `engines` | `{ keiko: string; node?: string; }` |  |
| `exports` | `ExtensionPackageExport` |  |
| `keiko` | `ExtensionManifest` |  |
| `dependencies?` | `Record<string, string> &#124; undefined` |  |

### ExtensionPackageExport

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。条件导出按运行环境解析；exports 只选择执行入口，资源公开范围另按 Client 可达图核验。

```ts
type ExtensionPackageExport = string | null | { [condition: string]: ExtensionPackageExport } | ExtensionPackageExport[]
```

### ExtensionPermission

[声明来源](../../../packages/protocol/src/extension/common.ts)。

```ts
type ExtensionPermission = (typeof EXTENSION_PERMISSIONS)[number]
```

### ExtensionServiceProvision

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。插件对外提供的跨插件服务版本声明。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `version` | `string` |  |

### ExtensionServiceRegistry

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。跨插件 Cordis 服务访问门面；不暴露底层 Cordis Context。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `get` | `<T = unknown>(serviceId: string) => T &#124; undefined` | 读取已声明依赖的服务；可选依赖缺失时返回 undefined。 |
| `require` | `<T = unknown>(serviceId: string) => T` | 读取必需依赖的服务；缺失时抛出受管错误。 |
| `provide` | `<T = unknown>(serviceId: string, service: T) => void` | 激活时发布清单声明的服务；该服务随本次激活退场。 |

### ExtensionServiceRequirement

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。跨插件服务依赖声明，按稳定服务 ID 与 SemVer 范围匹配。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `version` | `string` |  |
| `optional?` | `boolean &#124; undefined` |  |

### ExtensionServicesDeclaration

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。按运行域分离的跨插件服务声明，两端各自在独立 Cordis Context 内装配。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `host?` | `ExtensionDomainServicesDeclaration &#124; undefined` |  |
| `client?` | `ExtensionDomainServicesDeclaration &#124; undefined` |  |

### ExtensionToolApi

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。仅 Host 激活期间可绑定本包声明的模型工具，目录随实例退出而撤销。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `register` | `(tool: ExtensionToolRegistration) => Disposable` | 同一工具须且只能绑定一次；返回可交给 subscriptions 的释放句柄。 |

### ExtensionToolCallContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。宿主注入的单次模型工具调用身份；不从工具参数推断，取消不代表回滚。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `sessionId` | `string` |  |
| `runId` | `string` |  |
| `toolCallId` | `string` |  |
| `callId` | `string` |  |
| `signal` | `AbortSignal` |  |

### ExtensionToolDeclaration

[声明来源](../../../packages/protocol/src/extension/manifest.ts)。Host 工具的静态声明；副作用分类用于审计和恢复，不是免审批授权。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `description` | `string` |  |
| `effect` | `ToolEffect` |  |
| `parameters` | `JsonObject` |  |

### ExtensionToolRegistration

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。仅 id 和 execute 必填；显式重复的描述必须与包清单一致。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `execute` | `(input: JsonObject, call: ExtensionToolCallContext) => JsonValue &#124; Promise<JsonValue>` | 接收已校验的对象参数，返回有界纯 JSON；异常表示调用失败。 |
| `description?` | `string &#124; undefined` |  |
| `effect?` | `ToolEffect &#124; undefined` |  |
| `parameters?` | `JsonObject &#124; undefined` |  |

### ExtensionUiApi

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。Client 侧界面注册子能力（挂在 ClientExtensionContext.ui 上）。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `registerView` | `(registration: ExtensionViewRegistration) => Disposable` | 注册一个插槽视图组件；返回释放句柄并在插件退场时自动注销。 |
| `registerAction` | `(registration: ExtensionActionRegistration) => Disposable` | 注册一个动作贡献；返回释放句柄并在插件退场时自动注销。 |

### ExtensionUiComponent

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。平台无关的 UI 组件契约；宿主使用共享 React 运行时渲染，不让 Protocol 反向依赖 React。

```ts
type ExtensionUiComponent<TProps> = (props: TProps) => unknown
```

### ExtensionUiSlotId

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。公开 UI 插槽标识（全单数命名，单值/多值由插槽表定义）。

```ts
type ExtensionUiSlotId = | 'sidebar.left.project'
  | 'sidebar.left.project.action'
  | 'sidebar.right.tab'
  | 'settings.section'
```

### ExtensionViewPropsBySlot

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。插槽 ID 唯一决定组件属性；单值项目区以外的视图按列表装配。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `sidebar.left.project` | `SidebarProjectViewProps` |  |
| `sidebar.right.tab` | `SidebarRightTabProps` |  |
| `settings.section` | `SettingsSectionProps` |  |

### ExtensionViewRegistration

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。贡献 ID 在插件内唯一，身份由宿主与真实包名绑定。

```ts
type ExtensionViewRegistration = {
  [Slot in keyof ExtensionViewPropsBySlot]: {
    readonly slot: Slot
    readonly contractVersion: 1
    readonly id: string
    readonly title?: string
    readonly order?: number
    readonly component: ExtensionUiComponent<ExtensionViewPropsBySlot[Slot]>
  }
}[keyof ExtensionViewPropsBySlot]
```

### FileAttachment

[声明来源](../../../packages/protocol/src/domain/attachment.ts)。沙盒与通用会话文件描述；复用 Agent 库 attachments 表保存元数据与状态机。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `kind` | `"file"` |  |
| `category` | `FileAttachmentCategory` |  |
| `virtualPath` | `string` | 容器内只读虚拟路径（如 `/inputs/sales.csv`）。 |
| `source` | `FileAttachmentSource` |  |
| `summary?` | `Record<string, unknown> &#124; undefined` | 非敏感结构摘要（如行列数、列名或报告说明），供模型检索避免读入大表全文。 |
| `idempotencyKeyHash?` | `string &#124; undefined` | 上传请求幂等键摘要；仅用于同会话重复上传去重。 |
| `committedAt?` | `string &#124; undefined` | 原子发布进入 ready 的时间（ISO 8601）。 |
| `id` | `string` |  |
| `fileName` | `string` |  |
| `mimeType` | `string` |  |
| `byteSize` | `number` |  |
| `sha256` | `string` |  |

### FileMentionList

[声明来源](../../../packages/protocol/src/gateway/index.ts)。空 query 列出直属条目，非空 query 在目录下有界搜索；truncated 表示可缩小范围继续查找。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `directory` | `string` |  |
| `entries` | `FileMentionEntry[]` |  |
| `truncated` | `boolean` |  |

### FileMentionQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `query?` | `string &#124; undefined` |  |
| `agentId` | `string` |  |
| `path` | `string` |  |
| `sessionId?` | `string &#124; undefined` |  |
| `permissionMode?` | `AccessMode &#124; null &#124; undefined` |  |

### FilePreview

[声明来源](../../../packages/protocol/src/gateway/index.ts)。已授权目录内文件的当前 UTF-8 正文；仅供只读预览，不代表历史操作时的内容。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` |  |
| `content` | `string` |  |
| `format` | `"markdown" &#124; "text"` |  |

### FilePreviewInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `directory` | `string` |  |
| `filePath` | `string` |  |
| `sessionId?` | `string &#124; undefined` |  |
| `permissionMode?` | `AccessMode &#124; null &#124; undefined` |  |

### GatewayStatusSummary

[声明来源](../../../packages/protocol/src/extension/business.ts)。Host 扩展可读取的当前 Gateway 实例状态摘要。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `instanceId` | `string` | 数据目录的持久实例 ID，重启后保持不变。 |
| `version` | `string` | 当前运行的 Gateway 版本。 |
| `state` | `GatewayState` | Gateway 进程的生命周期状态。 |
| `platform?` | `SandboxPlatform &#124; undefined` | Gateway 所在操作系统平台。 |
| `sandbox?` | `SandboxCapabilitySummary &#124; undefined` | 实例级本地沙盒能力摘要。 |

### GitStatus

[声明来源](../../../packages/protocol/src/gateway/index.ts)。当前目录的只读 Git 状态；未安装 Git、命令超时或读取失败均为 unavailable。

```ts
type GitStatus = | { status: 'branch'; branch: string }
  | { status: 'detached'; commit: string }
  | { status: 'not_repository' | 'unavailable' }
```

### GitWorktree

[声明来源](../../../packages/protocol/src/domain/worktree.ts)。Git 登记的工作树；失效条目仍返回，供用户在 Git 中修复。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` |  |
| `branch` | `string &#124; null` |  |
| `head` | `string` |  |
| `isMain` | `boolean` |  |
| `detached` | `boolean` |  |
| `locked` | `boolean` |  |
| `prunable` | `boolean` |  |
| `available` | `boolean` |  |

### HistoryFragment

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `source` | `"history"` |  |
| `sourceRef` | `string` |  |
| `sessionId` | `string` |  |
| `runId` | `string` |  |
| `messageId` | `string` |  |
| `role` | `"user" &#124; "assistant"` |  |
| `createdAt` | `string` |  |
| `runStatus` | `RunStatus` |  |
| `nextCursor` | `string &#124; null` |  |
| `revision` | `string` |  |
| `content` | `string` |  |
| `startLine` | `number` |  |
| `complete` | `boolean` |  |

### HistoryGetInput

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `sourceRef` | `string` |  |
| `cursor?` | `string &#124; undefined` |  |
| `startLine?` | `number &#124; undefined` |  |
| `lines?` | `number &#124; undefined` |  |
| `expectedRevision?` | `string &#124; undefined` |  |

### HistorySearchInput

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `query` | `string` |  |
| `sessionId?` | `string &#124; undefined` |  |
| `from?` | `string &#124; undefined` |  |
| `to?` | `string &#124; undefined` |  |
| `currentWorkspaceOnly?` | `boolean &#124; undefined` |  |
| `type?` | `"fact" &#124; "preference" &#124; "decision" &#124; "commitment" &#124; undefined` |  |
| `entity?` | `string &#124; undefined` |  |
| `cursor?` | `string &#124; undefined` |  |

### HistorySearchResult

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `matches` | `HistoryMatch[]` |  |
| `scanned` | `{ sessions: number; messages: number; bytes: number; excluded: number; oversized: number; }` |  |
| `incomplete` | `boolean` |  |
| `truncated` | `boolean` |  |
| `nextCursor` | `string &#124; null` |  |

### HostExtensionContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。Host 侧运行上下文（独立 Extension Host 子进程，对应 exports["."]）。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `runtime` | `"host"` |  |
| `extensionDirectory` | `string` |  |
| `dataDirectory` | `string` |  |
| `secrets` | `SecretStorage` |  |
| `tools` | `ExtensionToolApi` |  |
| `commands` | `{ register(localId: string, handler: ExtensionHandler, options?: ExtensionCallableOptions): Disposable; execute(localId: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue>; }` |  |
| `api` | `ExtensionBusinessApi` |  |
| `extension` | `ExtensionDescriptor` |  |
| `configuration` | `Readonly<JsonObject>` |  |
| `signal` | `AbortSignal` |  |
| `logger` | `ExtensionLogger` |  |
| `subscriptions` | `Disposable[]` |  |
| `services` | `ExtensionServiceRegistry` |  |
| `permissions` | `{ has(permission: ExtensionPermission): boolean; }` |  |

### IdempotentOptions

[声明来源](../../../packages/protocol/src/extension/common.ts)。同一次业务提交保持稳定的键；结果未知时不得自动换键重放。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `idempotencyKey` | `string` |  |
| `signal?` | `AbortSignal &#124; undefined` |  |

### ImageAttachment

[声明来源](../../../packages/protocol/src/domain/attachment.ts)。聊天上传的图片描述；图片尺寸和类型限制只约束图片入口。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `kind` | `"image"` |  |
| `mimeType` | `"image/png" &#124; "image/jpeg" &#124; "image/webp"` |  |
| `width` | `number` |  |
| `height` | `number` |  |
| `id` | `string` |  |
| `fileName` | `string` |  |
| `byteSize` | `number` |  |
| `sha256` | `string` |  |

### ImageLimits

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type ImageLimits = typeof CHAT_IMAGE_LIMITS
```

### ImageUploadInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。旧图片上传类型保留为别名，返回值仍须按 kind 收窄。

```ts
type ImageUploadInput = AttachmentUploadInput
```

### JobListInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。扩展 Job 仅开放 Agent 删除，不能用任意 type 获取系统任务。

```ts
type JobListInput = Omit<JobListInput, 'type'> & { type?: 'agent.delete' }
```

### JobSummary

[声明来源](../../../packages/protocol/src/gateway/jobs.ts)。查询投影不包含内部参数；result 必须经过受信处理器脱敏。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `type` | `string` |  |
| `status` | `JobStatus` |  |
| `result` | `JobJson` |  |
| `executeAt` | `string` |  |
| `createdAt` | `string` |  |
| `updatedAt` | `string` |  |

### JsonObject

[声明来源](../../../packages/protocol/src/extension/common.ts)。

```ts
type JsonObject = { [key: string]: JsonValue }
```

### JsonSchema

[声明来源](../../../packages/protocol/src/extension/common.ts)。

```ts
type JsonSchema = JsonObject
```

### JsonValue

[声明来源](../../../packages/protocol/src/extension/common.ts)。可跨宿主边界传递的纯 JSON；二进制使用独立的 Uint8Array 契约。

```ts
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
```

### KeikoError

[声明来源](../../../packages/protocol/src/extension/common.ts)。跨 IPC、命令桥和浏览器保持稳定字段，不依赖传输数字码。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `code` | `string` |  |
| `operationId?` | `string &#124; undefined` |  |
| `outcome` | `OperationOutcome` |  |
| `details?` | `JsonValue &#124; undefined` |  |
| `name` | `string` |  |
| `message` | `string` |  |
| `stack?` | `string &#124; undefined` |  |
| `cause?` | `unknown` |  |

### KeikoErrorDetails

[声明来源](../../../packages/protocol/src/extension/common.ts)。业务判断使用 code/outcome；details 只能包含可公开核对的脱敏事实。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `code` | `string` |  |
| `message` | `string` |  |
| `operationId?` | `string &#124; undefined` |  |
| `outcome` | `OperationOutcome` |  |
| `details?` | `JsonValue &#124; undefined` |  |

### ListResult

[声明来源](../../../packages/protocol/src/extension/common.ts)。未分页的完整列表和末页均使用 nextCursor: null。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `items` | `readonly T[]` |  |
| `nextCursor` | `string &#124; null` |  |

### McpConnectionResult

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `protocolVersion` | `string` |  |
| `serverName?` | `string &#124; undefined` |  |

### McpDiscoveryResult

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `tools` | `McpToolDescriptor[]` |  |
| `warnings` | `string[]` |  |

### McpServerDetails

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `server` | `McpServerView` |  |
| `tools` | `McpToolDescriptor[]` |  |

### McpServerView

[声明来源](../../../packages/protocol/src/gateway/index.ts)。MCP Server 管理 API 的非敏感视图与请求 DTO。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `hasCredentials` | `boolean` |  |
| `connectionStatus` | `"connected" &#124; "disconnected"` |  |
| `environmentKeys?` | `readonly string[] &#124; undefined` |  |
| `headerKeys?` | `readonly string[] &#124; undefined` |  |
| `oauth?` | `McpOAuthStateSummary &#124; undefined` | 仅 streamable-http Server 返回；包含非敏感 OAuth 授权摘要，不含密钥或 Token。 |
| `publicOAuthRedirectUrl?` | `string &#124; undefined` | 当使用 Gateway HTTPS 自动回调时，返回可在 OAuth 提供方登记的完整 redirect_uri。 |
| `id` | `string` |  |
| `name` | `string` |  |
| `enabled` | `boolean` |  |
| `transport` | `McpTransportConfig` |  |
| `configFingerprint` | `string` | 实际连接配置与凭据的稳定摘要；不得包含凭据正文。 |
| `credentialVersion` | `number` | 凭据内容摘要的数值编码，只用于执行身份比对，不是递增计数。 |
| `catalogStatus` | `"stale" &#124; "missing" &#124; "fresh"` |  |
| `catalogConfigFingerprint?` | `string &#124; undefined` |  |
| `catalogHash?` | `string &#124; undefined` |  |
| `version` | `number` | 配置内容摘要的数值编码，管理更新仅比较相等性。 |
| `createdAt` | `string` | 本次进程装配或登记时间；Catalog 与时间状态不持久化。 |
| `updatedAt` | `string` |  |

### McpToolCatalog

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `catalogStatus` | `"stale" &#124; "missing" &#124; "fresh"` |  |
| `tools` | `McpToolDescriptor[]` |  |

### McpToolDescriptor

[声明来源](../../../packages/protocol/src/domain/mcp.ts)。最近一次成功发现并通过宿主校验的 MCP Tool 定义。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `serverId` | `string` |  |
| `name` | `string` |  |
| `canonicalName` | `string` |  |
| `title?` | `string &#124; undefined` |  |
| `description` | `string` |  |
| `inputSchema` | `Record<string, unknown>` |  |
| `schemaHash` | `string` |  |
| `annotations?` | `Record<string, unknown> &#124; undefined` |  |
| `discoveredAt` | `string` |  |

### MemoryDocument

[声明来源](../../../packages/protocol/src/domain/memory.ts)。管理界面读取的完整 Markdown 源文件。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `content` | `string` |  |
| `agentId` | `string` |  |
| `path` | `string` |  |
| `revision` | `string` |  |
| `bytes` | `number` |  |
| `resident` | `boolean` |  |

### MemoryDocumentSummary

[声明来源](../../../packages/protocol/src/domain/memory.ts)。记忆文件摘要；agentId 由宿主目录归属派生，不能通过正文或路径指定。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `path` | `string` |  |
| `revision` | `string` |  |
| `bytes` | `number` |  |
| `resident` | `boolean` |  |

### MemoryExplainInput

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path?` | `string &#124; undefined` |  |
| `sourceRef?` | `string &#124; undefined` |  |
| `expectedRevision?` | `string &#124; undefined` |  |
| `startLine?` | `number &#124; undefined` |  |
| `lines?` | `number &#124; undefined` |  |

### MemoryExplanation

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path?` | `string &#124; undefined` |  |
| `sourceRef?` | `string &#124; undefined` |  |
| `revision` | `string` |  |
| `retrievedAt` | `string` |  |
| `evidence` | `MemoryEvidence[]` |  |
| `sources` | `{ reference: string; available: boolean; reason?: string; fragment?: HistoryFragment; }[]` |  |
| `incomplete` | `boolean` |  |

### MemoryFragment

[声明来源](../../../packages/protocol/src/domain/memory.ts)。工具读取片段；游标不能跨文件或跨 revision 使用。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` |  |
| `revision` | `string` |  |
| `content` | `string` |  |
| `startLine` | `number` |  |
| `complete` | `boolean` |  |
| `nextCursor` | `string &#124; null` |  |

### MemoryInfo

[声明来源](../../../packages/protocol/src/domain/memory.ts)。内置常开记忆的只读信息，不提供开关或配置修订。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `timeZone` | `string` | 有效日记时区，派生自应用 timeZone。 |
| `limits` | `{ readonly summaryBytes: number; readonly indexBytes: number; readonly residentBytes: number; readonly detailBytes: number; readonly profileFileBytes: number; readonly profileTotalBytes: number; readonly searchFiles: 1000; readonly searchBytes: number; readonly searchHits: 10; readonly searchOutputBytes: number; readonly tokenTarget: 4096; readonly getLines: 200; readonly getOutputBytes: number; }` |  |

### MemoryMutationResult

[声明来源](../../../packages/protocol/src/domain/memory.ts)。文件成功提交后的最小结果；不维护记忆条目或历史正文回执。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `path` | `string` |  |
| `revision` | `string &#124; null` |  |
| `result` | `"created" &#124; "updated" &#124; "unchanged" &#124; "deleted"` |  |

### MemoryRecallAudit

[声明来源](../../../packages/protocol/src/domain/history.ts)。管理诊断仅投影现有执行事实；读取/回答引用不证明正确或因果贡献。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `runId` | `string` |  |
| `calls` | `{ toolCallId: string; name: string; status: string; query?: string; range: string; hits: string[]; reads: string[]; coverage?: unknown; errorCode?: string; }[]` |  |
| `answerReferences` | `{ reference: string; read: boolean; }[]` |  |
| `incomplete` | `boolean` |  |

### MessageQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `after?` | `string &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### ModelConfigView

[声明来源](../../../packages/protocol/src/gateway/index.ts)。单个可被 Agent 通过 `providerId/modelId` 选择的模型配置。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | Provider 内唯一且发送给供应商的实际模型 ID。 |
| `name` | `string` | 控制台显示名称。 |
| `enabled` | `boolean` |  |
| `capabilities` | `ModelCapability[]` |  |
| `contextWindow?` | `number &#124; undefined` | 本地上下文上限；省略时不限制，也不按窗口自动压缩。 |
| `maxOutputTokens` | `number` | 单次模型响应的最大输出 Token 上限；存量配置缺失时按兼容默认值补齐。 |
| `thinkingLevels?` | `("off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max")[] &#124; undefined` | 可选择的 Pi 思考等级；空数组禁用思考控制。 |
| `thinkingMode?` | `ThinkingMode &#124; undefined` | 仅 Claude 原生协议支持；省略时尝试读取内置目录。 |
| `defaultThinkingLevel?` | `"off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max" &#124; undefined` | 新任务未显式选择时使用的等级。 |
| `reasoningSummary?` | `ReasoningSummary &#124; undefined` | 仅 openai-responses 协议支持；省略时按关闭处理，请求不携带 reasoning.summary。 |
| `strictTools?` | `boolean &#124; undefined` | 工具严格 Schema 校验开关；仅 google-generative-ai / openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 |
| `promptCacheKeyMode?` | `"enabled" &#124; "auto" &#124; "disabled" &#124; undefined` | 提示词缓存键发送策略；仅 openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 |
| `revision?` | `string &#124; undefined` | 单个模型配置的乐观锁修订令牌（不透明字符串，回传至 If-Match）。 |

### ModelProviderView

[声明来源](../../../packages/protocol/src/extension/business.ts)。凭据只返回存在性；禁止将管理接口的 apiKey 回显到公开 API。

```ts
type ModelProviderView = Omit<ModelProviderView, 'apiKey'>
```

### ModelThinkingDefaults

[声明来源](../../../packages/protocol/src/gateway/index.ts)。从 Pi 内置目录读取的模型思考与输出上限默认值；未知模型保持空等级并允许手工配置。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `recognized` | `boolean` |  |
| `thinkingLevels` | `("off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max")[]` |  |
| `defaultThinkingLevel` | `"off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max"` |  |
| `thinkingMode?` | `ThinkingMode &#124; undefined` |  |
| `maxOutputTokens?` | `number &#124; undefined` | Pi 内置目录声明的最大输出 Token；未知模型省略。 |

### OperationOutcome

[声明来源](../../../packages/protocol/src/extension/common.ts)。

```ts
type OperationOutcome = 'not-dispatched' | 'known' | 'unknown'
```

### PickDirectoryInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `prompt` | `string` |  |

### Project

[声明来源](../../../packages/protocol/src/domain/workspace.ts)。项目资料与会话归组入口；项目文件夹沿用现有工具策略与宿主敏感目录排除。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `name` | `string` |  |
| `description?` | `string &#124; undefined` |  |
| `directory` | `string` | 主要文件夹，作为默认工作目录和 Git 工作树管理入口。 |
| `additionalDirectories?` | `readonly string[] &#124; undefined` | 其他项目文件夹；缺省为空，项目任务可在这些目录中按现有策略访问。 |
| `agentId?` | `string &#124; undefined` | 缺失表示共享，存在时只允许该 Agent 创建关联会话或选择项目目录。 |
| `createdAt` | `string` |  |
| `updatedAt` | `string` |  |
| `revision?` | `string &#124; undefined` | 持久化乐观锁修订令牌（不透明字符串，回传至 If-Match）；新建入参可省略。 |

### ProjectQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId?` | `string &#124; undefined` |  |

### ProjectWorktrees

[声明来源](../../../packages/protocol/src/domain/worktree.ts)。查询不创建目录；不支持 Git 的项目仍返回原因与建议路径。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `supported` | `boolean` |  |
| `reason` | `string &#124; null` |  |
| `suggestedPath` | `string` |  |
| `worktrees` | `GitWorktree[]` |  |

### QuestionAnswer

[声明来源](../../../packages/protocol/src/domain/question.ts)。用户可仅选择、仅填写文字，或同时选择并补充说明。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `questionId` | `string` |  |
| `selectedOptionIds` | `readonly string[]` |  |
| `text` | `string` |  |

### RecallGetInput

[声明来源](../../../packages/protocol/src/domain/history.ts)。

```ts
type RecallGetInput = GetMemoryInput | HistoryGetInput
```

### RecallSearchInput

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `sources?` | `("history" &#124; "files")[] &#124; undefined` |  |
| `sessionId?` | `string &#124; undefined` |  |
| `from?` | `string &#124; undefined` |  |
| `to?` | `string &#124; undefined` |  |
| `currentWorkspaceOnly?` | `boolean &#124; undefined` |  |
| `cursor?` | `string &#124; undefined` |  |
| `query` | `string` |  |
| `scope?` | `"daily" &#124; "people" &#124; "groups" &#124; "archive" &#124; undefined` |  |
| `type?` | `"fact" &#124; "preference" &#124; "decision" &#124; "commitment" &#124; undefined` |  |
| `entity?` | `string &#124; undefined` |  |

### RecallSearchResult

[声明来源](../../../packages/protocol/src/domain/history.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `matches` | `(HistoryMatch &#124; ({ path: string; line: number; excerpt: string; revision: string; evidence?: "current" &#124; "historical" &#124; "expired" &#124; "uncertain"; type?: string &#124; null; eventTime?: string &#124; null; confirmedAt?: string &#124; null; } & { source: "file"; }))[]` |  |
| `history?` | `{ sessions: number; messages: number; bytes: number; excluded: number; oversized: number; } &#124; undefined` |  |
| `nextCursor` | `string &#124; null` |  |
| `scanned` | `{ files: number; bytes: number; scope: string; lastPath: string &#124; null; }` |  |
| `incomplete` | `boolean` |  |
| `truncated` | `boolean` |  |

### RemoveProjectWorktreeInput

[声明来源](../../../packages/protocol/src/domain/worktree.ts)。只删除已预览且无引用的干净工作树，不删除分支或强制清理。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` |  |
| `revision` | `string` |  |
| `confirmIgnoredFiles?` | `boolean &#124; undefined` |  |

### RequestOptions

[声明来源](../../../packages/protocol/src/extension/common.ts)。只结束本次等待；取消不承诺回滚已经提交的业务。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `signal?` | `AbortSignal &#124; undefined` |  |

### ResolvedSidebarProjectAction

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。注册到 `sidebar.left.project.action` 且经宿主装配后的可执行项目动作。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `extensionId` | `string` |  |
| `contributionId` | `string` |  |
| `title` | `string` |  |
| `run` | `() => Promise<void>` | 执行时沿用调用 getProjectActions 时的只读项目快照。 |

### ResolveQuestionInput

[声明来源](../../../packages/protocol/src/domain/question.ts)。HTTP 回答按整组原子提交，跳过不携带答案。

```ts
type ResolveQuestionInput = { action: 'answer'; answers: readonly QuestionAnswer[] } | { action: 'skip' }
```

### Run

[声明来源](../../../packages/protocol/src/domain/session.ts)。Run 实体契约

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | Run 唯一标识 |
| `sessionId` | `string` | 所属 Session 标识 |
| `status` | `RunStatus` | 当前状态 |
| `input` | `string` | 从 SQLite 输入引用投影的原始提交，不对应 runs 表字段；方案实施时为空。 |
| `planImplementation?` | `PlanImplementationTarget &#124; undefined` | 方案卡片发起的目标，从创建事件投影，不对应正式用户消息。 |
| `attachments?` | `readonly ChatAttachment[] &#124; undefined` | 从原始输入记录投影的有序附件元数据，不对应 runs 表字段；无附件时可省略。 |
| `references?` | `readonly ContentReference[] &#124; undefined` | 从原始输入 JSON 投影的有序引用快照，不对应 runs 表字段。 |
| `commandSpans?` | `readonly CommandSpan[] &#124; undefined` | 用户确认的命令在原文中的位置。 |
| `agentId` | `string` | 从所属 Session 投影的固定 Agent 归属。 |
| `execution` | `RunExecutionSnapshot` | 从 Session 与渠道入站关联派生的来源；Run 表不保存副本。 |
| `effectiveAccessPolicy?` | `RunAccessPolicy &#124; undefined` | 最近一次接管执行时记录的访问策略，仅用于审计和审批状态判断。 |
| `modelTurns` | `number` | 从普通请求登记事件的最大 turn 派生；含失败和中断，压缩不计，编辑清除事件后归零。 |
| `createdAt` | `string` | 创建时间（ISO 8601） |
| `updatedAt` | `string` | 更新时间（ISO 8601） |
| `result` | `string &#124; null` | 完成事件投影的最终回答；仅 completed 状态可见，不对应 runs 表字段。 |
| `errorReason` | `string &#124; null` | 失败或异常终止的原因码与描述（如 MODEL_TIMEOUT、TOOL_OUTCOME_UNKNOWN） |
| `errorDetails?` | `string &#124; undefined` | 失败事件中的错误详情；凭据脱敏并由持久化事件投影，未取得详情时省略。 |

### RunDetails

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `run` | `Run` |  |
| `pendingApproval` | `Approval &#124; null` |  |
| `pendingQuestion` | `RunQuestion &#124; null` |  |

### RunEvent

[声明来源](../../../packages/protocol/src/extension/business.ts)。事件 type 决定 data 的判别联合；序号只用于同一 Run 内续读。

```ts
type RunEvent = TypedRunEvent
```

### RunEventPage

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type RunEventPage = Omit<RunEventPage, 'events'> & { events: readonly RunEvent[] }
```

### RunEventQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `after?` | `number &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### RunHandle

[声明来源](../../../packages/protocol/src/domain/session.ts)。Run 操作的即时状态快照，不等待后台执行结束。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `runId` | `string` |  |
| `sessionId` | `string` |  |
| `status` | `RunStatus` |  |

### RunQuestion

[声明来源](../../../packages/protocol/src/domain/question.ts)。同一个工具调用的问题组及用户提交事实；回答不改写 Run.input。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `runId` | `string` |  |
| `toolCallId` | `string` |  |
| `questions` | `readonly QuestionItem[]` |  |
| `status` | `"pending" &#124; "expired" &#124; "cancelled" &#124; "answered" &#124; "skipped"` |  |
| `answers` | `readonly QuestionAnswer[] &#124; null` |  |
| `createdAt` | `string` |  |
| `resolvedAt` | `string &#124; null` |  |

### RunWatchInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `after?` | `number &#124; undefined` |  |

### SecretStorage

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。仅访问本扩展的密钥；与普通配置分开保存，不提供枚举或跨扩展寻址。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `get` | `(key: string) => Promise<string &#124; undefined>` | 读取本扩展指定键的密钥；缺失时返回 undefined。 |
| `store` | `(key: string, value: string) => Promise<void>` | 原子保存本扩展密钥；失败不会回显正文。 |
| `delete` | `(key: string) => Promise<void>` | 删除本扩展的指定密钥。 |

### Session

[声明来源](../../../packages/protocol/src/domain/session.ts)。Session 实体契约

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | Session 唯一标识 |
| `sessionKey` | `string` | 逻辑路由的稳定键；同一路由的当前与历史会话实体共享此值。 |
| `agentId` | `string` | 绑定的 Agent 标识（不可变） |
| `executionMode?` | `AgentExecutionMode &#124; undefined` | 会话创建时从 Agent 继承并固化的执行模式（不可变）；旧数据缺省投影为 host。 |
| `projectId` | `string &#124; null` | 普通本地会话的固定项目归属；主会话、渠道会话和沙盒会话为 null。 |
| `workDirectory?` | `string &#124; null &#124; undefined` | 会话显式选择的目录路径；null 或缺失时依次继承所属项目、Agent 默认目录，仅影响后续执行。 |
| `modelId?` | `string &#124; null &#124; undefined` | 会话模型覆盖；null 或缺失时继承当前 Agent。 |
| `thinkingLevel?` | `"off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max" &#124; null &#124; undefined` | 会话思考等级；null 或缺失时继承当前模型默认值。 |
| `mode` | `SessionMode` | 持续的工作模式，由创建入口明确初始化。 |
| `permissionMode?` | `AccessMode &#124; null &#124; undefined` | 会话权限偏好；null 或缺失时继承 Agent，显式切换实时作用于当前执行尚未准入的工具。 |
| `title?` | `string &#124; null &#124; undefined` | 会话显示标题；未命名或未设置时为 null。 |
| `createdAt` | `string` | 创建时间（ISO 8601） |
| `status` | `SessionStatus` | 由宿主管理的生命周期；执行中、待审批等状态属于 Run。 |
| `expiresAt?` | `string &#124; null &#124; undefined` | 宿主按当前启动策略投影的预计清理时间，不作为持久化输入。 |
| `channel?` | `string &#124; null &#124; undefined` | 宿主按入站记录投影的只读实际渠道标识（如 wecom、mixed），不作为持久化写入字段。 |
| `revision?` | `string &#124; undefined` | 持久化乐观锁修订令牌（不透明字符串，回传至 If-Match）；新建入参可省略。 |

### SessionFilePage

[声明来源](../../../packages/protocol/src/domain/attachment.ts)。列表中只返回已提交的独立资源，nextCursor 为 null 表示已读到末页。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `items` | `readonly FileAttachment[]` |  |
| `nextCursor` | `string &#124; null` |  |

### SessionFileQuery

[声明来源](../../../packages/protocol/src/domain/attachment.ts)。旧列表接口仍返回全部；分页入口按提交记录的稳定顺序续读。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `cursor?` | `string &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### SessionFileUploadInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `fileName` | `string` |  |
| `mimeType` | `string` |  |
| `bytes` | `Uint8Array<ArrayBufferLike>` |  |

### SessionInputResponse

[声明来源](../../../packages/protocol/src/gateway/session-input.ts)。单项受理身份和最新快照；受理后即使立即送达也保留稳定身份。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `inputRef` | `string` |  |
| `queue` | `SessionInputSnapshot` |  |

### SessionInputSnapshot

[声明来源](../../../packages/protocol/src/domain/session-input.ts)。队列更新流的完整有界快照；revision 不占用 Run SSE 序号。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `sessionId` | `string` |  |
| `revision` | `number` |  |
| `pausedReason` | `"USER_CANCELLED" &#124; "RUN_FAILED" &#124; "INPUT_FAILED" &#124; null` |  |
| `inputs` | `readonly SessionInputView[]` |  |
| `replies?` | `readonly WebReplyStatus[] &#124; undefined` | 渠道会话近期 Web 任务的实际投递状态，回执独立于执行终态。 |
| `latestRunId?` | `string &#124; null &#124; undefined` | 外部会话最近创建的任务；即使两次快照间任务已结束，客户端也可发现新增对话。 |
| `activeRunId` | `string &#124; null` |  |

### SessionKey

[声明来源](../../../packages/protocol/src/domain/session-key.ts)。Session 路由键；实体 ID 与逻辑路由键保持独立。 统一采用固定 6 段格式：`agent:<agentId>:<channel>:<account>:<kind>:<targetId>`。

```ts
type SessionKey = string
```

### SessionListItem

[声明来源](../../../packages/protocol/src/gateway/index.ts)。Session 列表条目；能力仅是服务端计算的入口视图，不写入 Session 实体。

```ts
type SessionListItem = import('../domain/session.js').Session & {
  capabilities: SessionCapabilities
  /** 当前未结束 Run 的状态；无活跃 Run 为 null。 */
  activeRunStatus: import('../domain/session.js').RunStatus | null
}
```

### SessionMessageView

[声明来源](../../../packages/protocol/src/gateway/index.ts)。历史消息的只读来源视图；由所属 Run 从 Session 与入站关联派生的 execution 投影。

```ts
type SessionMessageView = import('../domain/session.js').Message & {
  /** 乐观消息尚未持久化时可省略；持久化来源不可验证时为 null。 */
  origin?: import('../domain/session.js').RunExecutionSnapshot['origin'] | null
}
```

### SessionPlanDocument

[声明来源](../../../packages/protocol/src/domain/planning.ts)。完整 Markdown 正文与最新修订；读取不得返回可误用于覆盖的截断内容。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `content` | `string` |  |
| `id` | `string` |  |
| `title` | `string` |  |
| `fileName` | `string` |  |
| `revision` | `string` |  |
| `createdAt` | `string` |  |
| `updatedAt` | `string` |  |
| `href` | `string` | 会话内只读入口；Web 拦截后通过带鉴权的客户端加载。 |

### SessionPlanSummary

[声明来源](../../../packages/protocol/src/domain/planning.ts)。会话内计划的稳定身份；文件名不随标题编辑或工作目录切换变化。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` |  |
| `title` | `string` |  |
| `fileName` | `string` |  |
| `revision` | `string` |  |
| `createdAt` | `string` |  |
| `updatedAt` | `string` |  |
| `href` | `string` | 会话内只读入口；Web 拦截后通过带鉴权的客户端加载。 |

### SessionQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。游标是不透明字符串；缺省查询沿用宿主业务范围。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId?` | `string &#124; undefined` |  |
| `projectId?` | `string &#124; undefined` |  |
| `cursor?` | `string &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### SessionRouteResponse

[声明来源](../../../packages/protocol/src/gateway/index.ts)。主会话获取/reset 与普通 Session 详情共用的响应。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `session` | `Session` |  |
| `activeRunId` | `string &#124; null` |  |
| `capabilities` | `SessionCapabilities` |  |

### SessionSummaryItem

[声明来源](../../../packages/protocol/src/gateway/index.ts)。CLI 与管理界面读取的 Session 实体活动摘要。

```ts
type SessionSummaryItem = import('../domain/session.js').SessionSummary
```

### SessionSummaryQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `all?` | `boolean &#124; undefined` |  |
| `agentId?` | `string &#124; undefined` |  |
| `projectId?` | `string &#124; undefined` |  |
| `cursor?` | `string &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### SetAgentAccessModeInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

```ts
type SetAgentAccessModeInput = UpdateAgentAccessModeInput
```

### SettingsSectionProps

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。设置页扩展区 `settings.section` 渲染组件接收的标准 Props。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `extensionId` | `string` |  |
| `theme` | `"light" &#124; "dark"` |  |
| `locale` | `string` |  |

### SidebarOrderPreferences

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。单栏列表置顶与手动顺序偏好（只读投影）。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `pinnedIds` | `readonly string[]` |  |
| `orderedIds` | `readonly string[]` |  |

### SidebarPreferencesSnapshot

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。侧栏设备显示偏好快照。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `projects` | `SidebarOrderPreferences` |  |
| `conversations` | `SidebarOrderPreferences` |  |

### SidebarProjectActionContext

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。项目行菜单动作 `sidebar.left.project.action` 接收的只读上下文。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `project` | `Project` |  |
| `sessions` | `readonly Session[]` |  |

### SidebarProjectHostActions

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。左侧项目区可调用的宿主类型化操作；路由、表单与删除确认由宿主持有。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `selectSession` | `(sessionId: string) => void` |  |
| `startNewSession` | `(projectId?: string &#124; null, agentId?: string) => void` |  |
| `openCreateProject` | `() => void` |  |
| `openEditProject` | `(projectId: string) => void` |  |
| `openDeleteProject` | `(projectId: string) => void` |  |
| `renameSession` | `(sessionId: string, title: string &#124; null) => Promise<void>` |  |
| `deleteSession` | `(sessionId: string) => Promise<void>` |  |
| `updateProjectPreferences` | `(preferences: SidebarOrderPreferences) => void` |  |
| `updateConversationPreferences` | `(preferences: SidebarOrderPreferences) => void` |  |

### SidebarProjectSnapshot

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。左侧项目区 `sidebar.left.project` 的只读业务快照。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `projects` | `readonly Project[]` |  |
| `sessions` | `readonly Session[]` |  |
| `agents` | `readonly AgentSummary[]` |  |
| `currentSessionId` | `string &#124; null` |  |
| `draftProjectId` | `string &#124; null` |  |
| `searchQuery` | `string` |  |
| `capabilities` | `Readonly<Record<string, SessionCapabilities>>` |  |
| `runStatuses` | `Readonly<Record<string, RunStatus &#124; null>>` |  |
| `preferences` | `SidebarPreferencesSnapshot` |  |

### SidebarProjectViewProps

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。渲染 `sidebar.left.project` 视图组件接收的完整 Props。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `snapshot` | `SidebarProjectSnapshot` |  |
| `actions` | `SidebarProjectHostActions` |  |
| `getProjectActions` | `(project: Project) => readonly ResolvedSidebarProjectAction[]` | 返回针对指定项目适用的全部已启用扩展动作，替代项目树可直接复用。 |

### SidebarRightTabProps

[声明来源](../../../packages/protocol/src/extension/lifecycle.ts)。右侧多标签容器 `sidebar.right.tab` 渲染组件接收的标准 Props。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `sessionId` | `string &#124; null` |  |
| `agentId` | `string &#124; null` |  |
| `onClose` | `() => void` |  |

### SkillListResponse

[声明来源](../../../packages/protocol/src/domain/skill.ts)。Agent Skill 查询预览；current 表示显式指定本次工作目录（包括不使用目录）。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `directorySelection` | `"current" &#124; "agent"` |  |
| `skills` | `readonly SkillSummary[]` |  |
| `diagnostics` | `readonly SkillDiagnostic[]` |  |

### SkillQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `directory?` | `string &#124; null &#124; undefined` |  |
| `sessionId?` | `string &#124; undefined` |  |
| `permissionMode?` | `AccessMode &#124; null &#124; undefined` |  |

### SpanPageQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `cursor?` | `string &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### StartRunInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。来源、Agent 与执行配置由宿主解析，不接受调用方伪造。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `sessionId` | `string` |  |
| `input` | `string` |  |
| `attachmentIds?` | `readonly string[] &#124; undefined` |  |
| `references?` | `readonly ContentReference[] &#124; undefined` | 有序引用快照；正文、附件与引用至少一项非空。 |
| `commandSpans?` | `readonly CommandSpan[] &#124; undefined` | 用户确认的命令在原文中的位置。 |

### SteerQueuedInput

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `inputRef` | `string` |  |
| `revision` | `number` |  |
| `runId` | `string` |  |

### SubmitSessionInput

[声明来源](../../../packages/protocol/src/domain/session-input.ts)。提交内容与投递方式；客户端不得指定 Run 来源身份。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `input` | `string` |  |
| `attachmentIds?` | `readonly string[] &#124; undefined` |  |
| `references?` | `readonly ContentReference[] &#124; undefined` |  |
| `commandSpans?` | `readonly CommandSpan[] &#124; undefined` | 用户确认的命令位置，按原文顺序保存。 |

### TelemetryEventPage

[声明来源](../../../packages/protocol/src/domain/trace.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `events` | `readonly TelemetryEvent[]` |  |
| `nextCursor` | `number &#124; null` |  |

### TelemetryEventQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `after?` | `number &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### TelemetrySpanPage

[声明来源](../../../packages/protocol/src/domain/trace.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `trace` | `TelemetryTrace` |  |
| `spans` | `readonly TelemetrySpan[]` |  |
| `nextCursor` | `string &#124; null` |  |

### TelemetryTracePage

[声明来源](../../../packages/protocol/src/domain/trace.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `traces` | `readonly TelemetryTrace[]` |  |
| `nextCursor` | `string &#124; null` |  |

### ToolEffect

[声明来源](../../../packages/protocol/src/domain/tool.ts)。工具副作用分类。

```ts
type ToolEffect = 'read' | 'write' | 'execute'
```

### TracePageQuery

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `cursor?` | `string &#124; undefined` |  |
| `limit?` | `number &#124; undefined` |  |

### UpdateAgentConfigurationInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。部分更新 Agent 配置；至少提供一项，省略项保持不变，不接受 null 或修改稳定 ID。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `name?` | `string &#124; undefined` |  |
| `modelId?` | `string &#124; undefined` |  |
| `workspace?` | `string &#124; undefined` | 绝对路径或 ~/；保存时校验格式，新 Run 校验目录存在性与资源授权。 |
| `accessMode?` | `AccessMode &#124; undefined` |  |
| `executionMode?` | `AgentExecutionMode &#124; undefined` |  |
| `toolCapabilities?` | `AgentToolCapabilities &#124; undefined` |  |

### UpdateAgentInstructionsInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。完整替换默认工作约定；必须携带读取时的版本，空正文表示清空。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `content` | `string` |  |
| `expectedRevision` | `string` |  |

### UpdateMcpServerInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `expectedVersion` | `number` |  |
| `name?` | `string &#124; undefined` |  |
| `enabled?` | `boolean &#124; undefined` |  |
| `transport?` | `McpTransportConfig &#124; undefined` |  |
| `credentials?` | `Readonly<Record<string, string>> &#124; null &#124; undefined` |  |
| `oauthClientSecret?` | `string &#124; null &#124; undefined` | 单独更新或清除预注册 OAuth Client Secret；不得与 name/enabled/transport 混合提交。 |

### UpdateModelConfigInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。模型 ID 不可原地修改；`contextWindow: null` 清除上限，省略保持原值；`maxOutputTokens` 必填字段不允许清空。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `name?` | `string &#124; undefined` |  |
| `enabled?` | `boolean &#124; undefined` |  |
| `capabilities?` | `ModelCapability[] &#124; undefined` |  |
| `contextWindow?` | `number &#124; null &#124; undefined` |  |
| `maxOutputTokens?` | `number &#124; undefined` | 正整数更新单次响应最大输出 Token；省略保持原值。 |
| `thinkingLevels?` | `("off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max")[] &#124; undefined` |  |
| `thinkingMode?` | `ThinkingMode &#124; null &#124; undefined` |  |
| `defaultThinkingLevel?` | `"off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max" &#124; null &#124; undefined` | null 清除默认等级。 |
| `reasoningSummary?` | `ReasoningSummary &#124; null &#124; undefined` | 仅 openai-responses 协议支持；null 清除显式值并回到默认关闭。 |
| `strictTools?` | `boolean &#124; null &#124; undefined` | 仅 google-generative-ai / openai-responses / openai-chat-completions 支持；null 清除显式值并回到默认。 |
| `promptCacheKeyMode?` | `"enabled" &#124; "auto" &#124; "disabled" &#124; null &#124; undefined` | 仅 openai-responses / openai-chat-completions 支持；null 清除显式值并回到默认。 |

### UpdateModelProviderInput

[声明来源](../../../packages/protocol/src/gateway/index.ts)。更新模型供应商；`apiKey: null` 表示删除已保存的凭据。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `name?` | `string &#124; undefined` |  |
| `api?` | `ModelProviderApi &#124; undefined` |  |
| `baseUrl?` | `string &#124; undefined` |  |
| `enabled?` | `boolean &#124; undefined` |  |
| `apiKey?` | `string &#124; null &#124; undefined` |  |

### UpdateProjectInput

[声明来源](../../../packages/protocol/src/domain/workspace.ts)。仅修改明确提交的字段；null 清除简介或改为共享项目。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `name?` | `string &#124; undefined` |  |
| `description?` | `string &#124; null &#124; undefined` |  |
| `directory?` | `string &#124; undefined` |  |
| `additionalDirectories?` | `readonly string[] &#124; undefined` | 提交完整的附加文件夹列表；空数组清空，省略保留现值。 |
| `agentId?` | `string &#124; null &#124; undefined` |  |

### UpdateSessionInput

[声明来源](../../../packages/protocol/src/domain/session.ts)。只更新明确提交的字段；权限可运行中修改，模型、等级、目录与工作模式仍要求空闲。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `modelId?` | `string &#124; null &#124; undefined` | 会话模型覆盖；null 清除覆盖，省略保留现值；修改模型未提交等级时清除旧等级。 |
| `thinkingLevel?` | `"off" &#124; "minimal" &#124; "low" &#124; "medium" &#124; "high" &#124; "xhigh" &#124; "max" &#124; null &#124; undefined` | 会话思考等级；null 继承当前模型默认值，省略保留现值。 |
| `title?` | `string &#124; null &#124; undefined` |  |
| `workDirectory?` | `string &#124; null &#124; undefined` | 后续本地执行的目录路径；null 继承所属项目或 Agent，省略保留；渠道不能覆盖。 |
| `mode?` | `SessionMode &#124; undefined` |  |
| `permissionMode?` | `AccessMode &#124; null &#124; undefined` | null 清除会话覆盖并应用当前 Agent 默认权限；保存成功后尚未准入的工具立即生效。 |

### UpdateWecomChannelConfigurationInput

[声明来源](../../../packages/protocol/src/gateway/channels.ts)。完整替换企业微信非敏感设置和路由；修订冲突必须重读并合并，保存后在线应用。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `expectedRevision` | `string` |  |
| `configuration` | `WecomChannelSetting` |  |
| `bindings` | `ChannelBindingSetting[]` |  |
| `replacement?` | `{ accountId: string; secret: string; } &#124; undefined` | 更换该账号的 Bot ID 时使用；先验证新凭据，成功后由 Gateway 分配新的账号 ID。 |

### UpdateWecomChannelCredentialInput

[声明来源](../../../packages/protocol/src/gateway/channels.ts)。单独更新已保存账号的 Secret；null 删除，响应不返回正文，保存后在线重建连接。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `expectedRevision` | `string` |  |
| `secret` | `string &#124; null` |  |

### UpdateWecomChannelCredentialResult

[声明来源](../../../packages/protocol/src/gateway/channels.ts)。凭据写入成功仅确认存在性，不返回 Secret 或修改非敏感配置修订。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `hasCredentials` | `boolean` |  |
| `applyErrorCode?` | `"CHANNEL_CONFIG_APPLY_FAILED" &#124; undefined` | 凭据已写入但在线应用失败；重新保存配置可重试应用已保存凭据。 |

### WecomChannelConfiguration

[声明来源](../../../packages/protocol/src/gateway/channels.ts)。企业微信设置与运行时连接状态分开读取；宿主覆盖配置时只允许查看。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `settingsRevision` | `string` |  |
| `configuration` | `WecomChannelSetting` |  |
| `bindings` | `ChannelBindingSetting[]` |  |
| `credentials` | `Record<string, ChannelCredentialStatus>` |  |
| `editable` | `boolean` |  |
| `applyErrorCode?` | `"CHANNEL_CONFIG_APPLY_FAILED" &#124; undefined` | 内容已保存但当前实例在线应用失败；可重新保存续做，认证结果另读账号状态。 |

### WecomChannelConfigurationResult

[声明来源](../../../packages/protocol/src/extension/business.ts)。保存与在线应用分别表达；applyErrorCode 不会抹除已保存的修订事实。

```ts
type WecomChannelConfigurationResult = WecomChannelConfiguration
```

### WorkspaceTarget

[声明来源](../../../packages/protocol/src/extension/business.ts)。已有会话的目录访问偏好从宿主读取，显式 permissionMode 只供草稿。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | `string` |  |
| `path` | `string` |  |
| `sessionId?` | `string &#124; undefined` |  |
| `permissionMode?` | `AccessMode &#124; null &#124; undefined` |  |

### WorktreeRemovalPreview

[声明来源](../../../packages/protocol/src/domain/worktree.ts)。删除预览固化目录状态，提交时必须重新核对 revision。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `worktree` | `GitWorktree` |  |
| `blockers` | `string[]` |  |
| `sessions` | `{ sessionId: string; title: string &#124; null; }[]` |  |
| `ignoredPaths` | `string[]` |  |
| `ignoredCount` | `number` |  |
| `revision` | `string` |  |

### WorktreeTarget

[声明来源](../../../packages/protocol/src/extension/business.ts)。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` |  |

### WriteMemoryDocumentInput

[声明来源](../../../packages/protocol/src/domain/memory.ts)。文件更新必须基于读取到的 revision；null 只允许新建。

| 字段 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` |  |
| `expectedRevision` | `string &#124; null` |  |
| `content` | `string` |  |
