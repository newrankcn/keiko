# 消息渠道配置与状态接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

消息渠道沿用 Gateway Bearer Token、Origin 和 ready 门禁。账号状态接口只暴露脱敏状态，不返回 Secret、Bot ID、Peer、发送者、消息正文或 SDK 原始错误。受认证的企业微信配置接口返回 Bot ID、访问名单和路由等编辑所需的非敏感设置，Secret 始终只写不读。

所有渠道通过共享投递 Worker 接收 Run 状态。自动或手动上下文压缩进行期间，Worker 将“上下文压缩中”合并到当前主回复草稿；渠道适配器不单独解析 Run 事件，因此后续新增渠道沿用相同行为。

Run 以 `MAX_TURNS_EXCEEDED` 失败时，共享 Worker 向原来源投递“本次任务已达到模型调用轮数上限。可在当前聊天发送消息继续任务。”。后续消息沿用既有路由创建新 Run，不恢复已失败的 Run。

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

保存复用文件配置的严格校验，拒绝未知字段、同一份当前配置中的重复机器人身份、重复路由及无效访问名单；Agent ID 规范化为小写。其他应用设置保持原值。账号 ID 通过字典键表示，允许原地修改 Bot ID 和 endpoint，也允许移除旧账号后用另一个账号 ID 接入同一机器人。账号配置只读 JSON，认证状态仅在内存中保存，不维护独立账号登记表。移除账号不删除其独立 Secret 或已有任务，保存后立即按既有生命周期规则收口未开始消息与待投递回复。

更换 Bot ID 或规范化后的 endpoint 时，先暂停该账号的入站、队列认领与投递并等待在途操作及旧连接退出，再逐个 Agent 库按账号和待处理状态结束未开始消息并放弃未完成投递，不使用接收水位；原因记为 `CHANNEL_ACCOUNT_RECONFIGURED`，收口后启动新连接；在线比较变更前后的配置识别身份更换，当前连接认证结果只保留在内存中。已有 Run 和历史记录保留。只修改 Secret 沿用普通重连，不触发上述机器人更换收口；停机期间修改同一 account_id 的机器人后，待恢复消息使用当前已认证配置，不再核对历史机器人身份。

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

稳定错误包括 `51201 CHANNEL_ACCOUNT_NOT_FOUND`（404）、`51203 CHANNEL_CONFIG_INVALID`（400）、`51212 CHANNEL_CREDENTIALS_UNAVAILABLE`（503）及 `51003 CONFIG_REVISION_CONFLICT`（409）。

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

列表同时包含当前配置账号和现存接收凭据中的账号；账号配置移除且凭据全部回收后不再展示，只认证过但从未接收消息的账号移除后也不再展示。核心字段包括：

- `channelType`、`accountId`、`configured`、`enabled`
- `defaultAgentId`、`agentIds`、`peerBindingCount`
- `status`、`identityStatus`、`hasCredentials`
- `ingressBlockedCode`、`queueBlockedCode`、`deliveryBlockedCode`
- 队列、活动 Run、投递、审批、中断和无 Run 终态记录计数
- `lastConnectedAt`、`lastErrorCode`、`lastErrorMessage`、`lastErrorAt`

`identityStatus` 为 `unbound` 或 `verified`，表示当前进程是否已完成当前配置身份的认证。重启或更换机器人后进入 `unbound` 并重新认证，不从历史消息恢复认证状态；本次连接与当前配置的身份一致性仍须校验。来源快照与当前配置一致的已接收消息仍可恢复排队执行。

接收序号由各 Agent 库的入站表在本地事务自动生成，仅用于同库消息排序；不保证跨 Agent 递增，也不作为外部游标。账号状态不再返回 `lastInboundSeq`。同一 Session 按本地序号 FIFO 排队；发送按所属 Agent 的待处理来源轮询，不比较各库序号。

账号停用、移除、更换机器人或撤权时，系统先暂停该账号的新入站、队列认领与投递并等待在途操作退出，再直接按账号及待处理状态更新各 Agent 库；不依赖序号水位，已有 Run 保留。处理进度不单独持久化；中断后按启动时的当前配置重新筛选剩余待处理消息。配置已恢复启用或授权时，尚未关闭且仍符合当前来源与访问规则的消息可以继续处理。

这里的 `accountId` 指一份稳定的渠道接入实例。Peer 表示对话对象，私聊为用户 ID、群聊为群 ID；`senderId` 表示本条消息的发送者，群聊中与群 ID 不同。当前不支持渠道线程或话题。

## 企业微信配置边界

非敏感账号、访问策略和 Agent 绑定保存在 `keiko.json` 的 `channels.wecom.accounts` 与 `bindings`。绑定中的 Agent ID 大小写不敏感，并在路由和新 Session 中固化为规范小写值；账号、用户和群标识仍精确区分大小写。私聊使用 `dmPolicy/allowFrom`，群聊使用 `groupPolicy/groupAllowFrom/groups`；两类策略缺省均为 `disabled`。精确 Agent 路由使用 `bindings[].match.userIds/groupIds`，配置层不暴露内部 Peer 结构。群聊按 `chatid` 在企业间全局唯一的产品假设，使用原始 `chatid` 跨账号归并历史；原账号与 `chatid` 仍用于回复定向。SDK 未证实此唯一性，若假设不成立，需先取得可信租户命名空间再调整归并规则。Secret 独立保存在 `<dataRoot>/config/channel-credentials.json`，文件和父目录在 POSIX 平台必须分别为 `0600` 和 `0700`。新入站要求账号启用、当前路由有效且连接已认证；历史队列沿用固化路由，投递则不依赖当前默认路由，但仍复核账号身份、访问策略、凭据与连接。企业微信 `reasoningDisplay` 缺省为 `summary`，群配置可覆盖；关闭后仍发送正文。

详细配置结构见 [Gateway 配置参考](../../configuration.md)。

收发消息统一保存于 Agent 库的 17 列 `channel_messages`，direction 为 0 接收/1 发送；入站 `event_id` 对文本引用与 Web 共用的 `run_events` 输入记录，对停止指令引用首次取消事件；所属 Run、正式正文及停止目标均沿事件解析，渠道表不保存 Run 副本。普通文本统一按入站 `createdAt` 防抖：静音 800ms、首条后最多 2500ms；消息长度不影响窗口，轮询、重启和容量等待不重置时间。空闲队列中同一窗口、队首连续、同账号/Peer/发送者的普通文本按原顺序换行合并，最多 32 KiB UTF-8；附件和引用参与防抖但不拼接，独立控制指令不合并。执行中的同账号、Peer 和发送者后续普通文本仅在窗口到期后按队首自动引导当前渠道 Run，在安全边界逐条正式提交并复用原主回复；等待审批、控制指令及其他来源继续排队，不引导 Web/扩展来源 Run。出站 `event_id` 保存普通回复的公开事件水位或审批/中断事件，固定控制回执为 NULL；正文从事件或父输入结果码临时重建，不保存历史发送文案，发送及回执按事件 ID 条件更新；每个输入最多一条文本主回复，审批与必要中断提示单独存行。实际发送报错、拒绝、超时立即将该输出置 failed，不自动重试；流式中途失败后不补发最终回复，Run 继续执行。重启仅恢复出站 pending/sending，发送前连接未就绪则等待连接。共享 Session 中 A 取消或失败不会暂停 B 的独立排队输入；A 的 Run 终态、执行器、工具和事件投影均收口后，B 自动按原 FIFO 接续，不等待 A 的出站 ACK。未送达引导只收口其原消息来源，不转化为新的 Run。出站 Worker 默认全局最多 8、单账号最多 4 个在途发送，同 Peer 串行，慢 ACK 不阻止其他 Peer；排队被动提示按 Session+发送者 3 秒冷却，工具进度提示按 Run 5 秒冷却。均为内部默认值，不新增用户配置项或数据库字段。

`channel.messages_cleanup` Job 负责整组回收：无创建 Run、输入和全部输出均终结的组从最后变化起保留 30 天，包含 stop 与无 Session 的拒绝消息；Session 删除后按删除时间保留 30 天。周期定时器只登记 Job，按每批 500 个根消息、每轮至多 10 批及批次间 50 ms 预算执行。保留关联或未解决清理 Job 期间不复用 Session ID，过期整组删除后允许重新接收同一外部消息键。当前账号认证及访问策略继续校验；同 ID 同账号、Peer、发送者以首次接收为准，不再比较正文摘要或历史机器人身份。

Web 专用 question 工具不装配到企微来源 Run，渠道继续文字追问；企微回复创建后续任务，不作为 Web 提问的答案。如果 Web 与企微共用同一实体 Session，Web 在 waiting_input 等待时，企微新消息按原单活动 Run/FIFO 规则排队；独立 Session 可并行。

普通工具需要审批时，企业微信会发送带执行摘要的“允许本次／拒绝”卡片。仅该任务的原始消息发送者可以在原会话中审批，群内其他成员不能代批；但群聊中的执行摘要会对群成员可见。选择后原卡片替换为无按钮的审批结果，并保留工具、执行摘要、审批人和处理时间，便于从消息历史回溯。回调仍复核当前访问权限。涉及保险库秘密的调用只展示控制台引导和拒绝按钮，须在 Keiko Web 控制台查看完整参数后批准；旧卡片的批准回调同样被拦截，审批保持 pending，不恢复 Run。启用账号并授权发送者允许其审批自身任务中的普通工具调用，不会改变工具的 allow/ask/deny 策略。控制台审批保留可用，过期、取消和已决审批不能通过旧卡片重新执行。

所有渠道会话（包括 `main` 不隔离共享私聊会话）中，已通过渠道访问策略授权的用户发送独立文本 `/new` 或 `/clear` 时，Gateway 直接保留旧历史并为同一逻辑路由开启新一代 Session，无需额外开关或二次确认。共享私聊会话重置后，所有共享入口的后续新消息进入新的会话；旧 Run 和已接收的队列在历史保留期内继续绑定旧 Session，重置本身不取消或搬迁；历史默认在重置后 30 天过期，届时统一取消未结束任务、关闭旧队列并放弃未完成投递。共享私聊会话重置回复“已重置共享私聊会话。所有共享入口的后续新消息将使用新上下文，旧历史仍保留。”；其他会话仍回复“已开启新会话。”。

独立 `/compact` 在所有私聊归并模式下均作为当前 Session 的 Run 排队交给共享 TaskRuntime，遵守队列容量与单 Session 单活跃 Run 约束。独立 `/stop` 只取消与该指令同渠道账号、Peer 和发送者的活动 Run；不能取消共享私聊会话内其他来源的任务。上述指令带附加内容或引用时仍作为普通输入。

独立 `/plan` 或以 `/plan <需求>` 开头的普通文本通过相同队列进入 TaskRuntime，进入持久的计划模式；独立形式不请求模型，带需求时先调查、讨论并保存会话专属计划文档，聊天返回摘要和链接。后续消息继承模式，退出在控制台输入区操作，或通过 Session POST 保存 `mode: "normal"`；共享私聊会话的模式会影响其所有私聊入口，切换须等待任务和已接收队列清空。权限与审批不变，计划模式为模型流程约束。详见[计划指令](./runs.md#计划指令)。

重复回调先跨已发现的 Agent 库查找原入站记录，沿用原目标，不重复重置、压缩或重新选路；同键不同来源或内容返回冲突。新接收的来源、摘要、指令目标、会话路由及队列在同一个 Agent 事务中提交，不再维护跨库 reserved / confirmed 状态。

## 智能体永久删除对渠道的影响

删除智能体前，从保存与活动绑定的并集确定受影响账号，包含精确用户/群绑定所在账号。共享账号中其他智能体有未完成 Run、排队消息、投递或执行器时阻止删除。通过后，在账号暂停及在途操作退出的边界内一次保存名单移除、所有目标绑定清除和账号 disabled，再停止旧连接和发布新路由；Secret 和账号资料保留。未完成清理期间不能重新启用相关账号。停用账号可缺默认路由，补齐/确认现存智能体路由后须显式启用；重新创建同 ID 不恢复任何绑定。完整行为见 [Agent 删除接口](./agents.md#9-预览并永久删除智能体)。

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
