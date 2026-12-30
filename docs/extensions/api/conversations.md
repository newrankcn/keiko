# 智能体、会话与运行

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## Agents

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| agents.list(query: AgentQuery) | AgentList | 基础只读；摘要和默认目标 |
| agents.get(agentId: string) | AgentConfigurationView | 基础只读；结构化有效配置 |
| agents.create(input: CreateAgentInput) | AgentConfigurationView | agent:manage；初始化后登记，可立即创建会话 |
| agents.update(agentId: string, input: UpdateAgentConfigurationInput) | AgentConfigurationView | agent:manage；全量校验后原子保存提交字段 |
| agents.setModel(agentId: string, input: AssignAgentModelInput) | AgentSummary | agent:manage；input.modelId 必须已启用 |
| agents.setAccessMode(agentId: string, input: SetAgentAccessModeInput) | AgentSummary | agent:manage；input.accessMode 对后续执行生效 |
| agents.previewDeletion(agentId: string) | AgentDeletionPreview | agent:manage；检查删除范围与影响修订 |
| agents.delete(agentId: string, input: DeleteAgentConfirmation, options: IdempotentOptions) | JobSummary | agent:manage；input.impactRevision 必填，等待实际清理 |
| agents.instructions.get(agentId: string) | AgentInstructionsDocument | 基础只读；Agent 专属 AGENTS.md |
| agents.instructions.update(agentId: string, input: UpdateAgentInstructionsInput) | AgentInstructionsDocument | agent:manage；正文及 expectedRevision |

Agent 名称、模型、默认目录和访问模式使用明确字段，不允许补写任意启动配置。宿主托管字段拒绝修改；不修改已经接管的本次执行配置。

默认 Agent、忙碌目标及仍有管理操作引用的目标不可删除。删除必须带预览确认及稳定键；失败保留 Job 和核对信息，不能把传输中断当作清理已撤销。专属数据和目录的删除边界由业务处理器统一裁决。

## Sessions

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| sessions.list(query: SessionQuery) | ListResult<SessionListItem> | 基础只读；支持 Agent/项目筛选和有界分页 |
| sessions.listSummaries(query: SessionSummaryQuery) | ListResult<SessionSummaryItem> | 基础只读；摘要读取 |
| sessions.get(sessionId: string) | SessionRouteResponse | 基础只读；实体、路由和入口能力 |
| sessions.findByKey(sessionKey: SessionKey) | SessionRouteResponse | 基础只读；稳定逻辑寻址 |
| sessions.create(input: CreateSessionInput, options: IdempotentOptions) | Session | chat:write（启用或继承 full 模式另需 chat:full_access）；同次提交复用键 |
| sessions.update(sessionId: string, input: UpdateSessionInput) | Session | chat:write（启用或恢复继承 full 模式另需 chat:full_access）；偏好及标题更新 |
| sessions.delete(sessionId: string) | void | chat:write；关闭队列并按统一业务清理 |
| sessions.getConversation(sessionId: string, input: ConversationQuery) | ConversationSnapshot | 基础只读；历史展示快照 |
| sessions.listMessages(sessionId: string, input: MessageQuery) | ListResult<SessionMessageView> | 基础只读；精确字符串记录 ID 游标 |
| sessions.listFiles(sessionId: string) | ListResult<FileAttachment> | 基础只读；完整独立资源列表，不会用第一页替代 |
| sessions.listFilePage(sessionId: string, query: SessionFileQuery) | SessionFilePage | 基础只读；按新到旧返回 items，将 nextCursor 传回 cursor，limit 默认 30、最多 100 |
| sessions.uploadFile(sessionId: string, input: SessionFileUploadInput, options: IdempotentOptions) | FileAttachment | chat:write；独立资源上传；扩展二进制输入仍受单件 10 MiB 的 IPC 预算限制，不能绕过消息校验 |

CreateSessionInput 字段见[公共输入](./README.md)。Agent 和项目归属受宿主校验；外部来源会话不能由普通客户端伪造入站。新 Run 按会话当前偏好解析配置；旧执行保持自己的配置快照。

标题自动生成、上下文统计和性能允许尚未可得；API 不用轮询或零值伪造完成。快照展示水位与正式消息顺序一致，不能把流式 provisional 正文作为已提交消息。

## Runs 与事件

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| runs.start(input: StartRunInput, options: IdempotentOptions) | RunHandle | chat:write（full 会话另需 chat:full_access）；创建原 Session 的一轮执行 |
| runs.get(runId: string) | RunDetails | 基础只读；状态、待审批及待答问题 |
| runs.edit(runId: string, input: EditRunInput, options: IdempotentOptions) | RunHandle | chat:write（full 会话另需 chat:full_access）；编辑最后一轮并重新生成 |
| runs.continue(runId: string, options: IdempotentOptions) | RunHandle | chat:write（full 会话另需 chat:full_access）；继续最后一轮失败/停止的原 Run |
| runs.cancel(runId: string) | RunHandle | chat:write；请求取消，等待状态变化核对 |
| runs.resume(runId: string) | RunHandle | chat:write（full 会话另需 chat:full_access）；恢复可恢复的未结束执行，受原准入限制 |
| runs.listEvents(runId: string, input: RunEventQuery) | RunEventPage | 基础只读；读取已持久化 JSON 事件页 |
| runs.watch(runId: string, input: RunWatchInput) | AsyncIterable<RunEvent> | 基础只读；从 seq 水位读取并监听到本次终态 |

同一 Session 最多一个未结束 Run；冲突为 WORKSPACE_BUSY。模型参数必须整轮提交后才执行工具；终态不可被自动回调覆盖。编辑/继续原 Run 前必须等待旧执行器实际退出。

Run 与队列输入支持可选 `commandSpans`，用于保留已确认的行内命令；有标签时发送原文和位置，不改写 `input`。编辑时更改带标签的原文必须声明新位置，空数组清除。见 [CommandSpan](../../reference/http/schemas.md#commandspan)。

本地会话的 `runs.start/edit` 和 `sessions.inputs.enqueue/edit` 使用相同的 [ContentReference](../../reference/http/schemas.md#contentreference)。行内引用按未裁剪 `input` 的 UTF-16 插入点 `offset` 排列，不能切开字符代理对或命令标签。旧列表可全部省略位置；已有位置时不能降级。编辑 Run 时，正文不变可省略引用，改写正文须同步更新已有位置或传 `references: []` 清除。编辑队列项是完整替换，省略引用即清除。按原数组顺序读取快照即可还原同位置的多段引用。位置不进入模型提示词。

本地直发按会话保存首次受理的键摘要和请求摘要，重启或缓存淘汰后仍可用原键、原投递方式和原清单核对。附件顺序参与幂等；编辑不修改首次请求摘要。编辑和继续保留各自操作键及原业务提交边界。

```ts
// 目标用法：在已激活的处理器中创建并观察一轮执行。
const run = await ctx.api.runs.start(
  { sessionId, input: '分析当前项目' },
  { idempotencyKey: operationKey, signal: call.signal },
)
for await (const event of ctx.api.runs.watch(run.runId, {}, { signal: call.signal })) {
  // 先处理事件，成功后保存 event.seq，重连时从该水位续读。
  await consumeEvent(event)
}
```

事件按 seq 有序，可能因重连重复，消费者排重。慢消费者不造成无限缓存；终态、取消或退出循环关闭本次监听。显式重开原 Run 后需要新建监听。SDK 不从事件缺失推断完成，不自动重放业务写入。

## 输入队列、审批与问题

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| sessions.inputs.get(sessionId: string) | SessionInputSnapshot | 基础只读；完整队列快照 |
| sessions.inputs.enqueue(sessionId: string, input: SubmitSessionInput, options: IdempotentOptions) | SessionInputResponse | chat:write（full 会话另需 chat:full_access）；inputRef 是字符串，可能立即送达 |
| sessions.inputs.edit(sessionId: string, input: EditQueuedInput) | SessionInputSnapshot | chat:write（full 会话另需 chat:full_access）；inputRef、revision 和编辑字段 |
| sessions.inputs.cancel(sessionId: string, input: CancelQueuedInput) | SessionInputSnapshot | chat:write；inputRef、revision |
| sessions.inputs.steer(sessionId: string, input: SteerQueuedInput) | SessionInputSnapshot | chat:write（full 会话另需 chat:full_access）；inputRef、revision、明确目标及原业务校验 |
| sessions.inputs.resume(sessionId: string) | SessionInputSnapshot | chat:write（full 会话另需 chat:full_access）；恢复自动发送，不改变历史事实 |
| sessions.inputs.watch(sessionId: string) | AsyncIterable<SessionInputSnapshot> | 基础只读；先交付快照，再合并最新变化 |
| approvals.resolve(approvalId: string, input: ApprovalDecision) | Approval | chat:approve；提交真实用户决定 |
| questions.answer(input: AnswerQuestionInput) | RunQuestion | chat:write；runId、questionId、答案或显式 skip |

人工等待期间分别查询和提交，不挂起一个等待人操作的业务请求。相同最终决定/答案按原业务规则返回，冲突不得覆盖；成功后宿主唤醒原 Run，无需额外 resume。

## 计划与附件

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| plans.list(sessionId: string) | ListResult<SessionPlanSummary> | 基础只读；会话计划目录 |
| plans.get(sessionId: string, planId: string) | SessionPlanDocument | 基础只读；Markdown 正文及修订 |
| plans.download(sessionId: string, planId: string) | BinaryContent | 基础只读；导出原 Markdown |
| attachments.getLimits() | ImageLimits & { attachmentLimits } | 基础只读；顶层保留旧图片限制，统一限制在 attachmentLimits |
| attachments.upload(sessionId: string, input: AttachmentUploadInput) | ChatAttachment | chat:write；一次一件，二进制独立传输预算 |
| attachments.get(sessionId: string, attachmentId: string) | BinaryContent | 基础只读；按 Session 鉴权读取 |

附件限用户操作和原有会话来源。普通及项目本地会话支持 UTF-8 文本和静态 PNG、JPEG、WebP。每条最多 8 件、图片最多 4 张，单件最多 10 MiB、总计最多 20 MiB。暂存项不能下载；入队或直发受理后可通过 `attachments.get` 获取。没有任意路径或提前删除接口；不新增外部渠道、沙盒或自动化聊天文件权限。

`runs.start/edit` 和 `sessions.inputs.enqueue/edit` 均只提交一份有序 `attachmentIds`。正式编辑省略时保留，队列编辑省略时清空；显式数组替换，空数组清空。取消或移除最后引用后自动回收无其他依赖的聊天副本。读取消息和队列时以 `attachments` 原序展示，按 `kind` 判断是否需要宽高。旧扩展若只识图，应同步升级；不能过滤文件。

```ts
// 用户选择顺序为 XML、截图、日志；即便响应乱序，Promise.all 的结果也按传入顺序排列。
const attachments = await Promise.all(selected.map((item) =>
  ctx.api.attachments.upload(sessionId, item, { signal: call.signal }),
))
const request = { sessionId, input: '/plan', attachmentIds: attachments.map(({ id }) => id) }
const run = await ctx.api.runs.start(request, { idempotencyKey: operationKey, signal: call.signal })
```

示例中的 `selected` 是用户选定的 `AttachmentUploadInput[]`。普通模式也可用 `input: ''` 只发附件。结果未知时先核对原请求，不自动重传整批。独立资源分页与生命周期见[会话文件](../../reference/http/attachments.md#会话文件)。
