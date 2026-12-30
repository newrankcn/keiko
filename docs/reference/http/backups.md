# 数据备份与恢复 API

所有端点位于 `/v1/system/backups/*`，要求 Bearer 鉴权与 `system:manage` 权限，响应头带 `Cache-Control: no-store`。口令仅通过请求体传递，不记录日志、不持久化、不回显。

## 1. 端点一览

| 路径 | 方法 | 成功状态 | 说明 |
| --- | --- | --- | --- |
| `/v1/system/backups/status` | `GET` | 200 | 查询 `runtimeMode`、支持的按项范围（`supportedScopes`）、待重启事务（`pendingRestore`）及上次恢复结果（`lastResult`） |
| `/v1/system/backups/export` | `POST` | 200 | 按 `{ scopes?: BackupScope[], passphrase?: string }` 在线导出，返回 `application/octet-stream`（`.keiko-backup`）下载流 |
| `/v1/system/backups/restore/uploads` | `POST` | 201 | 初始化分片上传会话（`{ fileName, totalBytes }`，上限 8 GiB） |
| `/v1/system/backups/restore/uploads/:uploadId/chunks/:index` | `PUT` | 200 | 上传单个二进制分片（`Content-Type: application/octet-stream`，单片 ≤ 768 KiB） |
| `/v1/system/backups/restore/uploads/:uploadId` | `DELETE` | 200 | 取消并清理未完成的上传会话 |
| `/v1/system/backups/restore/inspect` | `POST` | 200 | 传入 `{ uploadId, passphrase?: string }`，解包到暂存目录并验证完整性。按项归档返回 `manifest.scopes` 和 `scopeSummary`，其中 `added` 是预计新增条目和字段数，`conflicts` 列出应保留的目标项。口令缺失或错误时可用同一 `uploadId` 重试 |
| `/v1/system/backups/restore/:restoreId/apply` | `POST` | 202 | 携带 `Idempotency-Key` 提交待重启恢复标记。全量恢复可传 `preserveGatewayToken`（默认 `true`），按项恢复始终保留目标 Token |
| `/v1/system/backups/restore/pending` | `DELETE` | 200 | 重启前撤销已提交的待恢复标记并清理暂存目录 |

## 2. 导出与恢复边界

- **在线导出**通过 `better-sqlite3` 的 `.backup()` 获取全量备份所需的 SQLite 快照，观测库快照由独立 Worker 提供。`.keiko-backup` 容器采用长度前缀 JSON 头。提供口令时，用 Argon2id 派生密钥，再通过 AES-256-GCM 加密每个 1 MiB 分块。省略口令时直接封装 `tar.gz` 流。
- **受管会话文件**只进入全量归档。导出用同一 Agent 库快照中的已提交工具结果与文件记录选取脱敏原件，核对大小和摘要；不会打包暂存文件、孤件或可重建的沙盒挂载目录。若提交后的引用缺少匹配文件，导出失败或恢复预检阻止应用，不产生可用的断链备份。
- **导出警告**记录在 `manifest.json.warnings`，包括跳过的不可读文件和未通过校验的插件包或 Skill。
- **全量恢复**在获取存储实例锁后、加载配置与数据库前切换目录和数据库。原数据保留在 `<dataRoot>/runtime/restore-rollback/<restoreId>/`。执行失败时逆序回滚。

### 备份范围

省略 `scopes` 时导出 v1 全量归档。提供 `scopes` 时至少选择一项，重复及未知值返回 `INVALID_ARGUMENTS`。新实例初始化可使用 `{"scopes":["providers","extensions","skills"]}`。

| 值 | 导出内容 |
| --- | --- |
| `providers` | 提供商、模型参数和默认智能体使用的模型引用 |
| `extensions` | 已安装包、版本、摘要、安装信息和普通配置 |
| `skills` | 用户安装的全局 Skill 文件及对应锁记录 |
| `mcp` | 服务连接定义与凭据字段名 |
| `runtime` | 通过 API 选择，包含配置文件中的时区、智能体默认限额和 MCP 工具目录限额 |

按项归档使用 v2 容器和清单，旧 Gateway 返回 `BACKUP_VERSION_INCOMPATIBLE`。扩展和 MCP 服务以禁用状态导入。API Key、插件密钥和 MCP 凭据由目标实例录入。

导入按提供商 ID、扩展包名、Skill 名称和 MCP 服务 ID 保留目标同名项，并补齐缺失的运行设置。启动持实例锁时复核文件和目标冲突，扩展安装记录在目标全局库内事务提交。实际新增和跳过的条目见 `lastResult.scopeSummary`。

## 3. 错误码（52100–52199）

| 标识 | 数字码 | HTTP | 触发场景 |
| --- | ---: | ---: | --- |
| `BACKUP_BUSY` | 52101 | 409 | 存在并发导出或解密预检操作 |
| `BACKUP_PASSPHRASE_REQUIRED` | 52102 | 400 | 口令缺失或长度不在 8–1024 字符范围 |
| `BACKUP_PASSPHRASE_INVALID` | 52103 | 403 | 备份口令错误或密文分块认证失败 |
| `BACKUP_ARCHIVE_INVALID` | 52104 | 400 | 容器格式错误、路径越界、清单缺失、SHA-256 不一致或超出体积上限 |
| `BACKUP_VERSION_INCOMPATIBLE` | 52105 | 409 | 备份容器版本或数据库结构版本高于当前 Keiko 程序 |
| `BACKUP_SESSION_NOT_FOUND` | 52106 | 404 | 上传或预检会话不存在或已过期 |
| `BACKUP_FAILED` | 52107 | 500 | 导出打包、密钥派生或恢复切换内部异常 |
