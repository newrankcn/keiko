# 整机数据备份与导入恢复 API

所有端点位于 `/v1/system/backups/*`，强制要求 Bearer 鉴权且响应头带 `Cache-Control: no-store`。口令仅通过请求体传递，不记录日志、不持久化、不回显。

## 1. 端点一览

| 路径 | 方法 | 成功状态 | 说明 |
| --- | --- | --- | --- |
| `/v1/system/backups/status` | `GET` | 200 | 查询当前 `runtimeMode`、待重启恢复事务（`pendingRestore`）及上次恢复结果（`lastResult`） |
| `/v1/system/backups/export` | `POST` | 200 | 在线流式导出全资产备份（`{ passphrase?: string }`，加密可选），直接返回 `application/octet-stream`（`.keiko-backup`）下载流 |
| `/v1/system/backups/restore/uploads` | `POST` | 201 | 初始化分片上传会话（`{ fileName, totalBytes }`，上限 8 GiB） |
| `/v1/system/backups/restore/uploads/:uploadId/chunks/:index` | `PUT` | 200 | 上传单个二进制分片（`Content-Type: application/octet-stream`，单片 ≤ 768 KiB） |
| `/v1/system/backups/restore/uploads/:uploadId` | `DELETE` | 200 | 取消并清理未完成的上传会话 |
| `/v1/system/backups/restore/inspect` | `POST` | 200 | 传入 `{ uploadId, passphrase?: string }`，流式解包（加密归档先解密）到暂存目录并完成底线预检；缺口令或口令错误时保留 `uploadId` 供重试 |
| `/v1/system/backups/restore/:restoreId/apply` | `POST` | 202 | 携带 `Idempotency-Key` 提交待重启恢复标记（`{ preserveGatewayToken?: boolean }`，默认 `true`） |
| `/v1/system/backups/restore/pending` | `DELETE` | 200 | 重启前撤销已提交的待恢复标记并清理暂存目录 |

## 2. 导出与恢复边界

- **在线导出不中断业务**：通过 `better-sqlite3` 在线 `.backup()`（观测库经独立 Worker RPC）获取 SQLite 一致快照，其余静态资产单遍流式直读并封装为长度前缀 JSON 头（`encrypted: true | false`）的 `.keiko-backup` 容器；提供口令时采用 1 MiB 分块 AEAD（`Argon2id + AES-256-GCM`）流式加密，省略口令时直接透传 `tar.gz` 流，服务端不保留成品归档。
- **单文件尽力容错**：读取期间若遇到符号链接、并发删除或不可读文件，自动跳过并记录在归档末尾的 `manifest.json.warnings` 中。
- **启动期原子切换**：确认提交后仅原子写入 `<dataRoot>/runtime/pending-restore.json`；下次重启在获取存储实例锁后、打开配置与数据库前完成目录替换，原数据保留在 `<dataRoot>/runtime/restore-rollback/<restoreId>/`，任一步异常自动全量逆序回滚，POSIX 收紧 `0700/0600` 权限。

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
