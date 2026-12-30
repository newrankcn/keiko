# 复用 run_events 的会话 SQLite 存储与流式缓冲

状态：本文件保留 SQLite 会话存储改造的设计背景，部分字段对照为当时方案。数据库维护要求已转为保留用户数据的稳定升级，已接入 Kit 基线与版本迁移，首次启用仅支持全新安装，不导入旧 JSONL；数据库不使用触发器，业务约束由应用存储层在同一事务内校验。当前字段、约束和恢复边界以[数据库 DDL 维护](../database-schema.md)和[架构规格](../architecture/agent-service.md#8-会话-sqlite-持久化)为准；源码静态核对不代表构建或运行验证通过。

## 1. 目标与范围

扩展已有 `run_events`，将 Keiko 会话正文、工具参数与结果，以及 Pi 的完整会话 Entry、上下文编辑、压缩摘要和恢复记录，统一持久化到所属 Agent 的 `agent.sqlite`。每个 Keiko Session 只对应一个 Pi 上下文，会话内容直接以 `session_id` 关联；新会话使用 Pi 导出的 UUIDv7 生成器，应用与 Pi 共用同一个 Session ID。`sessions` 不新增字段，不新增 message、session_entries、session_checkpoints 或幂等绑定表。新运行时不再读写会话 JSONL，不将 JSONL 保留为另一份运行事实来源或备用恢复路径。

保留 Pi `AgentSession`、模型调用、工具循环与上下文压缩算法。Keiko 负责存储适配、批量提交和执行门禁，不重写 Agent 内核。

本次同时解决：

- 查询一个状态或工具调用时，反复读取、解析整份会话历史。
- 流式文本与思考按模型 chunk 逐条执行 SQLite 事务，放大同步写入成本。
- JSONL 正文与 SQLite 引用分两步提交，导致恢复与一致性检查复杂。
- SSE 轮询和对话快照刷新触发不必要的正文加载。

不新增通用缓存系统、外部数据库、Redis、全文检索或多 Agent 协作。附件、计划文档、Agent Markdown 和配置文件继续使用现有存储方式。

本规格覆盖当前 Schema、持久化代码、初始化与文档；运行验证须单独获得授权。

## 2. 改造前已核对的现状

运行版本 `0.1.24-alpha.2` 的会话《智能体页面增删改功能支持》包含 659 条正式消息、714 条工具结果，会话文件为 10,956,944 字节。成功调用前后各 20 次的记录中位数如下；不同调用的目标文件与参数并不完全相同，这些数字是现场观察，不是受控性能基准。

| 工具 | 前 20 次 | 后 20 次 |
| --- | ---: | ---: |
| `read` | 10 ms | 253.5 ms |
| `grep` | 50 ms | 448 ms |
| `edit` | 107.5 ms | 250 ms |

相关源码路径：

- `packages/pi-runtime/src/conversation-store.ts`：`read(session)` 每次同步读取并解析全部 JSONL；参数和结果持久化再次调用该方法。
- `apps/gateway/src/infrastructure/database/sqlite-agent-store.ts`：`getRun()` 填充原始输入时建立整会话正文索引，单条工具记录也依赖该索引。
- `apps/gateway/src/infrastructure/database/storage-facade.ts`：工具记录、审批和事件查询经 `resolveRun()` 加载完整 Run。
- `packages/pi-runtime/src/task-runtime.ts`：文本、思考增量通过串行 Promise 链逐条调用 `appendEvent()`，该链没有明确容量上限。
- `apps/gateway/src/transport/http/routes/runs.ts`：SSE 每轮查询事件及 Run 状态，然后等待 50 ms。
- `apps/web/src/hooks/useConversation.ts`：工具完成等事件触发对话快照刷新。

当前业务库已启用 WAL、`synchronous = FULL`、外键和 `busy_timeout = 5000`。高频提交主要增加事务、同步磁盘、锁等待与主线程阻塞；不能据此认定 SQLite 会损坏。需要防止的是无界积压、内存耗尽、长时间阻塞以及写入失败后继续产生副作用。

## 3. 总体决策

1. **复用 `run_events` 作为会话记录表。** 公开事件、完整 Pi Entry 和统一消息提交均保存在现有表内，可以同事务确认；正文保存在记录的 `data` 中，直接按记录 ID 查询。
2. **Pi 使用内存 SessionManager。** 执行器启动时从 SQLite 恢复，执行期间只维护模型所需的内存上下文；不创建临时 JSONL、影子文件或退出时整文件导出。
3. **流式增量有界合并、短事务批量提交。** 只有文本和可见思考增量允许短暂缓冲；权限、工具意图和终态有明确的持久化屏障。
4. **SSE 只发布已提交的公开事件。** 内部 Pi 记录不占用 SSE 序号，也不随事件接口直接交付；不引入“已经显示但尚无持久事件”的第二套序号与补偿协议。
5. **热路径读取必要字段。** 状态、归属与工具门禁不装配完整 Run、消息历史或 Pi 上下文。
6. **首版复用现有 Agent SQLite 连接。** 每个库只有一个应用写入所有者，短事务内使用预编译语句；不同时增加第二个 Worker 连接写同一业务库。是否将整个业务存储移入 Worker，另以实际阻塞证据决策，不作为本次替换的依赖。
7. **Session ID 只分配一次。** 所有新会话统一调用 Pi `uuidv7()`；重试先找已有绑定，恢复、编辑和继续复用数据库 ID，不另生成 Pi ID、不添加 `sess_` / `keiko-` 前缀。

内存仍用于 Pi 的活动上下文和有界流式缓冲，但不再需要整会话 JSONL 查询缓存、文件偏移索引及其失效管理。执行器退出后释放对应上下文和缓冲。

现有条件唯一索引继续保证同一 Session 最多一个未结束 Run；不同 Session 的模型与工具仍可并行。每库写入串行只覆盖短事务，不能把一个 Agent 的全部 Run 串行执行。

## 4. SQLite 数据组织

### 4.1 数据库变更总览与记录类型

全局库继续保存共享资源；Agent 库保存 Session、Run、工具、审批、问题和共表记录；模型调用统计位于独立 telemetry 库，业务恢复不依赖 Trace。

本轮净增业务表 **0 张**、Session 字段 **0 个**。仅 run_events 新增三个查询投影并收敛索引；已有工具、审批、问题、附件和渠道表的结构保留，配套调整查询及事务入口。涉及已有库的结构变化须配套版本化 SQL 迁移，明确支持的起始版本、引用转换和数据回填规则；新安装与升级须收敛到同一目标结构。当前迁移接入状态见[数据库 DDL 维护](../database-schema.md)。

| 记录类别 | 作用域 | seq | 正文与查询投影 |
| --- | --- | --- | --- |
| 公开 Run 事件 | Session + Run | 正整数 | 固定白名单；正式消息统一为 message.committed |
| pi.* / 内置 custom.* | Session，可关联 Run | NULL | 完整原生 Entry，entry_id / parent_entry_id 直接查询 |
| session.input.<state> | Session | NULL | 完整输入状态，data_id 为首次幂等摘要 |
| session.input_queue | Session | NULL | 队列版本及暂停原因 |
| tool.execution_context.<phase> | Session + Run + 调用 | NULL | 固定定义、分发身份及追加的授权决定 |
| session.idempotency | NULL Session | NULL | data_id 为 keyHash，正文关联目标 Session |

Pi header 仍在恢复时临时构造。内部记录与公开事件使用独立行，消息提交按 ID 引用正文，不复制第二份完整消息；恢复读取完整原生 Entry，不回放 token delta。

### 4.2 `run_events` 当前结构

| 字段 | 定义与用途 |
| --- | --- |
| `id` | 自增 INTEGER 主键，库内稳定记录身份、追加顺序和水位 |
| `session_id` | 可空 Session 外键；仅 Agent 级创建幂等绑定为空 |
| `run_id` | 可空 Run 外键；有值时必须与 Session 同属 |
| `tool_invocation_id` | 可空调用外键，专属正文和工具事实使用 |
| `seq` | 公开 Run 事件的正整数序号；内部记录为空 |
| `type` | 固定登记的公开、Pi、Custom、队列状态或工具上下文分类 |
| `data_id` | 按类型生成的业务身份；消息 ID、输入/创建幂等摘要或引导 inputRef |
| `entry_id` | Pi Entry.id 的投影；非 Entry 为空 |
| `parent_entry_id` | Pi parentId 的投影；根节点和非 Entry 为空 |
| `timestamp` | 原始记录时间，不承担排序职责 |
| `data` | 完整 Pi Entry 或应用正文 JSON |

表共 **11 列**。原生 Entry 和应用事件继续共表；Pi Entry 只是写入边界的逻辑类别，落库时统一投影为 `pi.<标准类型>` 或已登记的 `custom.*`。外部 Custom 保持固定 `pi.custom` / `pi.custom_message`，原始扩展名称保留在 JSON。

```sql
CREATE TABLE run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  seq INTEGER,
  type TEXT NOT NULL,
  data_id TEXT,
  entry_id TEXT,
  parent_entry_id TEXT,
  timestamp TEXT NOT NULL,
  data TEXT NOT NULL,
  tool_invocation_id TEXT REFERENCES tool_invocations(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
);
```

三种身份各司其职：`id` 用于正文引用及消息历史游标；`entry_id` 与 Session 组合定位 Pi 原生节点；`(session_id, run_id, seq)` 用于公开 Run 事件续读。SQLite ID 在 SQL 内 CAST 为十进制字符串，跨 JSON / JavaScript 边界不经过 Number。Pi JSON 中的原始 ID 和父引用仍完整保留。

`data_id` 按登记类型提取：正式消息为 messageId，输入和创建幂等为 keyHash，引导 Custom 为 inputRef，其他无单一查询对象的类别为空。输入按五种状态分类，状态及正文投影只允许在专用事务中更新。工具上下文按 definition / dispatch / authorization 分为三个内部类别。

只有 Session 创建幂等绑定的 session_id 为空；本地直发受理回执 `session.run_submission` 的 `session_id` 和 `run_id` 均非空，`data_id` 为键摘要，正文只保存 `keyHash` 和 `requestHash`，与 Run 同事务提交。所有 Pi、队列及工具记录有明确 Session。内部记录的 seq 均为空。父链、targetId、firstKeptEntryId、fromId 引用遵循 Pi 语义，允许压缩自引用和合法 root 哨兵，其余目标必须属于同会话的更早节点。

### 4.3 Session ID 与可派生的运行信息

`sessions` 不新增 Pi header、叶子指针或持久执行修订列，沿用现有 ID、创建时间及执行偏好。

| 信息 | 来源与规则 |
| --- | --- |
| 新会话 ID | 由 `packages/pi-runtime` 对 Pi `pi-ai` 公开的 `uuidv7()` 做轻量封装；Gateway 通过该封装取得候选 ID，无需为取 ID 创建 SessionManager 或启动模型 |
| Pi 会话 ID | 使用最终提交的 `sessions.id`，与应用 ID 完全一致；不另存映射字段 |
| Pi header | 恢复时由 Session ID、已有 `createdAt`、本次解析的实际目录及数据库支持的 Pi Entry 格式版本构造，仅用于内存 Manager 初始化 |
| 当前叶子 | 取该 Session 按追加顺序排列的最后一条 Pi Entry；没有 Entry 时为 NULL |
| 执行身份 | 每次装配执行器生成新的内存 token；模型回调、buffer 和异步提交均绑定该 token，退出前等待已受理写入完成 |

ID 生成规则覆盖普通本地创建、主会话建立/重置和渠道新建；已有路由复用数据库返回的原 ID。候选 ID 只有在事务成功后才成为创建结果；并发中未被采纳的候选不得用于附件归属或后续执行。既有当前格式会话复用原 ID，不重命名 URL、外键或目录。

当前功能不支持独立的 Pi 分支切换；新建、恢复、压缩、编辑和继续保持唯一的活动追加序列，编辑实际修剪后续记录，因此最后一条 Entry 足以确定恢复叶子。适配器禁止只移动 `branch()` / `resetLeaf()` 指针而不留下可恢复状态；未来若开放分支导航，再单独设计其持久语义。已有 context_edit、压缩及作为历史记录的 branch summary 仍保留原生内容。

Pi Entry 格式由当前存储契约校验，不执行历史格式转换；结构不匹配的数据库拒绝打开，不能将旧数据套上当前 `CURRENT_SESSION_VERSION`。

### 4.4 正文引用与删除约束

#### 4.4.1 正文引用

| 位置 | 语义与约束 |
| --- | --- |
| tool_invocations.event_id | 延迟外键，指向同 Session/Run 的原始 Assistant 声明；子调用继承父声明 |
| run_events.tool_invocation_id | 专属正文及调用事件关联内部调用；共享 Assistant 为 NULL |
| run.created.data.inputSourceRef | 普通提交的原始用户输入行的规范十进制 ID 字符串 |
| run.created.data.planImplementation | 仅本地方案实施提供 `{ planId, revision }`，禁止同时携带 `inputRef` 或 `inputSourceRef`。创建事务不写初始 `keiko.host-message` 或 `message.committed(user)`；Pi 原生提示属于执行上下文，不是正式用户正文 |
| tool.started.data.inputSourceRef | 实际参数正文引用，校验调用身份和参数结构 |
| tool.finished.data.resultSourceRef | 完整工具结果正文引用；公开读取时投影 ToolResult |
| message.committed.data.messageCommit.sourceRef | 正式消息正文引用；角色及工具身份与正文一致 |

工具控制表不再保存 input_ref/result_ref。参数和结果从调用关联事件定位；所有正文只存在完整 Pi Entry 中，JSON 引用均在同一事务核对归属、类型及角色。编辑保留原输入与其正式提交记录，更新正文及父链投影，并一次核对待删集合的全部保留引用。

#### 4.4.2 正文只存一份，业务提交引用它

- 保留现有 Run、工具调用、审批、问题、模型调用控制事实；上述引用只负责定位所属 Agent 库中的 `run_events.id`，不含文件名、偏移或旧 alias。访问时仍需受信 Agent / Session 定位信息，单独一个行 ID 不构成跨库身份或授权。
- 工具表的参数/结果引用指向 Pi Entry；消息提交的引用同样指向该表中的正文行。写入与读取核对 Session、Run、调用 ID、角色和记录类型，不能把任意事件的 `data` 当成消息正文。
- 原生模型参数与实际参数相同时复用原生 Entry；预处理后的参数及 Code Mode 子调用保存宿主 custom Entry。完整结果含 fileChange 保存在对应宿主 Entry，不复制到公开完成事件。
- 完整正文与业务提交事件同事务保存。只有原有正式消息提交语义允许对外展示；失败消息、隐藏 custom 或孤立原生 Entry 不因入库而自动成为正式消息。
- 使用通用分类索引定位正式消息提交的 ID 和顺序，不新增消息表或提交索引表。查询通过现有提交事件联表到目标 `run_events.id`，只解析命中的正文。
- SSE delta 是分块事件，最终 Entry 是完整恢复记录。可以在同表分别保存，但不能每次 delta 都更新完整正文，不能靠扫描全部 delta 查询一条正式消息。
- 删除单 Run 需先处理其公开事件、业务引用及原生依赖；没有安全处理跨 Run 父链前，拒绝该删除。Session 删除按第 4.7 节依赖顺序清理后再删除实体，`session_id` 级联作为关系保障；全局 Job 对创建键的准入占用保留到文件清理完成。

例如，一条完整助手消息保存为内部 Pi Entry，获得稳定记录 ID；对应公开 `message.committed` 的提交载荷引用这个 ID。前者供正文查询和 Pi 恢复，后者供正式消息排序和 SSE 通知，两行都在 `run_events`，同事务提交，不另存消息表或重复完整正文。

### 4.5 创建幂等与绑定生命周期

改用随机 UUIDv7 后，`Idempotency-Key` 不再直接决定 Session ID。仅保留相同 `SessionKey` 的原子复用不足以维护同键改绑检查；创建入口还需以下持久绑定：

- 沿用当前 `SHA-256('session.create:' + key)` 计算 `keyHash`，不保存原始请求头。`session.idempotency.data` 只保存 hash 与最终 `targetSessionId`，不复制正文、模型配置或另一套 Session 数据。
- 在现有实例存储准入门禁内，先查询所有已发现 Agent 库的同 hash 绑定。存在时核对所属 Session、Agent、路由、项目及显式执行偏好，兼容则返回原会话，改绑或参数冲突按现有业务错误拒绝；不先生成新 ID，也不改绑旧记录。
- 不存在绑定时，按原有路由规则核对并创建或复用 Session。在同一个目标 Agent 事务内保存最终 Session 与绑定；不同 key 可合法绑定同一已复用 Session，同一个 key 只能指向一个仍存在或清理中的 Session。
- 仍保留幂等键生成的默认稳定路由，以及主会话/渠道的现有原子路由复用。新 UUIDv7 只改变实体 ID 的分配，不改变 SessionKey 的含义；并发请求最终采用数据库实际返回的 Session ID。
- 所有绑定写入口共用实例锁与准入门禁，本地立即写事务拒绝重复 hash；跨 Agent 检查在持有门禁期间完成，不能靠各 Agent 的局部唯一索引宣称全实例唯一。
- 绑定目标必须是同一 Agent 库中现存的 Session，写入前由 `assertStoredRecord` 在所属事务内检查。删除 Session 前先持久化全局删除 Job 及创建键摘要，再于本地事务清除绑定和实体，不能只在启动时发现悬空记录。
- Session 业务行删除后，全局删除 Job 的内存索引继续阻止创建键复用；启动从未完成 Job 重建该占用。同键重试在文件清理完成前拒绝，不创建另一个候选 Session。
- 文件清理成功且 Job 终态持久化后释放创建键占用，不设置新的 TTL。清理完成后同键可以创建一个新 UUIDv7 会话，不恢复旧历史。
- 启动时发现同 hash 跨库重复或目标 Session 不存在等不一致，阻止相关创建准入并报告，不把损坏绑定当成未创建。绑定不参与 Pi 上下文恢复、SSE、正式消息计数或 Run 事件水位。

### 4.6 八个通用索引

| 索引 | 列 | 约束 |
| --- | --- | --- |
| `idx_run_events_run_seq` | `(session_id, run_id, seq)` | 全量 UNIQUE，含 NULL 的键允许重复 |
| `idx_run_events_session_id` | `(session_id, id)` | 普通索引 |
| `idx_run_events_run_type_record` | `(session_id, run_id, type, id)` | 普通索引 |
| `idx_run_events_pi_entry_id` | `(session_id, entry_id)` | 普通、非唯一索引 |
| `idx_run_events_pi_parent` | `(session_id, parent_entry_id, id)` | 普通索引 |
| `idx_run_events_session_type_record` | `(session_id, type, id)` | 普通索引 |
| `idx_run_events_data_record` | `(session_id, type, data_id, id)` | 普通索引 |
| `idx_run_events_tool_invocation` | `(tool_invocation_id, session_id, id)` | 普通索引 |

不保留 JSON 表达式或分类唯一索引。所有 Run 查询先解析 Session 归属，再使用完整索引前缀。正文分页逐个固定类别取得有界 ID 候选，合并最终页后只加载命中正文。

正式消息只由 `message.committed` 确认；run.created 和 tool.finished 保存各自控制事实，均不再嵌入消息提交。消息排序、after/before 游标、历史引用、召回起点及压缩水位统一使用提交记录 ID 的十进制字符串，取消独立 messageCommit.seq。Run SSE seq 保留原语义。

输入查询使用固定状态类别，跳过已送达历史；幂等查重遍历五个固定状态。创建幂等查询限定 `session_id IS NULL`、类型和 data_id；删除目标反查只扫描幂等类别。队列控制、Entry 身份及工具固定事实在最外层 BEGIN IMMEDIATE 事务内先查重再分配序号和写入，相同内容复用原 ID、seq 和时间，冲突拒绝。授权历史仍按真实变化追加。

普通索引也会维护 data_id / entry_id 为空的流式事件；索引数量减少不等同于实际写入耗时降低。

### 4.7 存储约束与删除顺序

#### 4.7.1 数据库与存储边界的分工

- 数据库保证主键、JSON 基础合法性、外键、公开 Run seq 和同 Session 最多一个活动 Run。
- Protocol 校验固定分类、正文结构及查询投影；存储层在同一立即写事务校验 Session/Run、Pi 父链、工具关联、角色和引用。
- 原生 Entry、正式消息、工具 started/finished、专属正文及 definition/dispatch 的身份由受控事务查重；重复现存身份视为损坏，相同内容重试返回原记录，冲突拒绝。
- 创建幂等仍由实例准入门禁维护跨 Agent 唯一性，本地立即事务校验 NULL 范围内的 keyHash。删除前保存全局 Job，文件清理完成前继续占用键。
- ID、归属和原生身份不可改换。显式编辑允许覆盖原输入及调整保留父链，并同步 parent_entry_id；保留原用户 message.committed 行，以维持输入消费引用。
- 编辑先确定整批待删除 Entry，再按固定类型扫描保留记录的引用元数据，一次核对后批量删除；不逐条重复反查。低频编辑/删除承担此扫描成本，流式写入不维护反向 JSON 索引。

#### 4.7.2 延迟检查的边界

仅明确声明 `DEFERRABLE INITIALLY DEFERRED` 的外键延迟到事务提交时检查。唯一索引即时执行；SQL 不再声明 CHECK，正整数 seq 和记录形态由 `assertSessionRecord` 校验，JSON 文本由 `stringifyStorageJson` 在写入前生成。id 仅由 SQLite AUTOINCREMENT 生成，应用以 `conversationRecordId` 校验正数十进制身份。应用归属和引用校验在同一同步事务中、对应写入前执行，不把业务一致性推迟到提交后。因此采用以下顺序：

- 写入：先有 Session / Run 实体，再保存所属 Pi Entry，然后写引用它的工具行或公开事件；原生父记录先于子记录。
- 删除：先清工具 / 公开事件等业务引用，再处理原生依赖，按子记录先于父记录删除；保留记录须先安全重接引用。
- 事务任一步失败即回滚；不能先留下悬空 JSON 引用，再指望事务末尾的外键检查替它兜底。

#### 4.7.3 各种删除分别影响什么

| 操作 | 同事务处理顺序 | 必须保留 / 拒绝条件 |
| --- | --- | --- |
| 编辑最后一个本地 Run | 等旧执行器退出；清除本轮旧业务引用与输出；修剪依赖；覆盖保留的输入；追加更大公开 seq 的重开事件 | 保留原输入行身份、祖先和其他 Run 所需记录；存在无法安全处理的保留引用则回滚 |
| 删除单 Run | 核对后续 Run 依赖；先处理该轮业务引用和允许删除的原生记录；最后删除 Run | 后续上下文仍依赖该轮正文时拒绝，不靠级联抹掉依赖 |
| 删除 Session 业务实体 | 已有全局删除 Job；关闭执行写入后，同事务清创建键及全部同会话事件/正文，再清工具控制事实和 Session；延迟外键在提交时检查 | Job 的创建键摘要继续占用准入，任务不在此时结束；不能依赖级联顺序清理 JSON 引用 |
| 文件清理收尾 | 清理原目录，成功状态持久化后释放全局 Job 对创建键的准入占用 | 尚未清完文件时拒绝复用创建键；无需永久墓碑 |

`sessions → runs` 以及审批、问题、附件等现有级联关系保留；`run_events.run_id` 和工具来源、事件侧调用外键使用延迟 NO ACTION。Session 的 `run_events.session_id` 仍为 CASCADE，但 Store 按上表先检查和清理引用，不依赖级联维护 JSON 依赖。

### 4.8 落库与查询示例

| id | session_id | run_id | seq | type | 内容 |
| --- | --- | --- | --- | --- | --- |
| 100 | session-A | run-A | NULL | custom.host_message | 原始输入；entry_id 为 Pi ID |
| 101 | session-A | run-A | 1 | run.created | inputSourceRef="100" |
| 102 | session-A | run-A | 2 | message.committed | data_id 为消息 ID；sourceRef="100" |
| 103 | session-A | run-A | NULL | pi.message | 完整助手 Entry |
| 104 | session-A | run-A | 3 | message.committed | sourceRef="103" |
| 105 | NULL | NULL | NULL | session.idempotency | data_id 为 keyHash，正文关联 session-A |

```sql
SELECT data FROM run_events WHERE session_id = :session_id AND entry_id = :pi_entry_id;
SELECT CAST(id AS TEXT), data FROM run_events
WHERE session_id = :session_id AND type = 'message.committed' AND id > :after_id
ORDER BY id LIMIT :limit;
SELECT data FROM run_events WHERE session_id IS NULL
AND type = 'session.idempotency' AND data_id = :key_hash;
```

## 5. Pi SessionManager 适配

### 5.1 已验证的 SDK 能力与限制

仓库当前 Pi SDK 1.2.0 暴露 `SessionManager.inMemory(cwd, options, entries)`，可以从外部 `FileEntry[]` 恢复；另有 `getHeader()`、`getEntry(id)`、`getEntryCount()`、`getLeafId()`、`branch()`、`resetLeaf()` 及各类公开追加方法。

Pi 的默认会话 ID 生成器调用 UUIDv7，`pi-ai` 公开导出 `uuidv7()`。本方案使用该公开生成器，不调用 SessionManager 内部的 `createSessionId()`，也不要求 Gateway 直接导入 Pi SDK；通过现有 Pi Runtime 包装入口提供能力。

当前 SDK 没有已核对可用的通用异步 SQLite 存储扩展。`subscribe()` 的事件回调也不能被当作 SDK 必然等待的异步提交屏障。

### 5.2 宿主适配方式

在 `packages/pi-runtime` 创建受控的内存 Manager 适配器，实际 SQLite 读写经 `packages/protocol` 定义的端口注入，宿主实现在 Gateway。

- 启动执行器时通过 `readContextWindow` 沿当前活跃分支叶子（缺省为最新 Pi Entry，预留显式 `leafEntryId` 以支持多分支）沿 `parent_entry_id` 反向早停定位最新安全压缩检查点。当检查点具备完整 `systemMessage`、有效 `firstKeptEntryId` 且不晚于当前 Run 恢复边界时，通过 `idx_run_events_data_record` 读取绑定该检查点的不可变 `conversation.context_anchor` 内部记录（`seq = NULL`, `entry_id = NULL`, `data_id = compactionEntryId`），仅向内存加载常数级折叠状态前缀与 `O(K)` 保留窗口；存量无锚点的老压缩点自动通过轻骨架只读折叠兼容。不再为旧历史生成全量 `keiko.context-ancestor` 占位，无安全检查点时完整返回活跃分支。
- `packages/pi-runtime` 提供自包含的 `WindowedSessionManager` 适配器（完整实现 `SessionManager` 公开方法并由公开方法反射测试防 SDK 升级漂移，不修改 `node_modules` 或触碰私有钩子）：新追加 Entry 使用 `uuidv7()` 消除 8 位短 ID 碰撞，合成前缀以 `keiko-prefix:` 隔离在只读视图层，不进入真实 `byId`、禁止编辑/引用/落库，窗口首条真实 `parentId` 保持原貌；同时维护基于修订号的分支/投影缓存。
- `PiConversationStore` 维护有界 LRU 热窗口缓存（受会话数、字节预算与空闲 TTL 约束），`open` 先走 `O(1)` 水位校验实现零重载命中或 `O(Δ)` 增量追平；`flush` 在同事务写入 `pi.compaction` 与对应 `conversation.context_anchor`；`detach` 在干净退出且出现新安全压缩时直接于内存滑窗裁剪，编辑重开、会话删除、事务回滚或关闭 Agent 时立即失效缓存。
- 历史工具名与压缩水位继续读取正式提交元数据，当前 Run 恢复按 Run 读取正式消息；`replaceInput` 仅扫描最后一轮起点之后的尾部 Entry，删除校验仅核对 `id > minRemovedId` 的后续记录并同事务级联清理对应 `conversation.context_anchor`；无需新增数据库表或 DDL 迁移。
- `newSession`、切换会话、独立分支导航和文件导出继续受 Keiko 生命周期门禁约束（预留 `readBranchRange` 供未来跨检查点分支摘要按需拉取，不将全树装入执行内存）。

公开 Manager 方法是同步的，捕获时先形成有界待提交变更；数据库确认通过宿主的异步屏障完成。模型流调用包装器允许返回 Promise，因此可在真正请求模型前等待此前投影及检查点事务。工具执行入口继续等待模型完整响应的提交结果。

模型正文、工具参数提交成功前，任何仅存在于 Pi 内存中的数据都不授予工具执行权限。

## 6. 流式 buffer 与写入调度

### 6.1 缓冲对象

只有 `model.text_delta` 和 `model.reasoning_delta` 进入可合并 buffer。工具参数流不持久化、不发布为可执行调用；只有整轮完整响应中的闭合参数可以进入正式 Entry。

缓冲键至少包含 Agent、Session、Run、本次内存执行 token、模型调用 ID、内容块及增量类型。只合并同一键的相邻增量，不跨执行器、模型调用、文本/思考切换、内容块边界或控制事件合并，拼接后的字符与顺序必须保持一致。

Pi 回调接收增量时立即执行有界入队，不为每个 token 创建一个等待 SQLite 的 Promise。定时器仅请求一次 drain；已有 drain 时合并请求，不能积累无界定时器、Promise 链或待发送批次。

### 6.2 初始内部阈值

以下是待实现的初始值，不是现场测量结果，也不新增用户配置项。

| 项目 | 初始值与语义 |
| --- | --- |
| 最长正常等待 | 50 ms，从最早未提交增量进入 buffer 时计时；不是每次来 chunk 都重新计时 |
| 单 Run 刷新字节数 | 32 KiB，累计 UTF-8 载荷达到后请求刷新 |
| 单事务增量批次 | 最多 256 条事件或 256 KiB，任一先到即分批 |
| 单 Run 未提交增量上限 | 256 KiB，包含待写和在途增量 |
| Gateway 未提交增量上限 | 8 MiB，所有 Agent / Run 的待写和在途增量合计 |
| 高水位 | 上述容量的 75%，提前请求 drain 并对可等待的上游施加背压 |

按 UTF-8 字节计量，切块不能破坏字符。字节预算覆盖原始片段与已合并事件的实际驻留载荷，不能因从队列移入在途批次就释放额度；事务成功或明确失败处置后才释放。大 chunk 先按事件大小切分，不能绕过上限。

完整消息或工具结果是不可拆分的业务提交，受既有输入、模型及工具输出限制约束，不适用 delta 批次的 256 KiB 上限。它们由调用方等待提交，不进入可无限累积的流式队列，也不能复制完整历史作为提交载荷。

### 6.3 提交机制

- 任一时间或大小阈值触发 drain；同一 Agent 的可用 Run 可放入同一个短事务，事务内仍分别维护 Run 顺序与状态校验。
- 每个库的写入入口串行，控制提交与 delta drain 共用顺序控制。禁止流式写入器、业务 Store 和 Pi 适配器各自打开写连接竞争。
- 每个批次一次开始事务、预编译语句批量插入、一次提交。仅公开事件在事务中分配 `seq`，同 Run 严格递增；内部 Pi Entry 只分配稳定记录 `id`，不消耗 `seq`。进程内待写顺序号不是 SSE 序号。
- 提交后才更新已持久水位、释放容量并通知 SSE。失败回滚不发布事件，也不提前推进检查点或 SSE 游标。
- 保留 WAL、`synchronous = FULL` 和外键；不通过关闭持久性或外键换取吞吐。事务内没有模型、工具、文件或网络等待。
- 沿用受管连接生命周期，不在每批次强制 checkpoint / VACUUM。长读事务、备份与 WAL 维护不能占住流式写入事务。

50 ms 是健康负载下的调度目标，不是存储拥塞时仍能保证的绝对延迟。低吞吐的连续流在无控制屏障时，定时刷新约为每秒 20 批；大小阈值或控制提交可增加批次，不能据此声称固定写入速率。

### 6.4 背压与失败

- 能等待的上游在高水位等待 drain；等待的载荷也计入预算，不能用“等待者队列”转移内存占用。
- Pi 的同步订阅回调不能暂停模型流。若可控的模型流包装器能够暂停消费，可以在那里等待；否则在容量将超限时立即中止该模型请求，以 `STORAGE_BACKPRESSURE` 记录失败原因，禁止丢字、乱序或无限扩容。
- 写入失败立即阻止受影响执行器继续请求模型或分发工具。`SQLITE_BUSY` 等瞬态错误只允许有截止时间和次数上限的重试；重试保留原顺序与身份，不向客户端重复确认。磁盘满、IO 错误和一致性错误直接进入存储故障收口。
- 同步连接的现有 `busy_timeout = 5000` 不能充当背压。运行时业务连接暂定改为 50 ms；锁冲突最多重试两次，分别在事务外等待 25 / 50 ms，总重试预算 250 ms（包含锁等待）。该预算不用于空库初始化；实现时核对所有连接的所有者与阻塞范围，不能在主线程连续阻塞数秒。
- 同一库故障阻断该 Agent 的新执行准入；实例总容量不足时仅拒绝新增工作，并中止无法安全缓冲的流。已有工具的退出仍被跟踪，不能假定取消已撤销副作用。
- 若 SQLite 已不可写，无法保证把失败状态写入同一个库。此时取消执行、报告宿主诊断和连接错误，保留最后持久事实，禁止返回伪造的“终态保存成功”。

## 7. 持久化屏障与事务边界

`flush(run, token)` 等待该执行器先前增量全部提交；`commitBarrier(run, token, mutation)` 把末批增量、待提交 Pi 变更和指定业务事实按序提交。入队和真正提交前均核对当前执行器 token，旧 token 不得进入新执行段。事务操作由同一个 Store 方法执行，不通过两个独立端口调用伪装跨事务原子性。

| 边界 | 必须持久化的内容 | 后续动作 |
| --- | --- | --- |
| Run 创建 | 原始输入 Pi Entry、正式用户提交、Run 与创建事件 | 成功后才能启动执行 |
| 模型请求开始 | 此前上下文 Entry、模型调用登记与开始事件 | 成功后才发起模型流调用 |
| 完整模型响应 | 末批 delta、完整 Pi 消息 Entry、成功消息的正式提交或失败输出的丢弃决策、模型调用收口 | 成功整轮提交后才允许登记并分发其工具 |
| 工具执行门禁 | 参数 Entry/引用、执行身份、授权、running 意图及事件 | 成功后才产生物理副作用 |
| 工具结果 | 完整结果 Entry、调用状态/时间、正式工具提交及完成事件 | 成功后才把结果用于下一次推理 |
| 压缩完成 | 内部压缩/context_edit 记录及公开调用/压缩事件 | 成功后才使用新上下文继续 |
| 问题/审批决定 | 决策、相关调用及 Run 状态、对应事件 | 成功后才恢复执行 |
| Run 终态 | 已接收的末批增量、丢弃/正式输出决策、待提交 Entry、终态及事件 | 成功后才报告持久终态 |

新的数据结构不取消授权和副作用前意图登记。数据库事务不覆盖实际文件、Shell、MCP 或扩展操作；仍然存在“意图已提交、物理执行可能发生、结果尚未提交”的未知结果窗口。

取消信号立即传给执行器，不等待 buffer 定时器；取消意图与已有增量在有界屏障内按序落盘，不等待网络或工具才能记录取消。取消和失败可按既有语义进入终态，执行器和已分发工具仍被跟踪到退出；退出前禁止编辑重开或释放相关执行占用。不得让 buffer 的迟到 flush、模型回调或工具回调覆盖终态。

显式编辑、继续或重建执行器前，必须先停止旧模型流并等待旧执行器及已受理写入退出；之后分配新的内存 token。旧 token 的 buffer 和回调不得写入新执行段，不能仅以 Run ID 复用作为接受旧回调的依据。单实例锁保证旧进程与新进程不同时拥有写入权，不为已终止进程的回调另存数据库修订号。

## 8. 查询与 SSE

### 8.1 查询粒度

在 Protocol 端口明确区分以下读取用途，实际接口沿用项目命名风格：

- Run 的归属、状态、取消意图等轻量元数据；当前执行器身份由内存 token 核对。
- 当前工具调用的状态、版本、授权及参数/结果正文记录 ID。
- 按 `run_events.id` 查询单条完整正文，或按有界 ID 集合批量查询；不回放 delta。
- 按 Session / Run 和游标分页查询正式消息、工具和事件。
- 仅用于执行器恢复的该 `session_id` 下原生 Entry 顺序读取，以及数据库格式版本核对。

不能让 `resolveRun()` 为定位 owner、判断状态、读取事件而调用完整 `getRun()`；不能让查询工具版本顺带加载完整参数和结果。需要比较已有参数时，只读取该调用指向的内部正文行。存储层的完整记录类型与对外 `RunEvent` 分开定义，不能直接把扩展后的数据库行强转成 SSE 事件。

对话页按选中 Run / 消息的正文记录 ID 在 `run_events` 内批量关联读取，按本页命中的正文引用加载；公开过程事件和内部 Pi 记录分别按索引筛选，不能先读出全部内部记录再在 JavaScript 中过滤。历史召回、文件差异、审批展示及问题恢复也不得回退到全会话正文扫描。

### 8.2 SSE 与客户端

- 公开事件完成事务后发送唤醒通知，订阅方按 `(run_id, seq)` 从 SQLite 补读。仅有内部 Pi 记录或创建幂等绑定时不生成公开事件、不推进 SSE 水位。通知只用于唤醒，不是事实来源；断线、漏通知和重新连接都以持久游标恢复。
- SSE 与 JSON 事件页都在 SQL 查询阶段限定 Run、公开类型白名单和非空 `seq`，在此范围内分页。序列水位、终态排空和游标合法性也按公开事件计算；不能混入内部行后才过滤，造成空页、提前结束或无法追上的游标。
- 事件响应按 Protocol 白名单投影。需要参数、结果或消息内容时，按正文记录 ID 读取并投影，不能把内部 Entry 的完整 JSON、模型隐藏状态或扩展私有数据随库行直接返回。
- 工具完成的公开投影须携带该调用展示所需的结果、耗时及文件差异等已有公开数据，供客户端直接更新；所需载荷字段在 Protocol 中明确，不要求客户端从内部记录推断。数据库完成事件只保存身份和正文引用，SSE / JSON 补读从当前结果行组装，避免新增正文副本。
- 建立连接时先注册唤醒，再读取已提交事件并核对水位，避免“读取后、订阅前”漏事件。通知合并，不能为每个 token 创建一个监听任务。
- 退役现有每 50 ms 读取完整 Run 的循环。允许低频、有界的兜底检查，但只读取状态/事件水位，不加载正文、Pi 检查点或整页对话。
- 已发布 SSE 事件必须可由 `Last-Event-ID` / `after` 续读；合并 delta 后事件数量会变化，客户端不得依赖一个模型 chunk 对应一个事件。
- 页面对流式增量与工具完成事件直接增量更新；完整快照用于首次进入、断线校准、终态确认与显式刷新，不在每次工具完成后重新拉整页。
- 保留已有公开事件类型、`(run_id, seq)` 游标与已提交快照语义。内部记录类型属于 Protocol 存储契约，不直接扩展公开 `RunEventType`；如确需变更对外字段，先修改 Protocol，再同步 Gateway Client 和 Web。

## 9. 恢复、编辑与生命周期

- 正常执行中断时，最多丢失未提交 buffer 的末段增量及尚未确认的 Pi 内存变更。50 ms 是正常刷新目标；异常停机时的严格损失边界是未提交容量，不能承诺“任何崩溃只丢 50 ms”。已通过屏障确认的输入、工具意图与结果必须保留。
- 启动恢复从原 Session ID、当前配置与相同 `session_id` 的内部 Pi Entry 重建 Pi 会话；临时生成 header，最后一条 Entry 确定叶子。不打开原 JSONL，不根据最后一个文件名选择上下文，也不回放流式增量拼接完整消息。
- 已提交 delta 可用于展示未完成片段，但不构成完整助手消息或工具调用。失败/取消输出按既有 `model.output_discarded` 语义处理，未闭合 JSON 不执行。
- 工具已有持久结果时复用；running 但无结果的副作用调用按未知结果处理，不能自动重放。Pi 内存里缺失的已知工具结果可以补入上下文，禁止重新调用工具来补记录。
- 正式消息提交与完整 Pi Entry 同事务完成，消除现有“JSONL 已落盘而 SQLite 结果引用尚未提交”的运行时补交路径。不再提供旧数据转换入口。
- 编辑最后一个本地 Run 前，必须等旧执行器及所有待写任务退出，在单个事务内覆盖原输入记录、清理该轮旧输出/执行事实、修剪对应内部 Entry；提交后以新的内存 token 重建执行器，保留序列的最后一条 Entry 自然成为叶子。不能删除其他 Run 的宿主记录，不能留下悬空父引用、context_edit/压缩目标或业务正文引用。
- 禁止沿用现有“按 Run 删除除 `run.created` 外所有 `run_events`”的清理语句。编辑须明确保留原输入行及其祖先、此前 Run 的上下文记录，按依赖顺序删除本轮旧正文与公开事件；有保留后继的宿主记录按既有编辑语义重接父链，并同步原生 `data.parentId`。引用无法安全处理时回滚，不以清空全部记录兜底。
- 编辑前捕获最高公开 `seq`，删除旧输出后以更大的序号追加 `run.reopened`；稳定记录 `id` 同样不复用。不得用删除后的 `MAX(seq)` 重置 SSE 序号，或让历史游标指向另一条新记录。
- 继续仍复用原 Run、保留原输入和历史事实，在新执行 token 下追加继续标记；编辑和继续都不创建另一套存储分支语义。
- Session 删除先关闭新写入、取消执行、等待 drain 或明确失败退出，再按第 4.7 节在同一事务内依次清除创建键、业务引用、公开事件、原生依赖及 Session / Run。全局 Job 的创建键准入占用保留到文件清理完成；只有声明为可延迟的外键在事务结束时核验，应用引用校验须逐步满足。目录清理继续负责附件和计划文件。
- Gateway 正常关闭先停止新工作，取消模型和工具，执行有截止时间的 flush/终态收口（缓冲 drain 截止为 1 秒，宿主关闭另有既有总截止），再关闭数据库与定时器；超时必须明确报告未提交数据，不能把缓存直接清空后宣称已保存。

## 10. 初始化边界

数据库升级须保留会话、Pi Entry、工具事实及相互引用，通过版本化 SQL 迁移演进结构并保留已发布升级链。迁移须在实例锁保护下完成，明确支持的起始版本、备份及失败恢复边界，不以清空数据库或要求全新安装代替升级。当前新库与基线之后的已有库共用 Kit 迁移链，首次启用不接管旧的无迁移记录数据库或旧 JSONL，详见[数据库 DDL 维护](../database-schema.md)。

## 11. 实现拆分与文档同步

| 顺序 | 工作 | 完成边界 |
| --- | --- | --- |
| 1 | Protocol 内部记录/公开事件类型、轻量读取与事务契约，Pi UUIDv7 包装入口 | 内部记录不泄露为公开事件；Gateway 不直接依赖 Pi SDK，不为取 ID 启动执行器 |
| 2 | 重建 `run_events`、工具正文引用及依赖审批表，维护完整索引/约束声明 | 无新增运行时表或 Session 列；两列工具引用为整数外键，审批身份/决定保留，正文与幂等绑定可按索引查询 |
| 3 | 内存 SessionManager 适配与完整变更捕获 | 应用/Pi 共用最终 Session ID；header 临时构造，最后一条 Entry 确定恢复叶子，正常运行无 JSONL IO |
| 4 | 有界 delta buffer、写入调度与屏障 | 容量、顺序、失败和关闭路径均有确定语义，不保留逐 token Promise 链 |
| 5 | 工具、模型、压缩、编辑/继续及恢复接线 | 副作用仍在持久意图之后；正文和提交事件同事务确认，内存 token 与退出屏障隔离旧回调 |
| 6 | SSE/JSON 公开事件投影、提交唤醒和 Web 增量应用 | 内部行不占游标；续传不漏页，工具完成不反复加载全会话 |
| 7 | 当前结构初始化、版本迁移与正式文档同步 | 新安装与已有库升级收敛到相同结构并保留数据，文档明确支持的版本、游标、幂等绑定及同键删除后重建使用新 ID 的语义 |

新增或修改的领域契约统一位于 `packages/protocol`。在正式实现时同步 `docs/architecture/agent-service.md`、`docs/database-schema.md`、`docs/configuration.md`、Session / Run / SSE API、Pi 参考及文档导航，明确存储位置、初始化、生效与重启边界。

正式配置参考已同步 SQLite 会话存储、初始化和重启边界，不新增配置字段；阈值保持内部固定值。

## 12. 验收依据与待核对事项

遵守当前快速开发阶段规则：不新增、运行自动化测试，不把测试或构建设为实施门禁。通过源码、类型契约、事务范围和资源生命周期核对以下结果；运行采样、构建、启动及数据库迁移须在获得相应授权后进行，静态核对不得表述为已通过运行验证。

- 数据库变更与第 4.1 节对象清单一致；`run_events` 净增两列，工具两列正文引用转为整数外键；重建依赖审批表时不丢失身份或决定。不新增运行时表或 `sessions` 列，原生记录直接通过 `session_id` 关联。
- 新会话调用 Pi 的公开 UUIDv7 生成器，应用与 Pi ID 相同；已有 Session ID 不重命名。重试、恢复、编辑和继续不再分配 ID，不以 SDK 新建 Manager 的随机身份覆盖持久身份。
- 同键请求跨重启复用原会话，改绑 Agent / 路由及显式参数冲突仍拒绝；并发路由复用采用最终数据库 ID。绑定保留到文件清理完成后释放，同键随后新建使用新 UUIDv7，不复活旧历史。
- header 不持久化、格式由当前 DDL 确定；最后一条 Entry 可恢复当前叶子，独立指针切换不可绕过适配器。执行 token 仅在内存中保存，旧执行器及写入未退出前不得重开。
- 新会话与恢复路径均不创建、读取或追加 `.jsonl`；不保留旧源导入入口。
- 完整模型上下文、压缩、context_edit、Code Mode 状态和继续标记可从 SQLite 重建；没有仅存在内存或旧文件的必要恢复事实。
- 状态、审批归属、工具门禁和 SSE 空闲等待均不枚举全会话 Entry；分页正文查询只解析选中记录。
- 文本与思考按规定合并，字符、顺序和类型不变；无逐 chunk 事务或随流长度增长的未完成 Promise 链。
- 待写和在途增量始终受单 Run 与实例预算约束；停止、切换和关闭都释放定时器、监听器及内存。
- 未提交响应不能触发工具；工具意图先于物理执行；已知结果不重放，未知副作用不自动重放。
- SSE 与 JSON 事件页只返回公开投影，内部行不占公开序号、不泄露完整 Pi 载荷或创建幂等 hash；已确认序号均可续读，末段 delta 在消息/终态之前提交，迟到数据不能污染新执行 token 对应的执行段。
- 完整消息和工具正文可按稳定记录 ID 查询，不需要回放增量；编辑清理保留祖先和其他 Run 依赖，记录 ID 和公开 `seq` 均不复用。
- 当前建库入口只创建完整 DDL，已有库只读校验，不导入或转换历史数据。
- 诊断只记录队列字节数/年龄、批次大小、提交时长、重试次数、背压次数及错误码，不复制提示词、思考、参数或结果正文。

已按当前 SDK 源码核对公开 append 捕获、受控摘要导航及普通生成/压缩共用的模型分发入口；编译器静态检查不代替运行验证。50 ms、32 KiB、256 KiB 与 8 MiB 是本规格采用的初始预算，未来只在实际采样证据支持时调整，不能据此宣称性能目标已达成。
