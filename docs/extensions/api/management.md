# 记忆、渠道与业务操作

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## Memory

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| memory.getInfo(agentId: string) | MemoryInfo | memory:manage；有效能力、路径摘要、预算 |
| memory.documents.list(agentId: string) | ListResult<MemoryDocumentSummary> | memory:manage |
| memory.documents.get(agentId: string, path: string) | MemoryDocument | memory:manage；完整正文和 revision |
| memory.documents.write(agentId: string, input: WriteMemoryDocumentInput) | MemoryMutationResult | memory:manage；expectedRevision、路径及字节限制 |
| memory.documents.delete(agentId: string, input: DeleteMemoryDocumentInput) | MemoryMutationResult | memory:manage；path 和 expectedRevision |
| memory.search(agentId: string, input: RecallSearchInput) | RecallSearchResult | memory:manage；记忆与正式历史召回 |
| memory.getFragment(agentId: string, input: RecallGetInput) | MemoryFragment 或 HistoryFragment | memory:manage；命名联合类型按来源缩窄 |
| memory.history.search(agentId: string, input: HistorySearchInput) | HistorySearchResult | memory:manage |
| memory.history.get(agentId: string, input: HistoryGetInput) | HistoryFragment | memory:manage |
| memory.explain(agentId: string, input: MemoryExplainInput) | MemoryExplanation | memory:manage |
| memory.getRecallAudit(agentId: string, runId: string) | MemoryRecallAudit | memory:manage；使用审计 |
| memory.curations.create(agentId: string, input: CreateCurationInput) | CurationJobSummary | memory:manage；正文 requestId 识别同次维护请求 |
| memory.curations.list(agentId: string, input: CurationQuery) | CurationList | memory:manage；分页并返回 control |
| memory.curations.preview(agentId: string, jobId: string) | CurationPreview | memory:manage |
| memory.curations.apply(agentId: string, jobId: string, input: ApplyCurationInput) | CurationPreview | memory:manage；审核后的候选及修订 |
| memory.curations.cancel(agentId: string, jobId: string, input: CurationRevision) | CurationJobSummary | memory:manage；expectedRevision |
| memory.curations.discard(agentId: string, jobId: string, input: CurationRevision) | CurationJobSummary | memory:manage；丢弃未接受内容 |
| memory.curations.rebaseline(agentId: string) | CurationControlSummary | memory:manage；从当前正式历史重建来源起点 |

记忆路径为 Agent 允许的逻辑 Markdown 路径，不是任意宿主文件路径。文档修订、整理任务修订和 requestId 不能用幂等键互相替代。生成和人工审核分开请求，不能挂起请求等待用户确认。

这些 API 是管理者明确授权的 Agent 记忆管理能力，不自动按渠道用户或 runtimeKey 隔离召回范围。模型工具仍遵循其来源和授权要求；扩展不能借管理方法伪造用户授权。

结果未知时重读文档、任务和控制信息；未提交候选不会因新实例激活而被默认接受，写入也不会因取消等待而回滚。

## Channels

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| channels.accounts.list() | ListResult<ChannelAccountSummary> | channel:manage；脱敏连接、认证和错误状态 |
| channels.wecom.getConfiguration() | WecomChannelConfiguration | channel:manage；普通配置及 settingsRevision |
| channels.wecom.updateConfiguration(input: UpdateWecomChannelConfigurationInput) | WecomChannelConfigurationResult | channel:manage；expectedRevision、账号、路由及访问策略；换 Bot 时提交 replacement |
| channels.wecom.setCredential(accountId: string, input: UpdateWecomChannelCredentialInput) | UpdateWecomChannelCredentialResult | channel:manage；保存 Secret 或显式 null 删除 |

保存配置成功和在线连接成功是两件事。结果类型须显式提供保存修订和在线应用结果；已保存但在线应用失败不得抛弃事实或提示用户盲目重写。查询连接/认证状态使用 accounts.list。

宿主管理字段只读，配置写入和在线替换按账号受管收口；已有 Run 和消息保持原事实。Secret 只写，不在配置、列表、日志或错误详情中回显。渠道查询、普通配置与凭据写入统一对齐到 `channel:manage`。

本页不增加通用渠道发消息 API 或宿主任务台账；外部平台业务回写、去重、密钥与投递可靠性由对应 Extension 管理。

## Jobs

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| jobs.list(input: JobListInput) | ListResult<JobSummary> | 基础只读；扩展仅能访问 agent.delete 类型 |
| jobs.get(jobId: string) | JobSummary | 基础只读；同上，父进程核验类型 |
| jobs.findAgentDeletion(agentId: string, idempotencyKey: string) | JobSummary 或 null | 基础只读；核对原删除请求 |
| jobs.retry(jobId: string) | JobSummary | agent:manage；显式重试 agent.delete，等待清理完成 |
| jobs.cancel(jobId: string) | JobSummary | agent:manage；仅业务能证明安全撤销时允许 |

不提供 `jobs.create(type, args)`。Job 参数和执行处理器由业务入口控制；重试仍核验预览、目录身份、配置事实和生命周期。自有 Web 通过内部客户端和管理 HTTP 接口查询其他已定义业务 Job，但扩展不能借参数切换类型扩大权限。

Job 查询成功不是业务成功，必须检查 status/result。失败或中断会保留需核对的 Job；同一 Job 不能并行重试，未解决状态不因传输断开而消失。

## Run 范围 Telemetry

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| telemetry.listRunTraces(runId: string, input: TracePageQuery) | TelemetryTracePage | 基础只读；指定 Run 的链路引用 |
| telemetry.getRunTrace(runId: string, traceId: string, input: SpanPageQuery) | TelemetrySpanPage | 基础只读；父进程裁剪其他 Run 的属性与事件 |
| telemetry.listRunSpanEvents(runId: string, traceId: string, spanId: string, input: TelemetryEventQuery) | TelemetryEventPage | 基础只读；核验 Run/Trace/Span 关联 |

观察数据允许缺失和延迟，未知用量为 null；Trace 游标、事件页索引和 Run 业务 seq 分别按自身类型处理。系统全量 Trace 查询、观察设置及显式清除只由管理 HTTP 接口提供，不对扩展开放。

## Gateway 实例状态

`ctx.api.gateway.getStatus(options?: RequestOptions): Promise<GatewayStatusSummary>` 自 API `1.0.0-alpha.1` 起在 Host 提供。方法通过宿主 IPC 读取当前实例的状态快照，插件调用时无需提供 HTTP Token。此方法与 HTTP `GET /v1/gateway/status` 对齐，属于基础只读能力，无需在 `package.json` 的 `keiko.permissions` 声明独立权限点；由 Client 命令桥触发时仅需已登录用户身份。

`instanceId` 是重启后保持不变的实例 ID，`version` 是正在运行的 Gateway 版本，`state` 是采样时的进程生命周期状态。此方法为只读查询，可传入 `signal` 取消等待，并遵循宿主就绪和退场规则。
