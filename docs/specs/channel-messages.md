# 渠道收发消息单表规格

状态：收发共表已实施，后续结构变更遵循保留用户数据的版本化迁移要求；已接入 Kit 基线及版本迁移，首次启用按全新安装处理，不转换旧入站表。本规格保留运行语义；完整结构以[数据库 DDL 维护](../database-schema.md#channel_messages)、[渠道 API](../reference/http/channels.md)及[架构规格](../architecture/agent-service.md)为准。源码静态核对不代表构建或运行验证通过。

## 1. 目标与决策

将 `channel_inbound_messages` 替换为 `channel_messages`，在每个 Agent SQLite 内用同一张表保存入站消息和出站消息。一行表示一条逻辑消息；一条输入和它的回复分别占行，流式增量更新同一条主回复，不按 chunk 新增消息。

首版作以下取舍：

1. 单表收发，`direction` 使用 INTEGER：0 接收、1 发送；使用 `kind` 区分文本、控制指令、状态提示和审批卡片。
2. 一条消息只保存一套 `status/result_code`；Run 的执行状态继续由 `runs/run_events` 表达。
3. 每条输入最多一条文本主回复，可有多条独立审批卡片或必要状态提示。输出通过 `reply_to_id` 关联原输入。
4. 流式更新采用最新内容覆盖；实际发送一旦失败即进入 failed，不自动重试。重启时出站仅恢复 pending/sending，不保存失败次数和退避时间。
5. 单实例锁、唯一投递 Worker、全局/账号有界并发池、同 Peer 串行和进程内占用共同保证本地发送顺序；慢 ACK 不阻塞其他可运行 Peer，不持久化发送认领者。
6. 保留消息 ID 排重、Run 原子绑定、当前账号认证、Session 删除保护和已有保留期；不保存历史机器人身份，同 ID 同账号、Peer、发送者的重复接收以首次记录为准。
7. 不增加独立投递表、队列服务、分布式租约或通用重试框架；不新增消息历史 HTTP API。
8. 清理复用现有 jobs/JobRunner，消息表不保存清理期限；Session 删除清理与无 Run 终态清理分别调度，均保留 30 天。

公开实现支持收发共表：[Chatwoot 的 Message](https://github.com/chatwoot/chatwoot/blob/b08081b2311a7bbea20469931be9219c81c52726/app/models/message.rb#L88)同时区分 incoming/outgoing/activity/template；[TDLib 的消息库](https://github.com/tdlib/td/blob/4c6377aa7386c39217878a9a56d581922ad37ca4/td/telegram/MessageDb.cpp#L117)也使用统一 messages 表。这些是设计参考，不据此推断微信的内部物理结构。

## 2. 消息模型

### 2.1 一次交互的行关系

| id | direction | kind | reply_to_id | event_id | status | 含义 |
| --- | --- | --- | --- | --- | --- | --- |
| m1 | 0 | text | NULL | 1201 | processed | 统一输入 1201 已送达，沿记录读取创建的 Run |
| m2 | 1 | text | m1 | 1229 | sending | 按公开事件 1229 水位重建流式回复，沿 m1 读取 Run |
| m3 | 1 | approval | m1 | 1228 | sent | 审批请求事件 1228 对应的卡片已提交给供应商 |
| m4 | 0 | command | NULL | 1230 | processed | 引用取消事件 1230，沿事件读取原目标，不创建 Run |
| m5 | 0 | text | NULL | 1231 | processed | 后续文本已引导同一 Run，不创建额外主回复 |

Run 完成后，若 m2 仍为 pending/sending，则固化最终内容，最终发送成功后进入 sent；若此前发送已失败，则保留 failed，不补发最终回复。m3 的 sent 不表示审批通过，审批决定仍只以 `run_approvals` 及原事件为准。Run 失败时也可以成功发送失败提示，因此 `Run.failed` 与消息 `sent` 可以同时成立。

`peer_id` 始终是对话目标：私聊为用户 ID，群聊为群 ID。`sender_id` 是入站消息发送者；用户 A 在群 G 发消息时，二者分别为 G 和 A。出站使用 account_id 对应的当前已认证机器人，不把原用户填为机器人发送者。

### 2.2 目标字段：17 列

所有时间采用现有 ISO 字符串约定。除了 `seq`，消息身份和关联都使用 TEXT；Session 与事件使用逻辑关联，删除后保留原 ID。event_id 是同库 run_events.id 的规范十进制字符串，禁止经 JavaScript Number 中转。

| 字段 | SQLite 类型 | 约束或默认值 | 用途 |
| --- | --- | --- | --- |
| `seq` | INTEGER | PRIMARY KEY，无 AUTOINCREMENT | 本库写入顺序，入站 FIFO 只比较 incoming 行 |
| `id` | TEXT | NOT NULL，UNIQUE | 稳定本地行身份，供父子消息关联 |
| `direction` | INTEGER | NOT NULL，存储层限制为 0 / 1 | 0 接收（incoming），1 发送（outgoing） |
| `kind` | TEXT | NOT NULL，text / command / status / approval | 当前已使用的消息形态 |
| `reply_to_id` | TEXT | incoming 为 NULL，outgoing 必填 | 同表外键到 id，ON DELETE CASCADE；输出只能指向输入 |
| `channel_type` | TEXT | NOT NULL | 原渠道类型 |
| `account_id` | TEXT | NOT NULL | 原渠道接入账号 |
| `message_id` | TEXT | NOT NULL，非空且不可变 | 接收时使用供应商消息 ID；发送时由宿主在落盘前生成，流式更新和中断恢复复用 |
| `peer_kind` | TEXT | NOT NULL，沿用 direct / group / channel | 对话目标类型 |
| `peer_id` | TEXT | NOT NULL | 原对话目标 ID |
| `sender_id` | TEXT | incoming 必填，outgoing 为 NULL | 原始发送者，供访问控制、stop 和审批核验 |
| `session_id` | TEXT | 仅 incoming 可非 NULL，无 Session 外键 | 接收时绑定的会话实体；输出从父输入读取，不重复保存 |
| `event_id` | TEXT | 可空，无事件外键 | 入站文本引用统一输入，stop 引用原取消事件；出站引用生成水位或审批/中断事件，固定回执为 NULL |
| `status` | TEXT | NOT NULL，按方向约束 | 本条消息的处理或发送状态 |
| `result_code` | TEXT | 可空 | 入站处理结果或出站最近发送原因码 |
| `created_at` | TEXT | NOT NULL | 本地接收或创建消息的时间 |
| `updated_at` | TEXT | NOT NULL | 最近事件水位或状态变化时间，不作为发送成功凭证 |

Agent 由所属库提供；一个 Agent 可以有多个 Session，同一 Session 可以先后创建多个 Run，不能仅由 Agent 推导具体执行对象。`session_routes` 是新接收消息的当前路由指针，`/new` 后会变化；消息一旦接收，继续使用其固定 session_id，不能按当前指针重新绑定。

session_key 不再单独保存，由原 session_id 对应的 Session 读取；baseSessionKey、dmScope 从该键派生，runtimeKey 从所属 Agent 与原渠道、账号、Peer 派生。原 Session 已删除时停止执行和发送，不再保证从消息行单独还原其路由键。保留期内只需保存消息身份、原逻辑 ID 和回复归属，不能回查当前路由替代旧 Session。

输出的 session_id 固定为 NULL，经 reply_to_id 读取父输入及所属 Run；event_id 保存该输出的生成水位或提示事件。当前版本只支持回复型出站消息，不为未来主动通知预留独立执行归属。输出的渠道、账号和 Peer 保留为直接寻址列，并与父输入校验一致。

message_id 表示本条渠道消息的稳定标识，不统一要求它是供应商分配的服务端 ID：入站使用供应商 msgid，出站在发送前就必须落盘，可直接使用本地 id 作为 message_id。SDK 的 replyStream 使用出站 message_id；主动发送接口不支持客户端消息 ID 时，该值只用于本地关联，不宣称供应商具有相同 ID。发送成功后不以 ACK/请求 ID 或后返回的服务端 ID 覆盖它；本版不另存这些回执 ID。

删除 source_identity，不再持久化 providerScope/providerAccountId，也不另建身份版本字段。发送仍须通过当前配置、凭据、连接认证和原 Peer/发送者的访问策略检查。

这是明确的行为取舍：在线更换 botId/endpoint 时仍可比较变更前后的内存配置，关闭旧账号的未终结消息；但停机期间修改同一 account_id 后，启动无法识别旧机器人，待恢复消息使用该账号的当前已认证配置。需要区分两个独立机器人时使用不同 account_id，不再承诺跨重启的历史机器人身份隔离。

### 2.3 正文与事件引用

输入遵循 Web 业务语义：`/compact`、`/plan` 与普通文本统一持久化、排队并交给 TaskRuntime 识别；`/new`、`/clear` 映射到会话切换，`/stop` 映射到取消，复用 Web 对应的存储操作和 Runtime 收口。渠道表不保存正文、控制指令 JSON 或推理摘要。

- 已受理文本在同库事务创建 `session.input.queued` 记录，入站 event_id 固定引用该记录；正文、附件和引用使用统一输入契约。
- 认领/释放与统一输入的 dispatching/queued 状态同步提交。创建 Run 时写正式用户正文及 message.committed，将统一输入更新为 delivered、清空载荷并记录 runId，完成渠道处理状态及主回复身份，全部同事务提交。
- 正式提交后通过统一输入的 commitEventRef 和 messageCommit.sourceRef 读取原文。永久失败/撤权关闭输入并清空未交付载荷，保留渠道来源和结果码；未准入消息不创建统一输入。
- new/clear/stop 不创建普通输入记录。new/clear 的入站 event_id 为 NULL；stop 成功时固定引用首次取消事件，目标从该事件的 run_id 解析，取消意图与接收事实同事务提交。
- 普通主回复的出站 event_id 指向本次生成的公开事件水位，初始为正式用户提交事件；流式投影只能推进仍为 pending/sending 的水位。Worker 按同一读事务捕获的 Run、正文、事件 ID 和 seq 重建临时文案，发送前核对行内 event_id 与本次投影一致。
- 审批和中断输出分别引用 approval.requested 或目标为 interrupted 的 run.status_changed，存储层核对事件与父输入属于同一 Session/Run、审批 ID 或状态 seq 与稳定输出身份一致。
- 没有创建 Run 的固定回执使用 NULL 出站 event_id，从父输入 result_code 及原 Session 生成当前版本的提示；不保留历史发送文案。正文及推理摘要只保存在 Worker 活动投影中，适配器继续执行字节限制、截断和展示设置。
- 发送及回执使用预期事件 ID 做条件更新，NULL 使用 IS 比较。水位不一致或已进入终态的行不能被旧结果覆盖；不另加发送版本字段。

### 2.4 稳定身份和约束

1. 本地 id 沿用当前分配方式；入站以渠道、账号、direction=0、message_id 排重，发送以 direction=1 的独立命名空间管理 message_id。重复入站回调命中原消息，不生成新行或重复执行控制指令。
2. 主回复在同一即时写事务内按父输入查找；不存在时按父输入和固定 reply 标记生成稳定 ID。存储入口保证每个输入最多一条 outgoing text，读取发现重复时报存储一致性错误，不设条件唯一索引。
3. 审批消息 ID 由父输入和 approvalId 稳定生成；状态提示 ID 由父输入和触发它的公开事件 seq 稳定生成。重复事件只命中原行，不能重新开启终态消息。
4. 相同生成身份却对应不同父输入、消息类型或审批对象时，以一致性错误拒绝，不能沿用冲突行。
5. 只有 incoming text 可以创建 Run，包含普通文本形式的 /compact；每个 Run 的创建输入由已送达、delivery=queue 的统一输入推导。文本 event_id 在接收即时事务内查重，保证只关联一条渠道输入；创建来源读取发现重复时报一致性错误。引导和 stop 不作为创建来源，多次 stop 可以引用同一取消事件。
6. 原始来源、message_id、direction/kind、父关系、入站 event_id 和创建时间不可修改。文本从入队到送达始终引用同一输入记录；stop 在接收事务中固定取消事件，重复回调不能改为后来的活动 Run。出站 event_id 只在 pending/sending 时推进同 Run 的公开事件水位，不允许回退或修改终态输出。
7. 输出的渠道、账号、Peer 必须等于父输入；Session/Run 从父输入及事件投影。父输入永远没有 reply_to_id，从结构上禁止回复链和环。
8. Session/Run 删除不级联清除此表；只有组级到期回收删除父输入并级联其输出。

Session 启动互斥由认领即时事务先检查已有 starting 再更新队首维护；文本输入事件关联、starting 和文本主回复均不设置条件唯一索引。消息身份索引继续保证供应商消息排重，Run 单活跃仍由 runs 的条件唯一索引保证。

方向与类型也须匹配：incoming 只允许 text/command，outgoing 只允许 text/status/approval。已受理文本保留 session_id 和 event_id；queued/starting 关联未送达输入，processed 文本必须关联已送达输入。成功 stop 的 event_id 必须指向同 Session 的取消事件，其余控制操作不创建输入记录。

创建来源只从 event_id 引用的 session.input.delivered 且 delivery=queue 的记录推导；data.runId 提供所属 Run。引导的 delivery=steer 和取消事件不能作为创建来源。活动 Run 数、主回复生成及恢复共用同一推导规则，不按当前 Session 活动任务猜测。

去掉 content_digest/source_identity 后，重复消息按渠道、账号及 message_id 定位，再核对 Peer 和发送者；不同则冲突。同 ID 同来源即返回首次记录，即使新正文不同也不覆盖、不重新执行。该方案取消当前“同键异文必报冲突”及“历史机器人身份必须一致”的保证。

方向、类型、Peer、非空 message_id、规范事件 ID、状态及关联空值由 `assertChannelMessageRow` 校验；`assertChannelEvent` 继续核对入站输入、取消目标、出站事件类型及同 Session/Run 归属。插入后和读取时核验完整行，所有条件更新经 `updateChannelMessages` 校验返回的完整行，校验失败在同一事务回滚；Session 清退和 Run 原子绑定也必须经过该入口。DDL 只保留主外键、NOT NULL 及唯一索引，不再声明 SQL CHECK。

来源不可变由更新白名单保证，终态由限定原状态的条件 UPDATE 保护。输出身份从父输入派生，校验与写入在同一事务内完成，不使用数据库触发器。JSON 内容形态使用 Protocol 契约，由存储层解析校验。

### 2.5 索引

| 用途 | 列 | 条件／唯一性 |
| --- | --- | --- |
| 消息身份与入站排重 | channel_type, account_id, direction, message_id | 唯一；收发命名空间分开 |
| 输入队列 | session_id, status, seq | incoming 且 status 为 queued/starting |
| 回复关联及自外键反查 | reply_to_id, seq | outgoing |
| 发送扫描 | status, seq | outgoing 且 status 为 pending/sending |
| 账号生命周期 | channel_type, account_id, direction, status, seq | 全表 |
| Session 消息清理 | session_id, seq | incoming 且 session_id 非 NULL |
| 无 Run 终态回收 | updated_at, seq | incoming、无创建 Run 关联，且 status 为 processed/ignored/rejected/failed；查询须先核对 Session/全部输出的回收资格，再取有界候选 |

跨库排重仍先于新选路；不新增跨库唯一表或全局接收水位。输出写入造成序号间隔，不改变同 Session 输入的相对 FIFO。

### 2.6 相对现有结构的变化

| 现有字段 | 目标处理 |
| --- | --- |
| ingest_status、delivery_status | 分别随输入/输出行保存到 status |
| outcome_code、last_error_code、delivery_stop_code | 分别随输入/输出行保存到 result_code |
| input / content | 正文交由 run_events 管理，渠道只保存输入引用及出站生成水位，文案在发送时重建 |
| external_message_id | 改为 message_id，收发都必填；入站沿用供应商 ID，出站发送前分配 |
| stream_id | 由输出 message_id 提供稳定流身份 |
| session_key | 从原 session_id 对应 Session 读取，删除 Session 后不再还原执行路由 |
| run_id / input_ref / control_run_id | 合并为 event_id，执行归属与停止目标从事件解析 |
| content_digest | 删除；同 ID 同来源的重试以首次记录为准，不再检查异文 |
| source_identity | 删除；按当前 account_id 配置认证，不再核对历史机器人身份 |
| delivery_claimed_by | 由唯一 Worker 的进程内占用代替 |
| last_event_seq | 不单独保存 seq 游标，以出站 event_id 记录生成水位，每轮按有限水位重建当前文案 |
| progress_delivery_failures、final_delivery_failures、next_delivery_at、terminal_only | 删除，不以 retry_count/next_retry_at 替代；实际发送失败即 failed |
| received_at | 改为 created_at，兼容收发两个方向 |
| session_deleted_at | 删除，补齐 Session ID 保留期准入与组级回收 |
| cleanup_after | 删除；Session 删除期限移入 Job，无 Run 终态期限按组内最后状态变化时间计算 |

当前为 17 列，以 event_id 统一引用输入、取消及输出生成事件，渠道表不再保存正文。实际磁盘占用还取决于消息数量和正文大小，不能仅按列数判断。

## 3. 状态语义

### 3.1 入站

| 状态 | 含义 | 可继续自动推进 |
| --- | --- | --- |
| queued | 已接受，等待本 Session 空闲 | 是 |
| starting | 已认领，正在创建 Run | 是；恢复时核对同事务绑定 |
| processed | 已创建 Run，或宿主控制指令已处理 | 否，执行进度读 Run |
| ignored | 无需执行，例如空输入或不支持的消息 | 否 |
| rejected | 未准入，例如内容超限或队列已满 | 否 |
| failed | 已受理但未能创建 Run | 否 |

空闲时普通输入为 queued → starting → processed，创建失败进入 failed；确认没有绑定 Run 的 starting 才可恢复为 queued。运行中的引导沿 queued → processed，实际认领由统一输入的 dispatching+steer 表达，正式送达后才完成渠道状态。宿主 new/clear/stop 在接收事务内直接 processed 或记录其真实拒绝/忽略结果。processed 的 result_code 可以保存控制处理结果，并非只用于错误。

processed 不跟随 Run 改为 completed/failed/cancelled，也不因回复失败改写。ignored/rejected/failed 必须有稳定原因码；排队正文、Session 绑定要求沿用现有准入约束。

### 3.2 出站

| 状态 | 含义 | 后续 |
| --- | --- | --- |
| pending | 尚未发起发送；主回复可仍在等待生成内容 | 发起网络操作前置 sending |
| sending | 已开始发送，含进行中的流式主回复 | 中间更新成功保持 sending；最终成功 sent；实际失败即 failed |
| sent | 供应商确认接收本次逻辑消息 | 终态；不代表已读或审批通过 |
| failed | 实际发送报错、拒绝、超时或无法恢复的发送错误 | 终态，不自动重试 |
| skipped | 仅被动提示已无可用回复上下文 | 终态，无主动补发 |
| cancelled | 账号停用、更换身份、撤权、会话删除或提示已失效 | 终态 |

不保存 streaming 状态；是否仍在生成由原 Run 判断。sending 是业务发送状态，不是跨进程租约，进程内仍需占用防重入。除审批卡片显示内容随原审批事实投影外，终态消息不得自动重开；不在本次增加人工重发 API。

最终主回复固化后内容保持不变；成功发送清空 result_code，失败时记录本条消息原因。Run 取消后成功发出的“任务已取消”仍是 sent，不是消息 cancelled。发送失败不改变 Run，也不因为 Run 完成而将 failed 改回 pending/sending。

## 4. 接收与 Run 创建

### 4.1 接收事务

1. 沿用账号门禁、认证、访问策略、跨库排重、容量和 Session ID 检查。新消息先选路；已存在的 message_id 只返回原输入，不再读当前路由重新选择。
2. 在目标 Agent 库同事务写入 incoming 行，保存渠道、账号、Peer、发送者、event_id、固定 session_id 和处理结果，正文在统一输入记录保存，不保存机器人身份快照。新接收时解析 SessionKey 以查 session_routes，之后不在消息表重复保存该键。
3. new/clear 切换路由；stop 登记取消意图并将其事件 ID 写入 event_id，与接收事实同事务提交；已经 cancelling 时复用原取消事件，重复回调只继续原目标。
4. 不创建 Run 且需要回复时，在同事务创建 outgoing text 主回复，pending 并保存固定提示；stop 通过 event_id 指向目标 Run 的取消事件，只回复本次控制结果，不跟随该目标生成第二份最终回答。空输入等无需提示时不创建输出，以“无输出行”表达原 not_required。
5. queued 消息提交后唤醒原 Session；发送者只能来自持久输入，不能从后续请求或卡片回调自报。

### 4.2 创建 Run 的同库事务

同一事务内核对 starting/FIFO/Session 单活跃约束，写 Run 和正式原始输入事实、消费统一输入并清空载荷，将 incoming 更新为 processed，Run 归属从原 event_id 的送达事实读取，再创建 pending 主回复草稿。任何一步失败整体回滚；执行器只能在事务提交后启动，空草稿不能发起网络发送。

创建失败后的收口事务将渠道输入置 failed，并关闭统一输入载荷；仍可向原账号/Peer 回复时同事务创建 pending 文本主回复，当前认证/访问策略不允许或现有 suppressDelivery 规则要求静默时不创建输出。不能先提交失败状态、再以独立无保护步骤补回复。

恢复时，已有 Run/输入绑定必须已有主回复；缺失是存储一致性错误，不能静默当成本地来源或创建第二个 Run。事务边界保证正常崩溃不会产生半组事实。

### 4.3 运行中的渠道引导

普通文本先按持久化 `receivedAt` 做纯时间防抖：静音 800ms，首条后最多 2500ms；容量等待、重启和轮询不重置窗口，控制指令不防抖。只有窗口内队首连续且同渠道账号、Peer、发送者的普通文本可合并，换行连接、总载荷上限 32 KiB UTF-8；超限时拆分组，不能绕过防抖提前执行。合并事务保留所有外部 ID 排重事实，前项标为 `ignored / CHANNEL_INPUT_MERGED`，最后一条承载最终正文及附件/引用。

同一 Session 已有 running 渠道 Run 时，仅允许相同渠道类型、账号、Peer 和发送者的队首普通文本自动引导；不能向 Web/扩展 Run 或其他发起人的 Run 注入。控制指令、等待审批、waiting_input、interrupted 及执行器尚未就绪时继续排队。认领在存储事务复核来源、当前执行段、revision、时间窗口和 FIFO，复用 Pi 的 steer 与正式提交屏障；同一来源的多条已接收引导按 `steeringMode='all'` 逐条正式提交，不改变 Web 的逐条手动引导语义。

Pi 受理后渠道行仍为 queued，统一输入为 dispatching+steer，后续待处理查询跳过已认领项。实际进入上下文后，用户原文、提交事件、delivered 和渠道 processed 同事务保存；event_id 保持不变。引导不创建 Run 和主回复，结果继续由最初创建输入的主回复发送。共享 Session 的 A 取消或失败只终结 A，不暂停 B 的独立 queued 输入；A 终态后还须等执行器、工具和事件投影物理退出，再由容量就绪通知幂等唤醒队首，不要求 B 重发、不等待 A 的出站 ACK。未送达的 steer 只收口原来源，不作为新任务重跑；本地 Web 输入队列继续沿用停止／失败后暂停、显式恢复的规则；独立渠道可使用 /new 开启新会话。

## 5. 生成与发送

### 5.1 主回复

Worker 按一致快照捕获 Run、正式正文与事件 ID/seq 水位；有新事件时分页重建当前回复，内存保存活动投影和节流状态，无变化时不重读正文。普通流式更新只推进 pending/sending 行的 event_id，临时文案仅保留在活动内存投影中，沿用现有 300 ms 最小更新间隔、300 ms 轮询间隔和有界事件分页；这些仍是内部常量，不增加配置。

第一次可发送时，先将 pending 持久化为 sending，再发起网络操作；中间流更新成功后保持 sending，后续新内容继续覆盖同一行。任一次实际发送失败均将该消息置 failed，停止其后续流式更新和最终发送，Run 继续执行。这也意味着一次中间更新失败可能使用户收不到该条消息的最终回复，是本版取消自动重试的取舍。

Run 终态及对应正文已提交后，Worker 仅为 pending/sending 主回复更新生成水位、临时重建最终内容，再以 finish=true 发送；成功进入 sent，失败进入 failed。重复处理终态只找到既有主回复，不能创建另一条回答或覆盖已终结的发送状态。

SDK 的 replyStream 使用输出 message_id 作为稳定流标识，保持 finish=false/true 的原含义。message_id 创建时即必填并在流式更新和中断恢复中保持；供应商未返回服务端消息 ID 不影响本地消息落盘或发送状态记账。

### 5.2 审批与状态提示

- 当前有效的审批创建一条 pending approval 消息，发送失败同样进入 failed，不自动重试。发送前重新读取审批、有效期、Run、原发起人和当前访问规则；已决定或过期的待发卡片转 cancelled，不补发可点击的旧按钮。
- 企业微信的入站被动流上下文只供该输入的 text 主回复使用。独立 approval/status 行走主动发送，不以另一输出 ID 接管原被动流；卡片回调仍更新原卡片，不能为此新开一条回复流。
- 卡片通过供应商回调更新显示时复用原审批事务。决定事实保存在原审批表，更新卡片失败不能回滚已经提交的审批，也不因此重开消息发送状态。
- 当前仍有效的中断提示可作为 status 消息。发送前核对其稳定 ID 对应的触发事件仍是当前适用事件，恢复或再次中断后不能迟到发送旧提示。
- 企业微信接收后可使用原入站上下文发送非持久化被动提示：排队提示“已收到，你的消息已排队。”按 Session + sender 3 秒冷却；活动工具期间进度提示“正在处理你的消息，请稍候。”按 Run 5 秒冷却。提示失败不改变业务状态，重复通知和队列已满不得误报。
- “压缩中”等短时提示合并到当前草稿，按进度尽力更新，不持久化无限状态消息，不在重启后补发过时提示。
- 审批与提示都是 Run 的渠道投影；不得推动工具执行、替代审批决定或重复请求模型。

### 5.3 发送策略与失败收口

| 场景 | 策略 |
| --- | --- |
| 生成中的主回复 | passive_only；无可用被动上下文时等待最终回复，实际发送失败即 failed |
| 不创建 Run 的固定主回复，含 stop 控制回执 | passive_only，上下文不可用则 skipped |
| Run 最终主回复 | active_allowed，优先可用被动回复，否则主动发送 |
| 有效审批卡片、必要中断提示 | active_allowed；企业微信使用独立主动发送，避免复用主回复的被动流 |

不设置消息级自动重试、失败次数或退避时间。网络调用已发起后返回的错误、拒绝、超时均进入 failed；同一条流成功后的后续增量更新是继续生成，不算失败重试。出站发送失败与入站处理结果分居两行，不互相覆盖。

发起网络操作前若仅因连接尚未就绪而暂时不可发送，保持 pending/sending，等待连接恢复；不会先改成 failed 再自动重开。账号停用、撤权、Session 删除等不可继续的情况直接 cancelled；仅被动固定提示失去上下文则 skipped。普通流式更新尚未尝试且上下文不可用时，仍可等待 Run 最终回复走主动发送。

网络请求与本地记账无法同事务提交。供应商已接受但本地 sent 未提交就崩溃时，sending 恢复可能重复发送；failed 已提交则不再恢复发送。稳定流 ID 仅在供应商提供对应语义时帮助去重，不承诺主动消息 exactly-once。工具与控制指令的未知副作用仍遵循原禁止盲目重放规则。

### 5.4 进程内占用和迟到回执

每个 Gateway 只装配一个扫描/协调 Worker，按有界池派发多个消息 ID；默认全局最多 8 个、每个 `(channelType, accountId)` 最多 4 个在途网络投递，同 Peer 仍串行、不同 Peer 可并行，并按账号轮转。`tick` 不等待 ACK，释放事件循环继续扫描其他 Peer；`stop`、账号更换与停机仍等待已派发任务退出。消息 ID 占用在网络尝试及回执事务全部退出后释放。输出事件水位推进、临时渲染和同一 Peer 发送仍按消息/Peer 顺序，不持久化租约。

进入账号门禁后、发起网络操作前重新读取消息和父输入，复核 Session 可用、当前账号认证及原 Peer/发送者权限。在线停用账号、替换机器人、删除或撤权必须关闭准入并等待在途发送退出；Session 物理删除沿用现有 activeSessions 保护。停机期间更换机器人按第 2.2 节的当前账号语义恢复。

回执提交使用本次 expectedEventId 与未终结状态做条件更新。期间事件水位或状态已改变则拒绝旧回执；不能把新内容误记为已发送，不能覆盖 failed/cancelled/sent 等终态。若未来允许多进程或多发送 Worker，本规格的内存占用前提不再成立，须重新设计而非直接扩容。

## 6. 重启恢复

| 持久事实 | 恢复动作 |
| --- | --- |
| incoming queued | 沿原 Session FIFO 继续准入 |
| incoming starting | 核对 Run 原子绑定；未绑定才重新排队，冲突拒绝猜测 |
| incoming processed 且属于 Run 创建来源 | 仅读既有执行与主回复，不重新创建 Run |
| incoming command 且 event_id 非 NULL | 从原取消事件读取目标并继续收口；不重新查当前活动 Run，固定回执按自身状态恢复 |
| outgoing pending/sending，Run 未终结 | 从正式正文及已提交事件重建当前草稿，按当前连接继续；普通进度不追补 |
| outgoing pending/sending，Run 已终结 | 固化最终内容后发送，不重置为未发送状态 |
| outgoing pending/sending，无创建 Run，或为审批/状态提示 | 按原内容继续发送；审批/状态提示先检查时效 |
| outgoing sent/failed/skipped/cancelled | 保持终态，不自动重发 |

启动时从同一一致读取视图捕获当前 Run、正文和事件水位，再从该水位消费后续已提交事件，避免初始化空隙遗漏新事件。有新事件时按一致快照的有限水位重建当前内容，后续事件留给下一轮；内存只保存当前活动投影、节流快照和发送占用，终结后释放；不建立全历史消息缓存。

恢复审批和中断提示时，按当前仍有效的对象及其稳定 ID 查找或创建；已经有 sent/failed 等终态行就保留，不回放启动前的全部过程通知。恢复不依赖 Trace，也不把渠道草稿当成 Pi 原生检查点。

## 7. 账号生命周期、容量与回收

### 7.1 账号、来源与 Session

沿用现有账号暂停、排队修复、在途退出、逐 Agent 库收口顺序。未创建 Run 的 queued/starting 输入记录真实失败；已 processed 的输入保留原执行事实。其未终结输出分别 cancelled，原因写在各自 result_code 中。恢复启用不自动重开已经关闭的消息。

Session 重置不搬迁旧输入或输出。Session 删除前先取消执行、关闭待处理输入与输出、等待发送退出；实体删除事务保留消息原 ID 和父输入 session_id，删除之前已持久化全局 session.delete 意图。之后登记删除时间加 30 天执行的消息清理 Job，不再更新每行清理期限。所有 Session 范围的输出查询、占用检查和收口都经父输入关联，不再查询输出行自身的 session_id。

删除 session_deleted_at 后，容量统计使用 `session_id IS NULL OR EXISTS(所属 Session)` 区分无会话输入与已经删除会话的保留凭据。缺失 Session 不能用于重新执行或发送。

为避免旧逻辑关联误指向新会话，统一 Session ID 创建准入须同时检查未完成删除任务、Session 消息清理 Job 和本表仍保留的 session_id；有未完成清理或保留关联时不能复用该 ID，清理完成后解除此限制。这比当前仅等待文件删除完成的规则更保守，但不新增永久墓碑、表或配置。不能只删除 session_deleted_at 而遗漏该准入调整。

### 7.2 数量口径

- maxQueuedGlobal/maxQueuedPerSession 只统计 incoming queued/starting。
- 无创建 Run 容量只统计仍参与业务的 incoming 终态根消息，包含已锁定目标 Run 的 stop，不因多条输出或保留历史翻倍。
- 对外 activeRunCount 等执行计数只从 incoming 的创建 Run 关联去重；stop 的取消事件仅表示控制目标，不参与创建来源计数。
- 原 pendingDeliveryCount/failedDeliveryCount/abandonedDeliveryCount 按 outgoing text 主回复统计，保持“一条输入最多一个投递计数单位”；cancelled 对应原 abandoned。独立审批/状态行不扩大原聚合口径。

### 7.3 组级回收

调整前源码不只在删除 Session 时安排清理：ChannelMaintenanceWorker 每小时还回收无 Run 的终态记录。本方案保留这两个入口对应的保留规则，但实际删除统一交给已注册的 `channel.messages_cleanup` Job 处理器，不再由普通维护定时器直接删除消息。

回收单位为一条 incoming 及其直接输出。创建过 Run 的组随该 Session 保留，由 Session 删除 Job 统一回收；无创建 Run 的组包含 stop 控制回执，stop 的 event_id 引用取消事件，控制目标不阻止到期回收。

| Job 范围 | 固定 args | 调度与到期判定 |
| --- | --- | --- |
| session | version、scope、agentId、sessionId、operationId、deletedAt | jobs.execute_at = deletedAt + 30 天；到期后核对 Session 已删除、执行器已退出及组内消息均终结，分批删除该 Session 的完整消息组 |
| terminal | version、scope、agentId | 每个 Agent 至多一个未解决的周期清理 Job；每小时登记，筛选无创建 Run、输入及全部输出终结，且组内 MAX(updated_at) 已超过 30 天的消息组 |

Session 范围按 operationId 幂等登记。由先持久化的全局 session.delete 意图补漏，主删除 Job 成功前必须确认消息清理 Job 已持久化；跨全局/Agent 库不宣称原子事务。若在本地实体删除后、消息 Job 登记前崩溃，原 session.delete 保持未解决，核验后重试补登记。文件清理无需等待 30 天。不在 Agent 库保存删除阶段表。

terminal 范围沿用每小时维护节奏，但维护入口只负责查漏和登记 Job，不直接执行删除，也不为每条消息创建 Job。已删除 Session 的组只由 session 范围处理；没有 Session 的 ignored/rejected 等消息也纳入 terminal 范围。没有创建 Run 的组一旦全部终结，不再改写内容/updated_at 或补建输出；读取和重复接收不延长保留期。

两个范围都在 Agent 本地事务内再次核对资格，删除父输入并级联输出。沿用每批至多 500 个根消息、每轮至多 10 批及批次间 50 ms 调度预算；session 范围尚未清完时由同一 Job 进入 retry_wait 继续，terminal 范围下一轮继续扫描，请求路径不扫描过期记录。清理 Job 的调度不属于消息发送重试。

处理器遵守现有 JobRunner 门禁和恢复约定：不打开已隔离或删除的 Agent 库，事实冲突或执行中崩溃进入 blocked，核验后显式重试；可恢复的暂时存储错误由处理器安排 retry_wait。Agent 完整删除覆盖其未完成的消息清理 Job，不能遗留 Job 再打开已删除的私有库。不新增通用周期 Job 框架或 Job 表字段。

## 8. 初始化边界

全局和 Agent 库的结构变更须提供版本化 SQL 迁移并保留既有消息、引用与清理状态；涉及旧入站表转换时，须明确支持的起始版本、引用转换和清理承接规则。新安装与已有库升级须收敛到同一目标结构。当前已接入 Kit 基线及版本化 SQL 迁移，本次不接管旧的无迁移记录数据库，详见[数据库 DDL 维护](../database-schema.md)。

## 9. 实施拆分

| 顺序 | 影响位置 | 工作内容 |
| --- | --- | --- |
| 1 | packages/protocol | 定义数字 direction、非空 message_id、ChannelMessage 判别联合与创建/控制来源投影；输出经父输入解析 Session/Run；发送端口改按输出本地 id 操作 |
| 2 | drizzle/agent/、database/sqlite-channel-messages.ts、storage-schema.ts | 完整建库 DDL、索引、存储层来源/绑定校验与 Drizzle 映射；结构变更配套版本化 SQL 迁移，保留已发布升级链 |
| 3 | AgentChannelStore、ChannelIngressCoordinator、SqliteAgentStore | 消息 ID 首次排重、固定 Session 队列与主回复原子提交；统一输入消费、Run 创建来源与停止目标分离，移除摘要和重复路由键 |
| 4 | ChannelDeliveryWorker、ChannelStorageFacade | pending/sending 扫描、内存占用、当前状态恢复和消息内容 CAS；发送失败即终态，去掉全部失败预算及退避 |
| 5 | ChannelManager、ChannelApprovalService、WecomChannelAdapter | 当前账号认证及原 Peer/发起人核验，移除历史身份比较，输出 message_id 作为流身份，卡片幂等与过期提示收口 |
| 6 | Session ID 准入、SessionCleanupWorker、Agent 删除、ChannelMaintenanceWorker、JobRunner 装配及账号统计 | 注册 channel.messages_cleanup，共享删除 Job 补漏、延迟清理及无 Run 周期清理；保留关联期间禁止复用 Session ID，维持执行占用与原容量/统计口径 |
| 7 | database-schema.md、configuration.md、architecture/agent-service.md、api/channels.md、api/schemas.md | 更新当前表结构、角色版本、保留期、生效边界与协议，注明本规格已实施的范围 |

先完成契约与事务，再替换发送链路，最后切换恢复/清理入口；不保留两套运行时持久化并行写入。客户端仍通过原 Run/Session 接口读取正式对话，不因本方案新增渠道消息列表功能。

## 10. 源码审阅与验收场景

按仓库当前快速开发约定，通过源码、类型契约、SQL 声明与资源生命周期核对下列场景；本规格不要求新增或运行自动化测试，不把静态审阅称为运行验证通过。构建、应用启动与实际迁移验证需另有对应授权。

| 场景 | 必须满足的结果 |
| --- | --- |
| 同 ID 同来源重试，即使正文不同 | 复用首次输入和输出，不覆盖正文、不重复执行控制指令；不再保证异文冲突检测 |
| 同 ID 同账号但不同 Peer 或发送者 | 来源冲突，拒绝复用或重新绑定；不再比较历史机器人身份 |
| direction 与 message_id | 仅允许 0/1；收发 message_id 均非空不可变；输出在发送前已有 ID，ACK ID 不覆盖它 |
| 固定 Session 与当前路由切换 | 先入队消息固定 S1，随后 /new 切换 S2，旧消息仍在 S1，不能按当前 session_routes 改绑 |
| stop 控制目标与创建来源分列 | 创建输入与多个 stop 可共存；重复 stop 继续原目标，Run 来源、容量和回复生成不误认 stop 创建了 Run |
| 私聊归并及群聊 | history 仍按原 SessionKey，回复始终回原账号/Peer，群发送者不被群 ID 替代 |
| Run 创建中断 | 输入绑定、Run 与主回复整体提交或整体回滚，无孤立执行 |
| 多条入站和插入输出 | 输入按原相对 seq FIFO，输出不占输入容量 |
| 流式更新或最终发送失败 | 本条输出进入 failed，不新增补发消息、不再发最终回复；Run 继续按自身状态执行 |
| 发送前连接未就绪 | 保持 pending/sending，等待认证连接；不伪造失败再重开 |
| Run 失败或取消 | 输入保持 processed，最终失败/取消说明可以成功发送为 sent |
| 审批与控制台竞争 | 原审批决定幂等，过期或已决定卡片不迟到发送；卡片更新失败不撤销决定 |
| 发送成功后记账前崩溃 | 遵循已声明的可能重复边界，不伪称 exactly-once |
| 重启与初始化期间新事件 | 出站仅恢复 pending/sending；从一致快照水位继续，无事件空隙，只恢复当前仍有效提示 |
| 在线更换机器人、停用或撤权 | 等待旧发送退出后收口，迟到回执不能改终态 |
| 停机期间更换同一账号的机器人 | 使用该 account_id 的当前已认证配置恢复，不承诺检测历史身份差异 |
| Session 重置与删除 | 重置保留旧归属；删除等待发送退出，消息组保留期限内排重、到期整组清理 |
| 删除后的 Session ID 分配 | 旧消息保留期间不得复用其会话 ID，回收后解除临时限制；旧记录不重新计入新会话容量 |
| Session 删除后、消息 Job 登记前崩溃 | 原 session.delete Job 可补登记；消息清理 Job 持久化前主删除 Job 不得成功 |
| 无 Session 或无创建 Run 的终态组 | 周期 Job 到期整组回收，stop 不因取消事件引用而永久保留，不按消息数量登记 Job |
| Job 中断与 Agent 删除 | 中断遵守 blocked/显式重试；Agent 删除覆盖待清理 Job，不重新打开已删除库 |

## 11. 生效边界

本方案不新增 keiko.json 配置，仍使用原渠道账号、访问策略、私信归并和历史保留设置。代码生效需更新相关产物并重启 Gateway；涉及数据库结构的升级须具备保留数据的迁移路径，当前接入状态见[数据库 DDL 维护](../database-schema.md)。

源码改动不授予构建、启动、数据库操作或发布权限。
