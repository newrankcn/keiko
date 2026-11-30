# Pi 文档参考

需要查阅 Pi 的安装、使用、配置或 SDK 资料时，直接使用以下官方文档：

- [Pi 文档总览](https://pi.dev/docs/latest)
- [Pi SDK 文档](https://pi.dev/docs/latest/sdk)

Keiko 的 SQLite 存储适配保留 Pi `AgentSession` 执行内核，使用 `SessionManager.inMemory()` 恢复完整 Entry，并包装公开 append API 捕获变化；SQLite 存储适配不访问 Pi 私有持久化方法。Pi `uuidv7()` 统一分配新 Session ID，header 临时构造；独立 branch/reset/newSession 等生命周期入口关闭，压缩摘要导航仅允许受控追加。SDK 会话格式为 v3，与数据库结构版本独立。

原生 Entry ID 保存在 `run_events.data.id`，不作为数据库主键或 SSE 序号；原始消息、压缩、context_edit、usage/custom 等完整记录同库存储。正常执行和恢复不访问 JSONL，也不提供旧 JSONL 导入入口。详见[会话 SQLite 规格](../specs/sqlite-session-storage.md)与[数据库模式](../database-schema.md)。
