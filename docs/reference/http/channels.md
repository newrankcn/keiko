# 消息渠道配置与状态接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

消息渠道沿用 Gateway Bearer Token、Origin 和 ready 门禁。账号状态接口只暴露脱敏状态，不返回 Secret、Bot ID、Peer、发送者、消息正文或 SDK 原始错误。受认证的企业微信配置接口返回 Bot ID、访问名单和路由等编辑所需的非敏感设置，Secret 始终只写不读。

`ChannelMessageDelivery` 统一派发正式发件。上下文压缩状态和流式增量合并到内存预览，不更新正式发件表；驱动只处理平台显示和回执。

Run 以 `MAX_TURNS_EXCEEDED` 失败时，投递侧向原来源发送“本次任务已达到模型调用轮数上限。可在当前聊天发送消息继续任务。”。后续消息沿用既有路由创建新 Run，不恢复已失败的 Run。

Run 以 `TOOL_TIMEOUT` 失败时，回复提示工具执行超时、任务已停止，并建议缩小操作范围后重试；具体耗时见执行记录。`TOOL_OUTCOME_UNKNOWN` 表示工具执行超时或中断后结果无法确认，回复提示任务已停止，须先在控制台核对执行结果再决定是否重试。其他失败继续回复“任务执行失败，请在控制台查看详情。”。

## 扩展 IPC

Extension 通过 [类型化 API](../../extensions/api/management.md) 访问相应业务；权限由 package.json.keiko.permissions 声明并逐次核验，沿用本页的业务修订、生命周期及脱敏规则。

## 读取企业微信配置

| 项目 | 内容 |
| --- | --- |
| path | `/v1/channels/wecom/config` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 无 |
| response body | `{ code: 0, data: WecomChannelConfiguration, msg: "success" }` |

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功为 0 |
| `msg` | string | 是 | 成功为 success |
| `data.settingsRevision` | string | 是 | 整份 `keiko.json` 的规范内容修订，用于后续保存 |
| `data.configuration` | WecomChannelSetting | 是 | 企业微信根开关与账号字典；未配置时返回 `{ enabled: false, accounts: {} }` |
| `data.bindings` | ChannelBindingSetting[] | 是 | 企业微信账号默认及精确用户／群路由 |
| `data.credentials` | Record<string, string> | 是 | 每个账号的 `configured`、`missing` 或 `unavailable`；不含 Secret |
| `data.editable` | boolean | 是 | 宿主显式注入 channels、bindings 或 channelAdapters 时为 false，只允许查看 |
| `data.applyErrorCode` | string | 否 | 仅保存响应可能返回 `CHANNEL_CONFIG_APPLY_FAILED`：内容已保存，但当前实例在线应用失败，可再次保存配置重试 |

```json
{
  "code": 0,
  "data": {
    "settingsRevision": "sha256:...",
    "configuration": { "enabled": false, "accounts": {} },
    "bindings": [],
    "credentials": {},
    "editable": true
  },
  "msg": "success"
}
```

该接口设置 `Cache-Control: no-store`。非敏感字段完整类型见 [Protocol 契约](../../../packages/protocol/src/gateway/channels.ts)，字段约束见[配置参考](../../configuration.md#企业微信渠道)。该结果表示已保存配置；当前连接及认证结果须另读 `/v1/channels`。

## 保存企业微信配置

| 项目 | 内容 |
| --- | --- |
| path | `/v1/channels/wecom/config` |
| method | `PUT` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | JSON，见下表 |
| response body | 与读取配置相同的成功包络，包含保存后的配置与修订 |

| 位置 | 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | string | 是 | application/json |
| header | `If-Match` | string | 是 | 强 ETag 格式，值为读取配置时取得的 `settingsRevision`；缺失返回 `428 PRECONDITION_REQUIRED` |
| body | `configuration` | WecomChannelSetting | 是 | 完整替换企业微信根设置与账号；不得包含 Secret |
| body | `bindings` | ChannelBindingSetting[] | 是 | 完整替换企业微信路由；每个已启用账号必须有有效默认路由，目标 Agent 必须已装配；停用账号可暂缺默认路由 |
| body | `replacement` | `{ accountId: string; secret: string }` | 否 | 仅换 Bot 时提供；`accountId` 为原账号 ID，`secret` 为候选 Secret。一次只能更换一个 Bot。 |

```json
{
  "configuration": {
    "enabled": true,
    "accounts": {
      "corp-bot-1": { "enabled": true, "botId": "bot_xxx", "dmPolicy": "allowlist", "allowFrom": ["zhangsan"] }
    }
  },
  "bindings": [{ "agentId": "main", "match": { "channel": "wecom", "accountId": "corp-bot-1" } }]
}
```

保存复用文件配置的严格校验，拒绝未知字段、重复 Bot ID、重复路由和无效访问名单。可编辑路由的 Agent ID 规范化为小写。`endpoint` 只影响连接。移除账号后其本地 ID 永久退役，复用返回 `51207 CHANNEL_ACCOUNT_ID_RETIRED`（409）。历史 Run 与凭据按原账号保留。

保存其他账号时，须原样提交 Agent 删除任务占用的停用账号及其绑定，保留这些绑定的相对顺序。省略该账号或修改其配置、绑定、Secret 返回 `51202 CHANNEL_ACCOUNT_BUSY`（409）。

换 Bot 时，在 `configuration.accounts[旧账号 ID]` 填写新 `botId` 并启用账号，`bindings` 仍引用旧账号 ID。服务端在候选认证前和配置提交前复核新旧账号准入，原账号被 Agent 删除任务占用时返回 `51202 CHANNEL_ACCOUNT_BUSY`（409）。候选连接认证通过前不接收业务，旧账号照常工作。服务端在配置保存时分配新 ID 并重写对应绑定，成功响应返回新账号键和修订。候选认证失败返回 `51213 CHANNEL_AUTH_FAILED`，不切换旧账号。已提交但旧连接未退出时返回 `applyErrorCode`，两侧门禁持续关闭，可重新提交已保存的配置续做。候选提交后掉线则按新配置重连。只换 Secret 时调用下方凭据接口。

修订冲突返回 `51003 CONFIG_REVISION_CONFLICT`（409），`data.settingsRevision` 为最新值；调用方应保留草稿，显式重读合并，不能自动覆盖。配置非法或由宿主管理时返回 `51203 CHANNEL_CONFIG_INVALID`（400）。保存后在线替换连接、访问策略与路由，无需重启 Gateway。只重建配置或路由发生变化的账号连接，已有任务和已接收消息保留原路由；停用、移除和撤权继续遵守既有队列与投递收口规则。根 `session`、时区等启动配置不会因保存渠道设置而一并热更新。

配置和 Secret 的保存共用服务端串行队列，轮到写入时重新核对修订。应用时暂停受影响账号的新入站、队列认领和投递，等待在途操作及旧连接退出后替换装配；关闭 Gateway 会等待当前应用操作退出，并阻止再次建立连接。应用成功表示新配置已装配并按门禁尝试连接，不保证认证成功，实际结果以账号状态为准。

内容已写入但在线应用失败时，HTTP 仍返回 200 和保存后的配置、修订，另带 `data.applyErrorCode: "CHANNEL_CONFIG_APPLY_FAILED"`。调用方必须提示“已保存，但在线应用失败”，可使用返回的修订再次保存配置，重试应用已保存的配置与 Secret；服务端不自动回滚或覆盖。旧连接释放未成功时不会创建同账号的新连接。

## 保存或移除企业微信 Secret

| 项目 | 内容 |
| --- | --- |
| path | `/v1/channels/wecom/accounts/:accountId/credentials` |
| method | `PUT` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | JSON，见下表 |
| response body | `{ code: 0, data: { hasCredentials: boolean }, msg: "success" }` |

| 位置 | 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | string | 是 | application/json |
| header | `If-Match` | string | 是 | 强 ETag 格式，值为当前配置修订；账号配置须先保存，缺失返回 `428 PRECONDITION_REQUIRED` |
| path | `accountId` | string | 是 | 已保存的企业微信账号 ID |
| body | `secret` | string / null | 是 | 非空、无首尾空白的 Secret；null 显式删除 |

```json
{ "secret": "替换为真实 Secret" }
```

```json
{ "code": 0, "data": { "hasCredentials": true }, "msg": "success" }
```

Secret 独立写入 `config/channel-credentials.json`，POSIX 文件／目录分别限制为 `0600`／`0700`，响应不回显正文。配置和凭据使用两个独立请求；凭据失败不会回滚已保存配置，调用方明确提示失败并允许重试。凭据不参与 `keiko.json` 的修订，多个凭据写请求按服务端接收顺序生效。保存后在线重建对应账号的连接，以新 Secret 重新认证；移除后关闭该账号连接，并立即阻止后续凭据检查。其他账号的连接保持原装配。

凭据已写入但在线应用失败时，HTTP 仍返回 200、当前 `hasCredentials` 及可选的 `applyErrorCode: "CHANNEL_CONFIG_APPLY_FAILED"`。可再次保存渠道配置重试应用，无需重新提交 Secret；实际认证结果另读账号状态。

保存和移除 Secret 都会核对 Bot ID 绑定。绑定与配置冲突，或账号已有收件但缺少绑定时，返回 `51206 CHANNEL_ACCOUNT_IDENTITY_MISMATCH`（409）。恢复原绑定和匹配的配置后可重试，更换机器人须使用新账号 ID。

其他稳定错误包括 `51201 CHANNEL_ACCOUNT_NOT_FOUND`（404）、`51203 CHANNEL_CONFIG_INVALID`（400）、`51212 CHANNEL_CREDENTIALS_UNAVAILABLE`（503）及 `51003 CONFIG_REVISION_CONFLICT`（409）。

## 查询账号状态

| 项目 | 内容 |
| --- | --- |
| path | `/v1/channels` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.accounts` | `ChannelAccountSummary[]` | 是 | 当前配置及仍有接收凭据的账号摘要 [ChannelAccountSummary](./schemas.md#channelaccountsummary) |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "accounts": []
  },
  "msg": "success"
}
```

data / 行为说明：`200 OK`，返回 `{ accounts: ChannelAccountSummary[] }`。完整字段见 [Gateway 协议](../../../packages/protocol/src/gateway/index.ts)。

列表包含当前装配、等待在线应用及注册表中保留的账号。退役账号以停止状态保留摘要；账号切换未收口时准入状态为 `CHANNEL_ACCOUNT_BUSY`。核心字段包括：

- `channelType`、`accountId`、`configured`、`enabled`
- `defaultAgentId`、`agentIds`、`peerBindingCount`
- `status`、`identityStatus`、`hasCredentials`
- `ingressBlockedCode`、`queueBlockedCode`、`deliveryBlockedCode`
- 队列、活动 Run、投递、审批、中断和无 Run 终态记录计数
- `lastConnectedAt`、`lastErrorCode`、`lastErrorMessage`、`lastErrorAt`

`identityStatus` 为 `unbound` 或 `verified`，表示当前进程是否已完成当前配置身份的认证。重启或更换机器人后进入 `unbound` 并重新认证，不从历史消息恢复认证状态；本次连接与当前配置的身份一致性仍须校验。来源快照与当前配置一致的已接收消息仍可恢复排队执行。

账号状态不返回内部序号。Session 内按统一输入事件 FIFO；收件和发件各自的 `seq` 仅用于单库内排序和清理，各 Agent 之间不比较。

账号停用、移除、更换机器人或撤权时，系统先暂停该账号的新入站、队列认领与投递并等待在途操作退出，再直接按账号及待处理状态更新各 Agent 库；不依赖序号水位，已有 Run 保留。处理进度不单独持久化；中断后按启动时的当前配置重新筛选剩余待处理消息。配置已恢复启用或授权时，尚未关闭且仍符合当前来源与访问规则的消息可以继续处理。

这里的 `accountId` 指一份稳定的渠道接入实例。Peer 表示对话对象，私聊为用户 ID、群聊为群 ID；`senderId` 表示本条消息的发送者，群聊中与群 ID 不同。当前不支持渠道线程或话题。

## 企业微信配置边界

非敏感账号、访问策略和 Agent 绑定保存在 `keiko.json` 的 `channels.wecom.accounts` 与 `bindings`。绑定中的 Agent ID 大小写不敏感，并在路由和新 Session 中固化为规范小写值；账号、用户和群标识仍精确区分大小写。私聊使用 `dmPolicy/allowFrom`，群聊使用 `groupPolicy/groupAllowFrom/groups`；两类策略缺省均为 `disabled`。精确 Agent 路由使用 `bindings[].match.userIds/groupIds`，配置层不暴露内部 Peer 结构。群聊按 `chatid` 在企业间全局唯一的产品假设，使用原始 `chatid` 跨账号归并历史；原账号与 `chatid` 仍用于回复定向。SDK 未证实此唯一性，若假设不成立，需先取得可信租户命名空间再调整归并规则。Secret 独立保存在 `<dataRoot>/config/channel-credentials.json`，文件和父目录在 POSIX 平台必须分别为 `0600` 和 `0700`。新入站要求账号启用、当前路由有效且连接已认证；历史队列沿用固化路由，投递则不依赖当前默认路由，但仍复核账号身份、访问策略、凭据与连接。企业微信 `reasoningDisplay` 缺省为 `summary`，群配置可覆盖；关闭后仍发送正文。

详细配置结构见 [Gateway 配置参考](../../configuration.md)。

渠道输入和 Web 共用 `SessionInput` 调度，正式收发分别保存于 `channel_inbox_messages` 与 `channel_outbox_messages`。共享 Session 只允许一个活跃 Run，运行时仅同账号、Peer 和发送者的普通队首输入可引导；其他来源等执行器物理退出后接续，不等待出站 ACK。流式预览至少间隔 300ms，失败不影响最终回复。正式待办在网络调用前记录尝试 ID；明确失败记 `failed`，超时或重启发现遗留尝试记 `unknown`，仅未尝试的 `pending` 可以接续。并发和防抖详见[渠道消息规格](../../specs/channel-messages.md)。

`channel.messages_cleanup` 按保留期先清理已终结出站，再清理无引用的到期收件。创建 Run 的收件随原 Session 保留，Session 删除后保留排重记录 30 天；其他收件到期且无出站引用后可清理。清理未完成时不复用原 Session ID。

企微单聊、群聊和可在 Web 续聊的企微会话支持纯文字、纯图片和图文输入。此处的 `attachmentIds` 仅接受图片；[对话附件](./attachments.md)中的文本文件和仅 `/plan` 加附件的入口只向本地普通及项目会话开放。模型不支持图片时，企微无需等待在途任务即向原单聊或群聊提示，不下载或创建 Run。默认 `dmScope: main` 的共享私聊也共享图片上下文。Web 续聊统一排队，审批在控制台处理；勾选或指定目标时，只同步成功完成后的模型最终文字回答，不转发用户原文或图片。同步结果在 Web 独立展示。详见[输入队列与同步目标](./session-inputs.md)。

普通工具需要审批时，企业微信会发送带执行摘要的“允许本次／拒绝”卡片。仅该任务的原始消息发送者可以在原会话中审批，群内其他成员不能代批；但群聊中的执行摘要会对群成员可见。选择后原卡片替换为无按钮的审批结果，并保留工具、执行摘要、审批人和处理时间，便于从消息历史回溯。回调仍复核当前访问权限。涉及保险库秘密的调用只展示控制台引导和拒绝按钮，须在 Keiko Web 控制台查看完整参数后批准；旧卡片的批准回调同样被拦截，审批保持 pending，不恢复 Run。启用账号并授权发送者允许其审批自身任务中的普通工具调用，不会改变工具的 allow/ask/deny 策略。控制台审批保留可用，过期、取消和已决审批不能通过旧卡片重新执行。

所有渠道会话（包括 `main` 不隔离共享私聊会话）中，已通过渠道访问策略授权的用户发送独立文本 `/new` 或 `/clear` 时，Gateway 直接保留旧历史并为同一逻辑路由开启新一代 Session，无需额外开关或二次确认。共享私聊会话重置后，所有共享入口的后续新消息进入新的会话；旧 Run 和已接收的队列在历史保留期内继续绑定旧 Session，重置本身不取消或搬迁；历史默认在重置后 30 天过期，届时统一取消未结束任务、关闭旧队列并放弃未完成投递。共享私聊会话重置回复“已重置共享私聊会话。所有共享入口的后续新消息将使用新上下文，旧历史仍保留。”；其他会话仍回复“已开启新会话。”。

独立 `/compact` 在所有私聊归并模式下均作为当前 Session 的 Run 排队交给共享 TaskRuntime，遵守队列容量与单 Session 单活跃 Run 约束。独立 `/stop` 只取消与该指令同渠道账号、Peer 和发送者的活动 Run；不能取消共享私聊会话内其他来源的任务。上述指令带附加文字或引用时仍作为普通输入；纯指令附图时提示分开发送，不执行控制操作。

独立 `/plan` 或以 `/plan <需求>` 开头的普通文本通过相同队列进入 TaskRuntime，进入持久的计划模式；独立形式不请求模型，带需求时先调查、讨论并保存会话专属计划文档，聊天返回摘要和链接。后续消息继承模式，退出在控制台输入区操作，或通过 Session POST 保存 `mode: "normal"`；共享私聊会话的模式会影响其所有私聊入口，切换须等待任务和已接收队列清空。权限与审批不变，计划模式为模型流程约束。详见[计划指令](./runs.md#计划指令)。

重复回调先跨已发现的 Agent 库查找原入站记录，沿用原目标，不重复重置、压缩或重新选路；同键不同来源或内容返回冲突。新接收的来源、摘要、指令目标、会话路由及队列在同一个 Agent 事务中提交，不再维护跨库 reserved / confirmed 状态。

## 智能体永久删除对渠道的影响

删除智能体前，从保存与活动绑定和目标库保留的收件记录确定受影响账号。共享账号中其他智能体有未完成 Run、排队消息、投递或执行器时阻止删除。受理删除时关闭受影响账号的入站、队列认领和发送，排空在途操作后一次保存名单移除、目标绑定清除和账号停用，再停止旧连接并发布新路由。Secret 和账号资料保留。删除任务未完成时，这些账号继续关闭准入；补齐或确认路由后须显式启用。重新创建同 ID 不恢复任何绑定。完整行为见 [Agent 删除接口](./agents.md#9-预览并永久删除智能体)。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50617 | 504 | `TOOL_TIMEOUT` | 工具执行超时 |
| 50618 | 409 | `TOOL_OUTCOME_UNKNOWN` | 工具副作用结果无法确认 |
| 51201 | 404 | `CHANNEL_ACCOUNT_NOT_FOUND` | 渠道账号不存在 |
| 51202 | 409 | `CHANNEL_ACCOUNT_BUSY` | 渠道账号正忙 |
| 51207 | 409 | `CHANNEL_ACCOUNT_ID_RETIRED` | 已退役账号 ID 不能复用 |
