# 自动化（Automations）接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方对象与字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md#52700)可直接跳转查阅。

所有自动化接口均要求**已登录的真实 RBAC 用户**（`principal.kind === 'user'`），使用应急 `gateway-token` 调用返回 `403 AUTOMATION_REAL_USER_REQUIRED`（`52712`）。创建、编辑、启用、归档与立即运行仅限规则创建者且具备 `automation:manage` 与 `chat:write`；当目标智能体处于免审批 `full` 模式时，实时复核 `chat:full_access`。管理员（`admin`）可查看、暂停、停止在途执行与删除非启用规则，不代他人启用或运行。

写接口支持 `If-Match` 乐观锁（基于 `revision`）；创建与立即运行支持可选 `Idempotency-Key`（内存 1 小时防重）。

## 端点总览

| 方法与路径 | 所需权限 | 说明 |
| --- | --- | --- |
| `GET /v1/automations` | `automation:manage` | 列出当前账号可见的自动化规则（管理员可查全部，普通用户仅查本人创建）及实例默认 IANA 时区 |
| `POST /v1/automations` | `automation:manage` + `chat:write` | 创建自动化规则（支持 `initialStatus: 'paused' \| 'enabled'`、`sessionMode: 'reuse' \| 'isolated'` 与可选 `projectId`） |
| `GET /v1/automations/:automationId` | 已认证真实用户（创建者或管理员） | 查询单条自动化规则详情、实时智能体权限与专属会话可用性，并设置 `ETag` |
| `PATCH /v1/automations/:automationId` | `automation:manage` + `chat:write`（仅创建者） | 更新规则标题、描述、调度计划或未绑定专属会话时的范围（支持 `If-Match`） |
| `POST /v1/automations/:automationId/enable` | `automation:manage` + `chat:write`（仅创建者） | 启用规则并计算未来游标；高频计划（< 5 分钟）须传 `confirmHighFrequency: true` |
| `POST /v1/automations/:automationId/pause` | 已认证真实用户（创建者或管理员） | 手动暂停规则（阻止未来定时受理，不取消已在途执行） |
| `POST /v1/automations/:automationId/archive` | `automation:manage`（仅创建者） | 归档规则（要求无在途执行，保留旧台账与历史会话） |
| `DELETE /v1/automations/:automationId` | 已认证真实用户（创建者或管理员） | 永久删除非启用且无在途执行的规则，并清理其全部关联会话与执行日志 |
| `POST /v1/automations/:automationId/run-now` | `automation:manage` + `chat:write`（仅创建者） | 立即发起一次手动执行；忙时返回当前在途日志（`alreadyRunning: true`，HTTP 200），空闲时返回新排队日志（HTTP 202），不消耗一次性计划也不移动下次定时游标 |
| `POST /v1/automations/:automationId/logs/:logId/stop` | 已认证真实用户（创建者或管理员） | 停止排队中或运行中的单条执行日志（已有 Run 走原取消流程） |
| `GET /v1/automations/:automationId/logs` | 已认证真实用户（创建者或管理员） | 分页查询独立执行日志（`cursor` / `limit`，默认 20，最大 100），附带在途 Run 实时状态与会话是否可打开 |
| `POST /v1/automations/preview-schedule` | `automation:manage` | 校验并预览未来触发 UTC 时间点列表、规范 Cron 表达式及 `highFrequency` 高频标记 |
| `POST /v1/automations/optimize-draft` | `automation:manage` | 使用目标智能体模型执行一次有时限的无工具草稿优化，仅返回建议描述正文，不保存、不改标题、不创建执行记录 |

## 调度输入模型

底层支持三类 `schedule` 输入结构（精确到分钟，拒绝秒级字段与非法夏令时缺失时刻）：

- `once`：`{ kind: "once", dateTime: "YYYY-MM-DDTHH:mm" }`（按规则 `timeZone` 解析为具体 UTC 时点，已过去或落入夏令时缺失窗口时拒绝启用）
- `interval`：`{ kind: "interval", every: number, unit: "minute" | "hour" }`（按 UTC 自然分钟递增，支持任意正整数分钟/小时）
- `cron`：`{ kind: "cron", expression: "<分> <时> <日> <月> <周>" }`（标准 5 段 Cron；按规则 `timeZone` 计算当地时间，夏令时缺失时刻跳过、重复时刻仅取首次）

周期任务的普通执行失败只影响本轮：保留失败记录，不自动重跑该轮，执行器退出后按原计划触发下一轮。在线核对执行状态时读取出错，会保留当前执行位并在后续核对时重试；确认关联记录缺失或工具副作用结果未知时，暂停规则并等待人工核对。

## 控制面实时唤醒（WebSocket）

控制面多路复用事件流（`WebSocket /v1/streams/events`）新增 `automations` 频道（需真实用户且具备 `automation:manage`）：

```json
{ "type": "subscribe", "subId": "auto-1", "channel": "automations" }
```

规则状态变更、调度认领、派发或执行收口时推送轻量 `automations.changed` 唤醒帧，前端据此刷新列表或详情快照，不替代持久事实查询。

## 关联删除门禁

- `DELETE /v1/projects/:projectId`：若存在任意状态的自动化关联该项目，返回 `409 PROJECT_IN_USE`。
- `DELETE /v1/agents/:agentId`：若存在任意状态的自动化关联该智能体，返回 `409 AGENT_IN_USE`（删除预览中列出阻断原因）。
- `DELETE /v1/sessions/:sessionId`：若会话属于自动化且有在途执行，返回 `409 SESSION_BUSY`；若为 `reuse` 模式的启用规则专属会话，返回 `409 AUTOMATION_STATE_CONFLICT`（须先暂停或归档规则）；手动删除 `reuse` 专属会话后，规则自动置为 `paused` + `statusReason: "SESSION_DELETED"`，历史日志保留并标示会话不可用。
