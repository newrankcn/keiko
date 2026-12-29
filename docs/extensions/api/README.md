# 类型化 API 参考

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## 入口与方法目录

```ts
import type { ExtensionContext, KeikoError, RunEvent } from '@keiko/extension-api'
```

Host 与 Client 共用类型入口，宿主通过 `activate(ctx)` 提供运行能力。`ctx.runtime` 区分 `host` 与 `client`。业务方法位于 Host 的 `ctx.api`。宿主按运行域和已批准权限核验调用。

| 参考 | 命名空间与内容 |
| --- | --- |
| [智能体、会话与运行](./conversations.md) | agents、sessions、runs、approvals、questions、输入队列、计划、对话附件与会话文件 |
| [项目、工作目录、模型与 MCP](./resources.md) | projects、worktrees、workspace、models、skills、mcp |
| [记忆、渠道与业务操作](./management.md) | memory、channels、jobs、gateway |
| [Host 贡献与 Client 插槽](./contributions.md) | commands、tools、ui、services |
| [声明生成参考](./declarations.md) | 从公开源码派生的方法签名和类型字段 |
| [权限与错误](./permissions-and-errors.md) | 权限字符串、KeikoError、未知结果、重试边界 |

宿主 Web 使用的 HTTP/SSE 客户端、系统管理及全局 Telemetry 属于[内部客户端边界](../../architecture/gateway-client.md)，不作为另一个公开 SDK 发布，也不是扩展 API 的导入入口。

本参考中列出的命名类型已在 [Protocol 公开入口](../../../packages/protocol/src/extension/index.ts)及其相邻文件声明，相应参数和结果 Schema 由类型派生，宿主直接绑定应用服务。领域对象复用 Protocol 唯一源码，对旧 HTTP 包络的解包由适配层完成；静态检查不代表运行验证通过。

## 参数与返回规则

方法签名遵循 `method(id?, input?, options?)`。需要多个目标时合并到有字段名的输入对象；权限、身份、来源不能由输入正文覆盖。

```ts
/** 调用取消仅结束本次等待，不承诺回滚已提交业务。 */
export interface RequestOptions {
  signal?: AbortSignal;
}

/** 支持操作幂等的方法要求作者提供同次业务提交的稳定键。 */
export interface IdempotentOptions extends RequestOptions {
  idempotencyKey: string;
}

/** 列表未分页时 nextCursor 为 null；空列表以空数组表达。 */
export interface ListResult<T> {
  items: readonly T[];
  nextCursor: string | null;
}
```

方法表省略末尾 `options?: RequestOptions`，标明 IdempotentOptions 的方法除外。返回值默认包在 Promise 中；watch 返回 AsyncIterable，注册返回 Disposable；无业务返回值使用 void。

分页游标作为不透明字符串传回，方法不接受 SQL、表达式或自由字段树。Run 内事件使用 seq 安全整数；inputRef、消息记录 ID 和历史游标保留字符串，禁止转成 Number。

更新输入中省略、null、空数组分别遵循具体字段契约，不能统一理解为“清除”。需要修订的字段使用 `expectedRevision` 或对应领域的 `expectedVersion`，不以幂等键替代版本控制。

## 核心输入和结果

| 类型 | 字段及语义 |
| --- | --- |
| AgentList | ListResult<AgentSummary> 加 defaultAgentId；完整摘要列表，不隐含取得全部管理配置 |
| CreateSessionInput | agentId、sessionKey、projectId、workDirectory、modelId、thinkingLevel、mode、permissionMode、title；会话固定 Agent，创建后不能改绑 |
| StartRunInput | sessionId、input、attachmentIds?、references?、commandSpans?；来源和执行配置由宿主解析 |
| EditRunInput | input、attachmentIds?、references?、commandSpans?；改写正文时须更新已存在的引用位置和命令范围，空数组清除 |
| RunDetails | run、pendingApproval、pendingQuestion；不公开内部执行配置或持久化参数 |
| RunHandle | runId、sessionId、status 等受理结果；受理不表示生成已结束 |
| RunWatchInput | after?: number；只读取 seq 大于给定水位的事件，省略从头读取 |
| RunEventQuery | after?: number、limit?: number；有界读取持久事件，返回 RunEventPage |
| ContentReference | id、content、comment?、offset?；[引用位置](../../reference/http/schemas.md#contentreference)按完整正文的 UTF-16 计数，最多 10 段，原文和批注单段 32 KiB、总计 64 KiB |
| ConversationQuery | before?: string、limit?: number；按 Run 获取历史展示页 |
| ConversationSnapshot | sessionId、runs、activeRunId、nextCursor、capabilities、contextUsage、performance、inputQueue、mode |
| AttachmentUploadInput | fileName、mimeType、bytes: Uint8Array；ImageUploadInput 为兼容别名，统一限制见 `(await ctx.api.attachments.getLimits()).attachmentLimits` |
| ChatAttachment | 图片或文本的公开描述，按 kind 区分，提交时只传同一有序 attachmentIds |
| SessionFilePage | items、nextCursor；独立资源按页读取，和聊天附件清单无关 |
| BinaryContent | bytes: Uint8Array、mimeType、fileName?；Web 可自行转换为 Blob，释放 object URL |

完整字段见 [声明生成参考](./declarations.md)，以相应命名类型为准；字段来自共享类型。领域字段也可查 [HTTP 公共对象资料](../../reference/http/schemas.md)，其中 Extension 前缀类型属于私有宿主管理契约。

## 错误与副作用

失败抛出 KeikoError，不返回 `{ code, data, msg }`。调用方法不得自动替用户重试写入；超时、取消、网络断开和实例退出不等于失败回滚。完整规则见[权限与错误](./permissions-and-errors.md)。

普通调用默认 30 秒，Agent 永久删除及对应 Job 重试最多 15 分钟，watch 直到终态、取消或订阅结束。调用者可以通过 signal 缩短等待，不能扩展宿主上限。

API 仅返回命名的完整对象或摘要。历史/大结果通过分页读取，超限明确失败；公开接口不暴露 select 树，不将裁剪对象断言为完整类型。

## 公共类型维护

JSON 类型、运行状态、审批、问题、工具结果和模型用量继续使用共享领域契约。模型用量不可获得时为 null。所有公开方法文档必须含：目的、签名、字段、返回语义、权限、副作用、取消与错误、首次支持 API 版本。

完整字段以 [Protocol 公开声明](../../../packages/protocol/src/extension/index.ts) 及其引用的领域类型为准；人工文档补充业务约束。字段参考通过 `pnpm --filter @keiko/protocol docs:extension` 更新。内部 Schema 源码由 `packages/protocol/scripts/extension-schemas.mjs` 从相同类型生成，构建时同步更新。
