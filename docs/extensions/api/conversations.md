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

Run 创建键在当前 Gateway 进程内排重，成功结果保留最多一小时/1000 条；重启、过期或淘汰后先查事实，不能把 API 类型化误解为获得永久幂等。编辑和继续保留各自操作键及原业务提交边界。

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

## 计划与图片

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| plans.list(sessionId: string) | ListResult<SessionPlanSummary> | 基础只读；会话计划目录 |
| plans.get(sessionId: string, planId: string) | SessionPlanDocument | 基础只读；Markdown 正文及修订 |
| plans.download(sessionId: string, planId: string) | BinaryContent | 基础只读；导出原 Markdown |
| attachments.getLimits() | ImageLimits | 基础只读；张数、字节、像素、格式 |
| attachments.upload(sessionId: string, input: ImageUploadInput) | ImageAttachment | chat:write；二进制独立传输预算 |
| attachments.get(sessionId: string, attachmentId: string) | BinaryContent | 基础只读；按 Session 鉴权读取 |

图片和计划均属于 Session 生命周期。API 不提供任意文件路径或独立提前删除图片的旁路；Run 引用、编辑、恢复仍由原附件事实支持。扩展的图片来源须经过用户操作及现有会话来源校验，类型化方法不自动开放外部渠道入站图片。
