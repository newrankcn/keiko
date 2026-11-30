# 技能管理与安装流 API

本文档定义 Keiko 的技能（Skill）管理与 `npx skills` 风格安装流接口。所有接口沿用外层 Bearer Token 鉴权、Origin 校验、就绪门禁与 `Cache-Control: no-store`。

- 对应能力标识：`skill-management`（见 `GET /v1/gateway/status`）
- 契约来源：[packages/protocol/src/domain/skill.ts](../../../packages/protocol/src/domain/skill.ts)

---

## 1. 查询与卸载

| 方法与路径 | 说明 |
| --- | --- |
| `GET /v1/skills/global` | 列出全局技能（`~/.agents/skills` 可写项 + 安装包只读 `builtin`）及目录诊断 |
| `GET /v1/skills/agents/:agentId` | 列出指定 Agent 专属技能（`<dataRoot>/agents/<agentId>/skills`）及诊断，受 `agentDeletion` 门禁保护 |
| `GET /v1/skills/detail?scope=global\|agent&name=<name>[&agentId=<id>][&source=user\|builtin\|agent]` | 返回技能摘要、`SKILL.md` 完整 UTF-8 正文与包内相对文件清单 |
| `DELETE /v1/skills` | 请求体 `{ target, name }`，卸载指定目标下的可写技能并同步清理锁条目；内置技能返回 `403 SKILL_READ_ONLY` |

---

## 2. 四步安装流（Stage → Select → Commit）

### 2.1 上传本地文件预检（小文件直传 / 大文件自动分片）

- **小文件直传（≤ 512 KiB，硬上限 1 MiB）**：
  - `POST /v1/skills/install/stage/upload`
  - Header：`Content-Type: application/octet-stream`（或 `application/zip` / `application/gzip` / `text/markdown`）、`X-Keiko-File-Name: <URL 编码文件名>`
  - 响应 `201 Created`：`SkillInstallStageResponse`
- **大文件分片上传（> 512 KiB，适配默认 1 MiB 反代限制）**：
  1. `POST /v1/skills/install/uploads`：Body `{ fileName, totalBytes }`，返回 `201 Created` `{ uploadId, chunkSize: 524288, maxFileBytes: 33554432, expiresAt }`
  2. `PUT /v1/skills/install/uploads/:uploadId/chunks/:index`：Header `Content-Type: application/octet-stream`，Body 为二进制分片（硬上限 768 KiB）
  3. `POST /v1/skills/install/uploads/:uploadId/complete`：合并分片、安全解包并执行预检，返回 `201 Created` `SkillInstallStageResponse`
  4. `DELETE /v1/skills/install/uploads/:uploadId`：取消上传并清理临时分片

### 2.2 公网 HTTP(S) 来源预检

- `POST /v1/skills/install/stage/http`
- Body：`{ url: string }`
- 支持来源：GitHub/GitLab 仓库与子目录 URL、`.zip`/`.tar.gz`/`.tgz` 归档直链、`SKILL.md` 直链、`/.well-known/agent-skills/index.json`（v0.2.0）与 `/.well-known/skills/index.json`（v0.1.0）。
- 安全边界：仅允许公网 `http://` / `https://`，禁止 URL 内嵌凭据，DNS 解析及每次重定向（上限 5 次）阻断回环、私有与链路本地 IP；单包上限 32 MiB。
- 响应 `201 Created`：`SkillInstallStageResponse`

### 2.3 提交确认安装与放弃暂存

- `POST /v1/skills/install/commit`
  - Body：`{ stageId, skillNames: string[], targets: SkillInstallTarget[], overwrite?: boolean }`
  - `targets` 仅支持 `{ scope: 'global' }` 或 `{ scope: 'agent', agentId: string }`。
  - 行为：强制以实体复制（等价 `npx skills --copy`、无符号链接）原子落盘，并更新对应锁文件（全局 `~/.agents/.skill-lock.json`、Agent `<dataRoot>/agents/<agentId>/skills-lock.json`）。默认 `overwrite=false` 时同名技能返回 `status: "conflict"` 并保留 `stageId` 以便确认覆盖后直接重提；无冲突完成后自动清理暂存目录。
  - 响应 `200 OK`：`{ results: SkillInstallCommitItemResult[] }`
- `DELETE /v1/skills/install/stages/:stageId`：主动放弃预检并清理暂存目录。

---

## 3. 新增错误码

| 领域错误码 | 数字码 | HTTP 状态 | 语义 |
| --- | --- | --- | --- |
| `SKILL_STAGE_NOT_FOUND` | `50316` | `404` | 技能预检或上传会话不存在或已过期（TTL 15 分钟） |
| `SKILL_DOWNLOAD_FAILED` | `50317` | `502` | 公网来源拉取失败、超时或被防 SSRF 策略拦截 |
| `SKILL_ARCHIVE_INVALID` | `50318` | `400` | 归档格式不支持、损坏、含路径穿越/符号链接或分片异常 |
| `SKILL_READ_ONLY` | `50319` | `403` | 尝试卸载或修改只读内置技能 |
