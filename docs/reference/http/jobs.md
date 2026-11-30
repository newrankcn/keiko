# 共享业务操作 Job

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

Job 记录需要持久化执行的业务操作，不替代 Run、渠道投递、记忆整理或应用更新的事实源。支持同步的 `agent.delete`、后台的 `session.delete` 和 `channel.messages_cleanup`。所有接口要求 Gateway Bearer Token，响应沿用 `{ code, data, msg }`。

| 方法与路径 | 成功 data | 行为 |
| --- | --- | --- |
| `GET /v1/jobs` | `{ jobs: JobSummary[], nextCursor: string \| null }` | 有界分页，支持 type、status、before（上一页末项 ID）、limit（1–100，默认 50） |
| `GET /v1/jobs/:jobId` | `{ job: JobSummary }` | 智能体移除后仍可查询 |
| `POST /v1/jobs/:jobId/retry` | `{ job: JobSummary }` | 无正文；同 Job 串行执行原 args，agent.delete 完整成功才返回 200，失败携带 data.job |
| `POST /v1/jobs/:jobId/cancel` | `{ job: JobSummary }` | 无正文；只接受业务能证明安全撤销的操作，否则 JOB_CONFLICT |

不提供外部通用 Job 创建接口。业务入口自行核验权限、目标与确认范围；通用接口不接受新的 type/args。`agent.delete` 可额外按 `type=agent.delete&agentId=...&idempotencyKey=...` 查原删除请求，原身份由服务端摘要匹配，不返回内部 args。扩展 agents IPC 只能查看和操作 agent.delete 类型，不能借 Job 端口访问其他业务。

`JobSummary` 返回 id、type、status、result、executeAt、createdAt、updatedAt。result 可为空，成功、失败、阻断等内容由受信业务处理器定义并投影；查询成功不表示 Job 已成功。时间是固定毫秒精度 ISO UTC；executeAt 是计划时间，立即执行取当前时间，不代表实际开始或结束时刻。

status 为 queued、running、retry_wait、blocked、succeeded、failed、cancelled。args 创建后保持不变；共享表不含 state、业务阶段或独立 error 列，不提供精确步骤恢复承诺。重启把中断执行保守标为 blocked；处理器核验原参数和实际配置、实体及原目录身份后才允许显式重试。Agent 普通失败不会转入后台自动重试。同步与后台执行共用同 Job 执行槽位，后台扫描并发为一。

Agent 删除的固定范围包含目标、请求摘要、配置投影摘要、受影响账号、专属项目摘要和目录身份。失败继续保留目标及目录门禁。只有同进程、无渠道影响、名单和目录仍处于提交前状态时允许取消；配置提交后及重启隔离中的删除均不能取消。目录、配置或项目事实不一致返回 blocked，需要核对，不能重新写入旧整份配置来强行恢复。

Session 删除统一使用 `session.delete`。业务在统一准入内核验占用和去重后，先持久化 Job，再执行本地取消、队列/投递收口与实体删除；手动请求在本地删除提交后返回，不等待文件清理。固定 args 保存 operationId、Agent/Session ID、请求时间、来源、原 Session/目录身份及创建键摘要。处理器根据实体和目录是否存在接续，不读取本地删除凭据、不保存阶段检查点；身份冲突为 blocked。查询结果公开 agentId/sessionId 和业务结果，省略内部目录身份与创建键摘要。未解决 Job 持续阻止会话执行、Session ID 及创建键复用，暂时占用进入 retry_wait；不支持取消。目录已移除且 `channel.messages_cleanup` 已登记才成功。启动先恢复门禁及历史冻结，再恢复 Run/渠道；Agent 删除会暂停所属 Job，整 Agent 清理完成后统一收口，不打开已隔离库。


渠道消息清理不负责发送重试。session 范围按删除时间加 30 天执行，在主 session.delete 成功前登记；terminal 范围每 Agent 至多一个未解决 Job，周期回收终结满 30 天的无创建 Run 消息组。两个范围均整组删除输入及输出；暂时存储错误或未完成批次进入 retry_wait，崩溃和事实冲突为 blocked，核验后显式重试。该类型不支持取消；Agent 完整删除覆盖其待处理消息 Job。

成功及安全取消记录按 updatedAt 保留七天；未解决记录不自动清除。连接中断不取消实际执行，客户端保留原请求身份并核对记录；正常智能体删除直接等待本次响应，不进行后台轮询。Web/HTTP 客户端不设置删除专用短超时；扩展 agents IPC 的永久删除与 retry 使用 15 分钟有界预算，外层调用的 signal 或部署代理仍可能提前中断等待，此时应查询原 Job。

| 数字码 | HTTP | 标识 |
| --- | --- | --- |
| 51801 | 404 | JOB_NOT_FOUND |
| 51802 | 409 | JOB_CONFLICT |
| 51803 | 409 | JOB_TYPE_UNSUPPORTED |
| 51804 | 409 | JOB_FACTS_CONFLICT |
| 51805 | 409 | JOB_INTERRUPTED |
