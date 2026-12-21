# 渠道架构重做方案

本方案以企业微信尚未投入使用和 Keiko `1531652` 为设计基线。实现后的运行规则见[渠道消息规格](channel-messages.md)与[渠道管理接口](../reference/http/channels.md)。

## 1. 设计决定

渠道驱动处理平台协议，Gateway 管理账号和来源，Session 调度器推进已接收的输入，`ChannelMessageDelivery` 负责渠道消息投递。企微作为首个内置驱动由 `KeikoApp` 显式装配。公共消息、来源和运行端口定义在 `packages/protocol`，具体实现位于 `apps/gateway`。`PiTaskRuntime` 及恢复服务通过校验 Run 来源、按 Run 读取来源的端口与渠道集成。

| 决定 | 具体含义 |
| --- | --- |
| 保留同账号按用户或群分流 | 一个企微账号可以路由到多个 Agent。跨库排重集中在入站，认领与投递沿所属 Agent 定位。 |
| 渠道账号是一个完整对象 | 一个 `ChannelAccount` 同时包含 `channelType` 和不可变的 `accountId`。企微的 Bot ID、Secret 和访问策略由现有渠道配置及凭据存储管理，更换 Bot ID 时创建新的账号对象；更换 Secret 时更新同一对象的连接。 |
| 会话只有一份待发送队列 | 本地与渠道复用 `SessionInput` 的队列状态和调度入口，按来源应用各自的准入和暂停策略。 |
| 共享 Session 内不并行执行多个 Run | 私信是否共享由 `dmScope` 决定，群组按渠道、Peer 和 Agent 共享。共享时严格按单 Session 顺序执行；只有完整来源相同且执行段可接收的队首输入才能 steer，其余排队。 |
| 预览与正式交付各有结果 | 预览尽力发送。正式回复先登记待办，再发送并记录明确回执或未知结果。 |

驱动的账号解析、连接和投递能力参考 [OpenClaw 的渠道契约](https://github.com/openclaw/openclaw/blob/012a4574c4f1eb233ebdcdf75fc0b4fcd9786c76/src/channels/plugins/types.plugin.ts#L65-L105)。会话队列和最终交付的分工参考 [Hermes 的 SessionAuthority](https://github.com/NousResearch/hermes-agent/blob/4ad4c3cc7ed920f45885fa26476041937b27cadd/gateway/session_authority.py#L1833-L1869)与[发件账本](https://github.com/NousResearch/hermes-agent/blob/4ad4c3cc7ed920f45885fa26476041937b27cadd/gateway/delivery_ledger.py#L1-L10)。忙时输入模式对照 [OpenClaw 队列策略](https://github.com/openclaw/openclaw/blob/main/docs/concepts/queue.md)和[协作引导规则](https://github.com/openclaw/openclaw/blob/main/docs/concepts/queue-steering.md)，以及 [Hermes 群聊按用户隔离配置](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/configuration.mdx)和[Gateway Session 生命周期](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/developer-guide/gateway-session-lifecycle.md)。

```mermaid
flowchart LR
    Peer["企业微信"] <-->|消息与回复| Driver["企微驱动"]
    Accounts["渠道账号管理"] -->|连接与认证| Driver
    Driver --> Router["ChannelRouter<br/>Binding + Peer + dmScope"]
    Router --> Ingress["ChannelOrchestrator / Ingress<br/>权限、排重、原子接收"]
    Ingress -->|收件与入队同事务| Queue["统一 Session 输入队列"]
    Web["Web 待发送输入"] --> Queue
    Queue -->|单 Session 单活跃 Run<br/>相同来源可 steer，否则 FIFO| Pi["PiTaskRuntime"]
    Pi -->|终态同事务登记| Outbox["正式发件箱"]
    Pi -. 已提交的事件增量 .-> Preview["流式预览"]
    Outbox --> Delivery["ChannelMessageDelivery · 渠道消息投递"]
    Preview -. 临时内容 .-> Delivery
    Delivery -->|经已认证连接发送| Driver
```

### 渠道抽象边界

`channel` 是“有外部协议、外部对端和独立收发结果”的接入面，不等同于所有产生输入的客户端。协议层定义 `ChannelAccount` 这个账号对象，它包含 `channelType`、不可变的 `accountId` 和生命周期状态；瞬时连接状态由驱动状态快照独立表示。协议不定义 Bot ID、workspace 或 device installation 等厂商身份字段，这些字段由现有渠道配置和具体驱动自行解释、校验。

企微用渠道类型和 Bot ID 识别平台机器人；本地账号对象以 `(channel_type, account_id)` 标识，绑定与历史记录引用这个不可变本地键。Bot ID 由企微配置和凭据索引管理，不在公共账号表保存 `provider_identity`。Secret 按本地账号键定位。默认连接地址固定，既有 `endpoint` 配置继续作为传输地址覆盖项，不参与身份比较，也不落渠道表。

当前 Web／Desktop 直接调用 Gateway 的输入接口，复用 `SessionInput`。在外部会话中追加的文本使用独立 `web` 来源，保存认证操作者和可选的目标收件引用。Web 始终展示回答。额外同步时，`web-final:<runId>` 对应 `web_final_text`，`inbox_id` 取指定的历史收件，`content_ref` 取 Web 任务的完成事件。发送层据此向一个账号和 Peer 主动发送最终回答。

## 2. 驱动与账号生命周期

- **驱动。** 解析厂商配置、规范化身份和 Peer、创建连接、转换入站事件、发送并返回回执。连接提供启动、认证状态和可重复调用的停止。停止成功表示旧连接和监听器已退出。卡片、被动回复和流式发送由驱动按平台能力提供。
- **账号管理。** 现有账号保留本地 ID；更换 Bot 时 Gateway 分配新 ID，用于绑定、凭据索引及历史消息归属。连接通过认证后，宿主核对来源账号和本次连接代际；断线时原回调失效。企微凭据持久绑定 Bot ID，移除 Secret 也保留已有身份绑定，以识别停机期间改写同一 ID 的配置。
- **配置应用。** HTTP 和扩展管理入口共用一个服务。目标配置按修订串行保存，Secret 独立保存，界面分别显示保存结果、在线应用结果和认证状态。绑定调整只影响新入站，访问规则在受理、认领与发送前复核。纯路由或权限变更可以只更新策略快照。
- **身份替换。** 先用候选 Bot ID 和 Secret 建立候选连接，等企微确认认证成功；期间候选连接不开业务准入，旧实例照常工作。探测失败或配置保存失败，关闭候选连接即可。通过后以当前配置修订为条件，一次提交新实例及绑定、退役旧实例；新凭据先存为候选引用，提交成功后才成为生效凭据。提交成功即关闭旧实例的新受理、认领和发送，排空在途操作并停止旧连接，关闭旧来源的未开始输入和未尝试发件，再开放已认证的新连接。已创建的 Run 保留历史及来源，后续输出按退役状态收口。旧连接未退出时新实例保持待生效；候选连接在提交后断开时按新配置重连。中断重启按已提交配置继续对账。手改配置导致实例 ID 与既有可信收件身份冲突时隔离该实例；重新添加已移除的账号时分配新实例 ID。
- **同身份换连接。** Secret 变化时沿用账号实例和队列。只有驱动能保证候选认证不会顶掉在线订阅时，才并行做认证预检。企微对同一 Bot ID 的并发认证行为需联调确认；未确认前走单连接切换：保存后排空并停止旧连接，再认证新连接。认证失败显示为在线应用失败并开放重试。

同一身份的已收件输入按当前授权继续执行，临时断线只影响新消息接入和网络发送。持久化实例 ID 是归属凭据，连接令牌只用于进程内隔离迟到回调。更换实例只改变来源身份，私聊历史是否共享继续由 `dmScope` 决定。

## 3. 入站、调度与会话控制

1. 验证连接和访问权限后，在 `StorageCoordinator` 的统一准入内，按外部消息键查询应参与排重的 Agent 库。命中同 Peer 和发送者时返回首次接收结果，沿用原 Session 和事件引用。身份冲突、重复来源记录或覆盖库不可读时，拒绝本次新受理。未命中才选路，并在目标 Agent 库同事务提交收件、Session 路由及统一输入或控制事实。提交后才确认受理并唤醒对应 Session。
2. 给调度器传入 `(agentId, sessionId)`。每个 Session 合并重复唤醒，按持久化顺序认领队首。入队提交、队首变化、防抖到期、Pi 开始接收引导、执行槽释放、物理退出和账号门禁恢复均可唤醒。独立补扫处理漏通知与重启，各 Agent 的扫描错误单独收口。
3. 渠道普通文本沿用 800 ms 静音和首条后 2500 ms 封顶，合并上限 32 KiB。仅连续队首、同账号身份、Peer 和发送者的可合并文本进入同一批。合并一旦提交，就在统一输入记录中保留批次、原队列位置与截止时间，各外部消息仍有收件凭据。容量不足或重启沿原批次和时间重新认领。Run 创建事务复核对应认领的版本，再提交 Run、正式输入和原收件绑定。已提交的输入沿绑定返回原 Run。
4. 空闲时由调度器调用现有 Run 创建入口。运行中只有同一渠道来源且 Pi 当前执行段可接收时才自动引导，事务复核 Run、执行段和认领版本。已认领却未正式送达的引导只关闭自己的输入。共享 Session 的下一条独立输入等旧执行器、工具及输入收口后接续，投递 ACK 由发件侧等待。Web 在外部会话逐条排队，和渠道来源共用 FIFO。本地及隔离私聊沿用各自的暂停及恢复规则。
5. `/new` 和 `/clear` 在接收事务切换路由指针，旧输入沿原 Session 继续。独立 `/stop` 在接收事务校验原发起来源，写入或复用目标 Run 的 `run.cancel_requested` 事件，并固定收件的事件引用。提交后按该事件的 `run_id` 通知执行器停止。控制指令不进入普通输入队列。审批来源按原入站校验账号、Peer、发送者、有效期和当前权限，决定由原审批事务提交。渠道 Run 的中断恢复沿用原 Run，显式编辑和重开继续走现行本地会话入口。

### 共享 Session 的并发、排队与隔离

Session 路由键同时包含目标 Agent。一个外部用户可通过不同账号或精确用户绑定访问多个 Agent；每条消息只路由到一个 Agent，不同 Agent 的私信历史与 Run 相互独立。同一用户访问不同 Agent 不共享上下文。

以下范围只适用于已路由至同一 Agent 的消息：

| 入站场景 | Session 共享边界 | 共享带来的行为 |
| --- | --- | --- |
| 私信 `dmScope=main` | 该 Agent 的所有外部私信共用 Session，不区分用户、渠道或账号。 | 共用上下文和 FIFO；任何私信后续 Run 都可能读取其他用户的对话历史。只能在明确允许共享对话内容时采用。当前配置缺省仍为 `main`，本方案不静默改动该配置默认值。 |
| 私信 `dmScope=per-channel-peer` | 同一渠道、同一用户共用 Session，跨账号沿用历史；不同渠道或用户独立。 | 同一用户的多个账号可以延续历史；不同用户不共享上下文。 |
| 私信 `dmScope=per-account-channel-peer` | 同一渠道账号、同一用户共用 Session；账号或用户不同即分开。 | 同一用户通过不同机器人账号交谈时也隔离历史；每个不同 Session 可独立占用执行槽。 |
| 群聊 | 同一 Agent、渠道和群 Peer 共用 Session；不按账号或发送者拆分。 | 群成员共享群对话历史与队列；同群的不同机器人账号仍命中同一 Session。 |

默认 `dmScope=main` 是有意共享上下文的策略，不是多人私聊的隔离策略。对多用户私聊，方案建议按需求选择 `per-channel-peer` 或 `per-account-channel-peer`；只有产品明确要求多个人共享对话记忆时才选择 `main`。群聊则继续按群共享。调整 `dmScope` 会改变新消息对应的 Session 路由键，必须通过配置生效边界明确说明，不能把已有收件或 Run 重新绑定到新 Session。

共享 Session 的执行规则如下：

1. 接收入站时，先按 Binding 选 Agent，再按私信 `dmScope` 或群 Peer 得到 `baseSessionKey`。事务固定本次收件所绑定的实体 Session；后续 Binding 或 `/new` 更新只影响之后接收的消息。
2. Session 空闲时按输入事件 `seq` 认领队首并创建 Run。Session 有活动 Run 时不再创建第二个并行 Run；SQLite 的活动 Run 唯一索引是最终互斥边界。
3. 运行中的 Run 仅接受完整执行来源匹配的引导：渠道类型、账号、Peer、发送者及 Session 均需一致，且 Pi 正处在可接收输入的执行段。不同用户的私信、不同群成员的消息、同一共享群的其他账号消息都不能插入他人的当前 Run，留在原 Session 队列等待。审批等待、interrupted、cancelling、不可 steer 的执行段以及 `/compact` 也继续排队或按其控制语义处理。
4. 队列合并仅对连续队首、同账号、同 Peer、同发送者的普通文本生效，沿用 800 ms 静音、首条后 2500 ms 封顶和 32 KiB 上限。不得跨用户、账号或 Peer 合并，也不得越过控制消息、非合并输入或其他队列项重排。
5. Run 执行器及其工具真正退出后，才开始该 Session 的下一条独立输入。不同 Session 可并行，受现有全局 8 个、单 Agent 4 个执行槽限制；容量释放时重新唤醒持久队列。正式回复始终沿原收件 ID 回到原渠道、账号和 Peer，不因 Session 共享改变回复对象。

同类实现的取舍如下：

| 实现 | 默认会话边界 | Run 忙时的处理 | 对 Keiko 的启示 |
| --- | --- | --- | --- |
| OpenClaw | 私信默认 `main`；群聊按群共享。 | 有 Session mailbox 串行后续 turn，忙时可选 `steer`、`followup`、`collect` 或 `interrupt`。跨参与者 steer 受协作 steering 设置约束；有独立持久接收语义的渠道消息不会因为 `collect` 自动并成一个输入。 | 借鉴按 Session 串行调度和可配置输入策略；共享多人 Session 默认不把其他人的输入注入当前 Run。`interrupt` 不能作为共享 Session 的隐式默认值。 |
| Hermes | 私信始终私有；群聊默认按用户拆分，显式关闭 `group_sessions_per_user` 才共享房间。 | Gateway 按解析后的 Session ID 取得单轮执行租约；超时会拒绝并要求重发，不提供有持久顺序保证的自动重排队。CLI 的 `busy_input_mode` 是另一套交互输入策略，不等同于 Gateway 的渠道接收队列。 | 借鉴共享群聊时按参与者隔离的选择和单 Session 执行权；渠道消息应保留 Keiko 已有的持久收件、幂等键和 FIFO，而非借用短租约超时后要求用户重发。 |
| Keiko 方案 | `main` 私信跨用户共享；群聊按渠道与群 Peer 共享，账号和发送者不参与 Session 键。 | 每个 Session 同一时刻最多一个活动 Run。完整来源相同的连续队首消息，在 Run 可接收时才可 steer；不同来源的消息留在持久 FIFO，Run 与执行器物理退出后再开始下一条。 | 保持可恢复、可追踪的 Session FIFO；共享边界必须显式说明历史可见性。队列满时明确拒绝并返回 `CHANNEL_QUEUE_FULL`，不静默丢弃、摘要或越过队首重排。 |

`dmScope=main` 下，用户甲和用户乙发给同一 Agent 的私信不只是争用一个执行槽，也会共享模型可读取的会话历史；原回复仍只回到各自的私信来源。群聊中多位成员共享群上下文和串行队列，但消息回到原群。用户访问不同 Agent 则进入不同 Session，可并行执行。因而，多人私聊应优先采用按用户隔离的 `per-channel-peer` 或 `per-account-channel-peer`；只有明确接受跨用户历史共享时才使用 `main`。共享 Session 中也不应允许未建立来源归属的 Web／渠道输入通过 steering 插入正在运行的 Run。

调度器按持久化队列顺序处理共享输入。队首因账号退役、权限撤销或来源失效而不可执行时，先将该输入收口为明确终态并记录原因；仅在账号仍可用且发送权限仍有效时，才向原来源发送提示。随后才能推进队列，不能让无效队首永久阻塞，也不能直接跳过仍有效的前序消息。排队期间撤权需重新校验，队列容量沿用有界准入并给出明确拒绝结果。

库级排重只发生在归属未知的入站。已经持有所属 Agent 的渠道查询、认领和回执定向访问，容量与 ID 唯一性检查仍由原本的存储准入负责。Agent 删除时，按当前绑定和该库保留的收件记录关闭受影响账号的准入，再隔离库并排空在途操作。删除任务未完成时继续保持准入关闭。收件记录在原保留期及所属库存在期间参与排重。

现有的[原子接收入站](../../apps/gateway/src/channels/channel-ingress-coordinator.ts#L12)、[统一输入与引导](../../apps/gateway/src/infrastructure/session-input-service.ts#L118)、[Run 创建事务](../../apps/gateway/src/infrastructure/database/sqlite-agent-store.ts#L694)及[物理退出回调](../../packages/pi-runtime/src/task-runtime.ts#L1182)可作为实现接缝。

## 4. 数据与交付

业务实体表统一使用复数，沿用 `sessions`、`runs`、`attachments` 的命名规范：`channel_accounts`、`channel_inbox_messages`、`channel_outbox_messages`。收件和发件表的 `messages` 后缀明确表中存的是消息记录。

| Agent 库事实 | 内容与约束 |
| --- | --- |
| `channel_inbox_messages` | 收件 ID、渠道类型、账号实例、外部消息键、消息类型、原 Peer 和发送者、接收时间、首次受理绑定的 Session、事件引用和结果码。账号实例通过 `channel_accounts` 解析。外部消息按渠道类型、账号实例和平台事件键排重。退役、停用或撤权关闭受影响来源的正式投递。 |
| `session.input.*` | 唯一的输入正文及排队、认领、送达和失败事实。Run 创建后沿正式输入读取原文。 |
| `channel_outbox_messages` | 唯一逻辑交付键、原收件引用、不可变内容依据、发送状态和本次尝试 ID。最终回复按 Run 去重，控制回执和审批提示按各自事件去重。 |

SQLite DDL 如下。全局库新增 `channel_accounts`，Agent 库新增 `channel_inbox_messages`、`channel_outbox_messages` 和每表独立的序号水位。账号移除后，注册记录标记为 `retired` 并保留。队列的批次和防抖截止时间继续使用 `run_events.data` 中的 `session.input.*` 记录。可执行 SQL 见[全局 0006](../../apps/gateway/drizzle/global/0006_long_satana.sql)与 [Agent 0004](../../apps/gateway/drizzle/agent/0004_melodic_pandemic.sql)。

```sql
-- 全局库
CREATE TABLE channel_accounts (
    channel_type TEXT NOT NULL,
    account_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'retired')),
    created_at TEXT NOT NULL,
    retired_at TEXT,
    PRIMARY KEY (channel_type, account_id),
    CHECK ((status = 'retired') = (retired_at IS NOT NULL))
);

-- 每个 Agent 库
CREATE TABLE channel_message_sequences (
    name TEXT PRIMARY KEY NOT NULL CHECK (name IN ('inbox', 'outbox')),
    last_seq INTEGER NOT NULL CHECK (last_seq >= 0)
);

CREATE TABLE channel_inbox_messages (
    id TEXT PRIMARY KEY NOT NULL,
    seq INTEGER NOT NULL UNIQUE,
    channel_type TEXT NOT NULL,
    account_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    message_kind TEXT NOT NULL CHECK (message_kind IN ('text', 'session_reset', 'run_stop')),
    peer_kind TEXT NOT NULL,
    peer_id TEXT NOT NULL,
    sender_id TEXT,
    session_id TEXT,
    event_id INTEGER,
    result_code TEXT,
    received_at TEXT NOT NULL,
    CHECK (event_id IS NULL OR session_id IS NOT NULL),
    CHECK (event_id IS NOT NULL OR result_code IS NOT NULL)
);

CREATE UNIQUE INDEX idx_channel_inbox_messages_identity
    ON channel_inbox_messages (channel_type, account_id, message_id);
CREATE INDEX idx_channel_inbox_messages_event
    ON channel_inbox_messages (event_id, seq) WHERE event_id IS NOT NULL;
CREATE INDEX idx_channel_inbox_messages_session
    ON channel_inbox_messages (session_id, seq) WHERE session_id IS NOT NULL;
CREATE INDEX idx_channel_inbox_messages_retention ON channel_inbox_messages (received_at, seq);

CREATE TABLE channel_outbox_messages (
    id TEXT PRIMARY KEY NOT NULL,
    seq INTEGER NOT NULL UNIQUE,
    delivery_key TEXT NOT NULL UNIQUE,
    inbox_id TEXT NOT NULL REFERENCES channel_inbox_messages (id) ON DELETE RESTRICT,
    content_kind TEXT NOT NULL,
    content_ref TEXT,
    content_code TEXT,
    content_version INTEGER NOT NULL DEFAULT 1 CHECK (content_version >= 1),
    status TEXT NOT NULL CHECK (status IN (
        'pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled'
    )),
    attempt_id TEXT,
    attempt_started_at TEXT,
    platform_receipt TEXT,
    result_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (content_ref IS NOT NULL OR content_code IS NOT NULL),
    CHECK ((attempt_id IS NULL) = (attempt_started_at IS NULL)),
    CHECK (status <> 'pending' OR attempt_id IS NULL),
    CHECK (status <> 'sending' OR attempt_id IS NOT NULL)
);

CREATE INDEX idx_channel_outbox_messages_pending ON channel_outbox_messages (seq) WHERE status = 'pending';
CREATE INDEX idx_channel_outbox_messages_sending ON channel_outbox_messages (seq) WHERE status = 'sending';
CREATE INDEX idx_channel_outbox_messages_source ON channel_outbox_messages (inbox_id, seq);
CREATE INDEX idx_channel_outbox_messages_retention ON channel_outbox_messages (updated_at, seq);
```

- `message_id` 保存平台消息 ID，和 `channel_type`、`account_id` 一起作为入站去重键。平台重发原消息时，Gateway 用这个键找到首次收件。
- `message_kind` 保存归一后的消息类型。`event_id` 统一引用同一 Agent 库的 `run_events.id`，写入时由存储层核对事件类型及 Session 归属。

| 入站内容 | `message_kind` | 受理结果如何保存 |
| --- | --- | --- |
| 普通输入（包括 `/compact`、`/plan`） | `text` | 入队时引用 `session.input.queued`，`result_code` 留空；若已记收件但未入队，记录原因码。只有此类消息参与普通输入调度并可作为 Run 创建来源。 |
| `/new`、`/clear` | `session_reset` | `session_id` 记录切换后的会话，`result_code` 记录切换结果，`event_id` 留空。 |
| `/stop` | `run_stop` | 有效请求引用 `run.cancel_requested`，从事件的 `run_id` 取得目标；`CHANNEL_RUN_STOP_REQUESTED` 表示已受理停止请求。无活动 Run 或未获授权时只记原因码。 |

`result_code` 记录首次受理的结果；排队进度由 `session.input.*` 记录，停止进度由 Run 状态记录。重复送达只返回原收件和已登记的结果，不重新选择停止目标，包括首次没有活动 Run 的情况。

批量合并时，原收件及各自的 `message_id` 和事件引用都保留；前项输入标记为被合并，由最后一项承载合并正文、原队首引用和截止时间。`session_id` 和 `event_id` 允许作为历史引用保留，即使对应记录先被清理，收件仍在保留期内参与去重。清理先删除到期且已收口的发件，再清理到期且无引用的收件。

渠道服务在受理、认领和投递前，通过账号注册表及现行配置核验账号状态和权限。

修改 Secret 时更新同一账号对象的连接。更换 Bot ID 通过 `PUT /v1/channels/wecom/config` 提交一次 `replacement: { accountId, secret }`，`If-Match` 提供配置修订。认证通过后，响应返回系统分配的新 ID 和重映射后的绑定。旧收件继续引用退役对象。重新添加同一平台机器人也须使用新 ID。

两张表都以 `id` 作为主键。`seq` 是 Agent 库内各表独立的唯一顺序号，用于发件扫描、收件顺序校验与分批清理；Session FIFO 以统一输入事件的顺序为准。`channel_message_sequences` 在消息写事务中分配序号，并保留最后的值，清理后不复用。升级时以各表保留记录的最大值初始化。

`channel_outbox_messages` 的字段职责如下：

| 字段 | 作用 | 典型值或约束 |
| --- | --- | --- |
| `delivery_key` | 同一逻辑回复的幂等键。重试、重启和重复触发都复用它，不能再次创建另一条逻辑发件。它解决“是不是同一条回复”的问题，和行主键 `id` 不重复。 | `final:<runId>`、`control:<inboxId>`、`approval:<approvalId>`、`input-failure:<inputEventId>`；全表唯一。 |
| `inbox_id` | 指向产生这次交付的原始收件记录，作为渠道、账号、Peer、发送者和来源权限的权威来源。发件箱不重复保存这些路由字段；收件删除受 `ON DELETE RESTRICT` 保护。文本合并时，出站主回复绑定实际承载 Run 的那条收件，之前被合并的收件仍只用于排重和历史追溯。 | `channel_inbox_messages.id`；必填。 |
| `content_kind` | 描述要交付的业务内容类别，告诉投递层应读取哪种事实并选择哪种平台渲染方式。它是业务语义，不是企微的卡片、Markdown 等平台格式。 | 例如 `final_text`、`control_notice`、`approval_prompt`、`input_failure`。 |
| `content_ref` | 指向已经提交的终态事件、中断事件或审批事实，避免在发件箱复制正文。投递前验证它属于 `inbox_id` 对应的 Session/Run。 | 例如终态事件 ID、审批请求 ID；没有可引用事实的固定回执可以为空。 |
| `content_code` | 固定结果或控制提示的稳定代码，由投递适配器根据渠道语言和展示能力渲染成文本或卡片。它不是网络发送结果，也不保存最终文案。 | 例如 `CHANNEL_RUN_STOP_REQUESTED`、`CHANNEL_NO_ACTIVE_RUN`、`CHANNEL_QUEUE_FULL`；没有固定代码时为空。 |
| `content_version` | 已持久化内容快照的版本，不是 token 计数器。只有正式发件内容被替换时才递增；存储按发送时捕获的版本接收回执，旧版本的迟到回执不能覆盖新版本或已结束状态。初始值为 `1`，内容固化后不再递增。 | 正整数；与 `attempt_id` 一起构成发送回执的条件。 |
| `platform_receipt` | 保存驱动从正式发送响应中提取的外部回执标识，例如企微响应中的 `req_id` 或平台消息 ID，用于把本地发送记录与平台请求对应起来，方便排查。发送结果仍由 `status` 和 `result_code` 记录。 | 可空；有标识时随本次发送结果写入，只存标识。平台确认成功但未返回标识时，仍记为 `sent`，此列留空。 |

`content_ref` 和 `content_code` 至少有一个非空：最终回复、审批提示通常使用 `content_ref`，无 Run 的控制回执通常只使用 `content_code`，停止成功的控制回执可以同时保存取消事件引用和结果码。`content_code` 表达“要展示什么固定结果”，而发件箱自身的 `result_code` 表达“本次发送为何成功、失败或变成未知”，两者不能混用。

`content_version` 的更新边界如下：

| 场景 | 版本行为 |
| --- | --- |
| 控制回执、输入失败提示、审批提示 | 创建发件记录时写入版本 `1`；内容事实或状态失效时结束该记录，不把每次状态变化改写成新内容版本。 |
| Run 的正式最终回复 | Run 终态、最终事件和发件待办同一事务提交，通常直接写入版本 `1`；之后只写发送状态和回执。 |
| 流式预览 | 不更新 `channel_outbox_messages` 的 `content_version`。预览模块在内存中合并已提交事件并按平台能力发送临时内容，预览丢失时仍由正式发件箱发送最终回复。 |
| 必须持久化的可变正式内容 | 仅在同一 `delivery_key` 的正式内容确实替换时递增一次，并按版本做条件回执；不能按 token 递增。 |

因此，正常情况下 `channel_outbox_messages` 每条记录只写一次内容版本。预览在内存中按至少 300 ms 的最小更新间隔节流，单条活动流最多约每秒 3.3 次平台更新；这些更新不落成逐次的数据库版本。正式内容只在最终提交或确实发生版本替换时写库。

`delivery_key` 按类别生成，例如 `final:<runId>`、`control:<inboxId>`、`approval:<approvalId>`、`input-failure:<inputEventId>`。发件登记后固定内容依据；发送前核验当前版本，按尝试 ID 写入回执。

`seq` 不能替代 `delivery_key`。`seq` 是 Agent 库内写入时分配的单调顺序号，主要用于 FIFO、认领、分页清理和重启补扫；重试同一业务回复时，如果尚未查到原记录，重新插入会得到新的 `seq`，因此无法阻止重复发件。`delivery_key` 必须在创建发件待办前由业务事实确定，恢复或重复触发时先按它查找并复用原行。比如同一个 Run 的最终回复始终使用 `final:<runId>`，即使内容版本推进，`seq` 不变而 `content_version` 增加。`seq` 的唯一性保证记录顺序，`delivery_key` 的唯一性保证业务幂等；两者作用不同。若未来把稳定的业务键直接编码进主键 `id`，可以再评估移除 `delivery_key`，但不能用自动分配的 `seq` 代替它。

### 消息投递

对于可回复的 Run，终态、终态事件和唯一最终发件待办在同一 Agent 库事务提交。创建 Run 前明确失败时，同事务关闭原输入并按来源权限登记失败回执。控制回执随控制事务登记，审批提示随审批请求登记。发件只保存内容引用或固定回执码，按需读取对应事实，渲染和网络操作在事务外进行。

`ChannelMessageDelivery` 保留轮询和同 Peer 串行的工作方式，从发件箱派发正式回复。有界并发按全局和账号限流。发件提交、连接恢复以及补扫都能唤醒投递。回执按发件 ID、内容版本和本次尝试 ID 条件写入，终态不接受迟到更新。

| 发送情形 | 处理 |
| --- | --- |
| 连接暂未就绪，尚未认领 | 保持 `pending`。连接就绪后再次检查来源。 |
| 即将发起网络请求 | 持久化 `sending` 及尝试 ID。明确成功记 `sent`，明确拒绝记 `failed`。 |
| 超时、回执不明，或重启发现遗留 `sending` | 记 `unknown`，作为仅供核对的终态。自动投递只认领 `pending`。即使进程在记下 `sending` 后尚未来得及发出，也按同一规则收口。 |
| 账号退役、撤权、Session 删除或提示过期 | 尚未发出的待办收口为 `cancelled`，已开始的尝试记录实际回执或 `unknown`。 |

预览按 Run 的已提交事件水位增量更新，水位和节流快照只保存在预览模块内存。预览与正式发件共用账号发送准入和驱动连接。发送最终回复前，停止该 Run 的预览更新并等在途预览退出。有效的被动回复上下文可以完成同一条流；预览失败或上下文丢失时，驱动可按原目标主动发送尚未尝试的最终回复。

复用 [Run 状态与事件事务](../../apps/gateway/src/infrastructure/database/sqlite-agent-store.ts#L962)作为终态交付的登记位置。Agent 库的连接由管理器按当前所有权获取，按 Agent 关闭准入并排空在途操作后再关库。

## 5. 迁移与切换

- 先升级全局和 Agent 结构，再在业务就绪前对齐已有账号。Agent 迁移创建新收发结构，回填并核对原收件 ID、事件引用、Peer、发送者及发件键，最后在事务末尾执行 `DROP TABLE channel_messages;`。保留已发布迁移链、Session、Run、正文及审批历史。旧 Run 通过原 `run.created.inputRef` 找回历史来源。旧账号缺少可沿用凭据或身份绑定时，收口原待办而不迁往新的 Bot。
- 旧入站 `text` 映射为 `text`。旧 `command` 按原结果码区分：`CHANNEL_NEW_SESSION_CREATED` 映射为 `session_reset`，`CHANNEL_RUN_STOP_REQUESTED`、`CHANNEL_NO_ACTIVE_RUN` 和 `CHANNEL_RUN_CONTROL_FORBIDDEN` 映射为 `run_stop`。保留原入站 `event_id`，有对应事件时核对类型和 Session 归属，不按迁移时的活动 Run 重算目标。
- 旧账号 ID 作为 `channel_accounts` 的不可变键保留。新账号使用 Gateway 分配的实例 ID。原保留期内，旧外部消息键用于确认原收件和排重。旧 `sending` 转为 `unknown`，旧 `skipped` 转为 `cancelled` 并保留原结果码，其余旧终态保留。原账号配置无法恢复时，关闭未交付的旧输入和待发回复。已绑定的未结束 Run 按原来源校验恢复，校验失败时按 `RUN_DEPENDENCY_CHANGED` 收口。
- 启动在打开业务准入前完成旧库升级和账号对账。恢复时回收尚未创建 Run 的队列认领，已提交的 Run 通过原输入绑定接续。遵循宿主的安装和就绪门禁恢复执行、连接和投递。停机先关闭入站及调度准入，再等待执行、发送和连接退出，最后释放存储。沿用共享 Job 做删除和到期清理。切换时将读写和后台任务一次指向新结构，验收空库与带旧渠道记录的库。

迁移和生效边界同步记录于[数据库参考](../database-schema.md)、[配置参考](../configuration.md)、[渠道 HTTP 契约](../reference/http/channels.md)及[服务架构](../architecture/agent-service.md)。

## 6. 实施顺序和验收

| 阶段 | 交付与验收 |
| --- | --- |
| 1. 文本闭环 | 落地账号及收发契约、统一认领、企微文本、Run 与正式回复。并发重复回调最多创建一个 Run。覆盖一用户多 Agent、`main` 多人私信、同群多发送者及多账号、隔离私信 Session 的 FIFO、steer 来源、收件与回复归属。验证同 Session 最多一个活动 Run、不同 Session 可并行。消息由 A 接收后改路由到 B，A 库不可读时拒绝重复受理。认领后崩溃能按原位恢复，Run 提交后崩溃能定位原绑定。屏蔽入队或发件唤醒仍能补扫，连接暂未就绪的发件保持 `pending`，容量不足或重启沿用输入的防抖截止时间。 |
| 2. 生命周期和控制 | 接入审批、重置、停止、引导、账号替换和 Agent 删除。重复 `/stop` 沿用首次取消事件或无目标结果，不影响后续 Run。验证 `dmScope` 调整只影响新路由、不会改绑旧输入和 Run。验证仅换 Secret 时保留原队列，换 Bot 的探测或保存失败不影响旧实例，保存成功后旧回复停在旧来源。旧连接停止失败时不开新实例业务准入，同 ID Agent 重建正常获取新库连接。共享 Session 的下一条只等执行器物理退出。 |
| 3. 预览和切换 | 接入增量预览，完成版本化迁移并切换旧实现。验证预览发送失败后最终答复仍可送达，慢 ACK 只占所属投递通道。远端已收到而本地未记 ACK 时恢复为 `unknown`。验证旧 Run 仍可读取原来源，未知旧机器人身份的待办得到明确收口。 |
