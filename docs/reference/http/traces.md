# 系统 Trace 与会话性能

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

Gateway 能力标识为 `system-traces`。观察由 OpenTelemetry SDK 采集，保存在独立观测库，不参与业务调度、审批、恢复或工具重放。一个 Run 可关联多条 Trace，系统操作也可以没有 Run。全部接口沿用 Bearer Token、`code / data / msg` 响应包络，并返回 `Cache-Control: no-store`。

## 接口

| 方法与路径 | 参数 | data |
| --- | --- | --- |
| `GET /v1/system/telemetry` | 无 | `TelemetryStatus` |
| `GET /v1/system/traces` | 下表筛选条件 | `TelemetryTracePage` |
| `GET /v1/system/traces/:traceId` | `cursor`、`limit`、可选 `runId` | `TelemetrySpanPage` |
| `GET /v1/system/traces/:traceId/spans/:spanId/events` | `after`、`limit` | `TelemetryEventPage` |
| `GET /v1/runs/:runId/traces` | `cursor`、`limit` | `TelemetryTracePage` |
| `DELETE /v1/system/traces` | 无 | `null` |

系统入口提供实例级管理能力，不要求业务实体仍存在。Run 入口先核对业务 owner 和生命周期；指定 `runId` 的 Trace 读取只提供该 Run 的关联 Span、未归属其他 Run 的子孙与必要祖先骨架。骨架不携带其他 Run 的属性、事件、Link 或资源详情。未来引入 Agent 范围凭据时，不能直接复用系统管理入口。

## 筛选与分页

| 系统列表参数 | 类型与默认值 | 说明 |
| --- | --- | --- |
| `from`、`to` | Unix 毫秒整数 | 默认最近 24 小时；时间窗不能超过配置保留期 |
| `agentId`、`sessionId`、`runId` | 可选字符串 | 宿主采集的实体关联；Run 专用入口默认覆盖配置保留期 |
| `modelAttemptId`、`toolCallId`、`extensionId`、`extensionRequestId` | 可选字符串 | 模型、工具或扩展调用关联，多个筛选需由同一 Span 匹配 |
| `spanName` | 可选字符串 | 精确匹配稳定 Span 名称 |
| `errorsOnly` | `true / false` | 只选择含匹配错误 Span 的 Trace |
| `cursor` | 可选不透明字符串 | 绑定相同筛选与排序，不允许跨筛选复用 |
| `limit` | 默认 20，1–100 | Trace 页大小 |

`modelAttemptId`、`toolCallId` 单独筛选时跨 Run 搜索同名调用；同时指定 `runId` 时，调用关联的业务作用域必须精确匹配该 Run。作用域从同一 Span 的可信 `keiko.run.id` 推导；缺少唯一 Run 归属的调用关联保留空作用域，只参与跨 Run 的调用 ID 搜索，不推断多 Run 与调用 ID 数组之间的配对。活动、待提交与已落盘观察采用同一规则。

Trace 按最早可见 Span 的开始时间、Trace ID 倒序排列；Span 按开始时间、Span ID 升序排列。Span/Event 页默认 100，最多 100。`nextCursor: null` 表示本次没有下一页；Event 游标为原数组 `eventIndex`，首条是 0，首次读取省略 `after`，续读传上一页游标。观测动态变化及到期清理可能影响分页，不保证跨请求快照一致。

列表和详情合并 Gateway 的活动、待提交、在途与已落盘观察，按 `(traceId, spanId)` 去重，已结束记录优先。扩展内部 Span 在结束并传回后可见。`active` 仅描述已观察数据，`integrity` 始终为 `unknown`；无丢弃计数也不代表链路完整。进程崩溃或过期后不补造父 Span、成功结果或结束时间。

## 数据与限制

对象定义见 [TelemetryTrace](./schemas.md#telemetrytrace)、[TelemetrySpan](./schemas.md#telemetryspan)、[TelemetryStatus](./schemas.md#telemetrystatus)。时间与 duration 保留 `[seconds, nanoseconds]`；摘要的时间为 Unix 毫秒。Span 含 Resource、instrumentation scope、白名单属性、有界 Event/Link、SDK 丢弃计数与本地裁剪计数，不包含模型正文、思考、工具参数、结果或凭据。

默认按每个 Span 首次成功落盘时间保留 7 天，没有数据库大小策略。重复接收不刷新保留时间。业务实体删除后观察仍按独立保留期清理；系统清除不取消执行，活动 Span 后续结束可产生新记录。关闭采集仍可读取当前格式的已有数据；从未创建库且关闭时返回空列表，不为查询建库。

观测库使用独立的 Kit SQL 迁移链，基线应用后的结构版本为 1，正文 `format_version` 仍为 0。首次启用不接管旧的无迁移记录数据库；之后的升级保留已有观测数据。迁移与校验在同一事务内执行，失败时回滚并保留原文件，降级观测能力，不阻塞业务启动。完整边界见[数据库 DDL 维护](../../database-schema.md)。

本地批处理队列及唯一在途批次共用 2048 Span / 8 MiB，每批最多 256，满批或最早待写项等待 1 秒后提交。Worker 在同一事务内保存 Span 与派生摘要/关联索引，提交后才确认。写入失败不重试，不影响业务成功与否。

## 错误

| 标识 | HTTP | 含义 |
| --- | --- | --- |
| `INVALID_ARGUMENTS` | 400 | 参数、时间窗或游标不合法 |
| `RUN_NOT_FOUND` | 404 | Run 不存在或不能从业务入口访问 |
| `TRACE_NOT_FOUND` | 404 | 指定 Trace / Span 无可见观察，可能未采集或已过期 |
| `TELEMETRY_UNAVAILABLE` | 503 | 独立观测库或 Worker 不可用 |
| `TELEMETRY_BUSY` | 503 | 有界查询通道或清除操作忙 |

空列表、无采集记录和存储不可用分别表达。观察错误不改变消息、审批、问题回答或任务执行。

## 会话性能

`ConversationSnapshot.performance`、独立的[会话模型统计接口](./sessions.md#会话模型统计)和 Token、缓存及上下文展示使用同一统计来源。Gateway 在业务快照之外调用 Telemetry Worker，按 Agent / Session 聚合 `telemetry_spans` 中未过期模型区间，并合并尚未落盘的已结束 Span，以 `(traceId, spanId)` 去重、已落盘快照优先。统计允许缺失和延迟，不参与执行、恢复或轮数上限判断。业务库不另存模型调用统计表。

性能只统计保留期内**最近 20 次**已结束成功的 `keiko.model.request`（按开始时间倒序），排除失败、中止、压缩和后台标题，避免长会话被早期样本稀释。Token / 缓存累计（`contextUsage`）仍覆盖保留期全部已知计量，可包含失败和压缩请求，缓存率分子分母取同一批输入及缓存计量完整的样本；请求数仅表示实际取得的已结束模型区间，无需压缩的操作不计。普通请求内部重试可能产生多个 Span，请求数与业务轮数分别计算。

Span 属性记录全部输入、输出、缓存读写、总 Token、整次请求耗时、首段延迟和生成耗时；压缩区间另记录压缩后上下文估算。总 Token 已含缓存，不再次叠加。最近上下文取本会话最近一次成功操作的有效用量或压缩估算，切换模型或新样本缺少计量时沿用该值。最近输入与缓存读写取同一次计量完整的成功普通请求。

- `averageFirstTokenMs`：最近 20 次有效样本中有效首段延迟的算术均值，不要求可取得 token 用量。
- `tokensPerSecond`：最近 20 次有效样本中同一批有效吞吐样本的累计输出 token × 1000 / 累计请求毫秒（端到端请求耗时，含首段等待与思考），输出与请求耗时均须大于零。

两项独立筛选，无有效样本时为 null。计时从实际模型流调用开始，以单调时钟在同步结束回调冻结。关闭采集后可继续读取仍保留的样本，但不产生新样本；清除、到期、队列丢弃或存储故障均允许统计减少或变为未知。观测繁忙或不可用时，对话快照仍降级为空；独立统计接口返回 `503`，便于客户端保留上次成功值。未启用采集且没有观测库时返回空统计，不补造成功结果或业务终态。

原三个 Trace 接口、DTO、Agent 三表及采集投影直接退役，不提供兼容、只读保留或历史搬迁。OTLP 导出留待后续实现。
