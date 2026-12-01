# Git 提交与推送接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

所有接口使用 Gateway Bearer Token，JSON 请求使用 `Content-Type: application/json`，响应沿用 `{ code, data, msg }`。capability `git-commits` 表示支持本组接口。契约集中在 [git.ts](../../../packages/protocol/src/gateway/git.ts)，错误码见 [51900–51999](./errors.md#51900)。

这些接口由用户在 Web 中显式触发，不是模型工具调用，不经过 allow / ask / deny 审批；模型通过 Bash 执行 git 仍按工具策略处理。不接收任意 Git 参数，不使用 Shell、force 推送或 `--no-verify`。

## 接口

| 方法 | 路径 | 输入 | data / 成功状态 |
| --- | --- | --- | --- |
| GET | `/v1/system/git-changes` | query：目录定位字段 | `GitChanges` / 200 |
| POST | `/v1/system/git-changes/batch` | body：批量目录定位字段（`paths` 1～32 项） | `GitChangesBatchResult` / 200 |
| GET | `/v1/system/git-diff` | query：目录定位字段 + `file` | `GitFileDiff` / 200 |
| POST | `/v1/system/git-commit` | 目录定位字段 + `message`、`includeUnstaged` | `GitCommitResult` / 200 |
| POST | `/v1/system/git-push` | 目录定位字段 + `remote` | `GitPushResult` / 200 |
| POST | `/v1/system/git-commit-message` | 目录定位字段 + `includeUnstaged`、可选 `modelId` | `{ message: string }` / 200 |

目录定位字段与 [Git 状态查询](./gateway.md#4-查询工作目录-git-状态)一致：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `agentId` | string | 是 | 用于目录授权校验的 Agent |
| `path` | string | 是 | 宿主绝对目录 |
| `sessionId` | string | 否 | 已有会话，按其权限偏好解析目录 |
| `permissionMode` | `"auto" \| "full" \| null` | 否 | 无 sessionId 的草稿偏好；省略继承 Agent |

请求体只接受表中字段，出现其他字段返回 `400 INVALID_ARGUMENTS`。会话不存在、归属不匹配或已过期的处理与 Git 状态查询相同。

## 改动摘要

`GitChanges` 字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `repository` | `"root" \| "subdirectory" \| "none"` | 目录是仓库根目录、仓库内的子目录，或不在仓库中；只有 root 返回下列 Git 事实 |
| `hasHead` | boolean | 仓库已有提交 |
| `branch` | string 或 null | 当前分支；分离 HEAD 时为 null |
| `remotes` | string[] | 已配置远端，最多 100 个 |
| `upstream` / `upstreamRemote` | string 或 null | 上游跟踪引用及其所属远端 |
| `ahead` / `behind` | number 或 null | 相对上游领先、落后的提交数；无法读取时为 null |
| `hasStagedChanges` / `hasUnstagedChanges` / `hasConflicts` | boolean | 按全部改动计算 |
| `totalFiles` | number | 改动文件总数，含未跟踪文件 |
| `truncated` | boolean | `files` 只返回前 500 个时为 true |
| `additions` / `deletions` | number | 仅统计 `files` 中已知的行数 |
| `files` | `GitChangeFile[]` | 路径相对仓库根目录 |

`GitChangeFile` 包含 `path`、`previousPath`（重命名或复制的原路径）、`kind`（added / modified / deleted / renamed / copied / conflicted）、`additions`、`deletions`、`staged`、`unstaged`、`untracked`。二进制文件、超过 1 MiB 的新文件或无法读取的文件行数为 null，不以 0 代替未知。

查询只读：不修改暂存区，使用 `GIT_OPTIONAL_LOCKS=0`，不执行外部 diff 驱动或 textconv，单次 Git 命令限时 10 秒，输出上限 8 MiB。改动过多导致状态输出超限时返回 `503 GIT_UNAVAILABLE`。

多文件夹项目可调用 `POST /v1/system/git-changes/batch`，请求体使用 `agentId`、`paths`（1～32 个非空宿主绝对目录，服务端按请求顺序去重）及可选 `sessionId` / `permissionMode`。服务端以受控并发（上限 4）分别查询各目录，返回 `{ items: Array<{ path, changes, error }> }`；单个目录解析或读取失败时写入该条目的 `error: { code, message }`（`changes: null`），不中断其余目录返回。写操作（提交、推送与生成提交信息）仍通过单目录接口逐仓库执行。

## 单文件差异

`file` 为改动列表返回的仓库相对路径，最多 4096 字符，不允许绝对路径、盘符、`..` 或 NUL。宿主先重新读取 status，只接受其中列出的路径；未改动或被忽略的文件返回 `404 GIT_CHANGE_NOT_FOUND`，因此不能用于读取任意文件。

返回 `GitFileDiff`：`{ path, patch, binary, truncated }`。已跟踪文件使用 `git diff HEAD`，包含已暂存与未暂存部分，重命名同时传入新旧路径；未跟踪文件或尚无提交时从工作区合成新增补丁，符号链接只展示链接目标文本，不跟随读取。二进制文件 `binary: true` 且 `patch` 为空。补丁超过 512 KiB 时按整行截断并返回 `truncated: true`；单行超限时 `patch` 为空。

Auto access 下，路径或重命名前的路径位于宿主敏感目录时返回 `400 PATH_ESCAPE`，不读取差异内容；Full access 不做此排除。只支持仓库根目录，不受执行器占用限制。

## 提交

```json
{
  "agentId": "main",
  "path": "/Projects/demo",
  "sessionId": "session_demo",
  "message": "feat(web): 支持提交改动",
  "includeUnstaged": true
}
```

`message` 去除首尾空白后不能为空，最多 10000 字符，不能包含 NUL。`includeUnstaged: true` 提交全部工作区改动及未跟踪文件（`git add -A`），false 只提交已暂存内容。

提交在真实索引的临时副本上执行：失败时不改变用户原有的暂存选择；成功后用 `git reset --mixed HEAD` 把真实暂存区同步到新提交，不改动工作区文件。提交钩子与签名照常执行，限时 120 秒。返回 `{ hash, shortHash, branch, message }`；状态需由调用方重新读取改动，避免读取失败掩盖已创建的提交。

## 推送

`remote: null` 推送到当前分支已配置的上游；传入已有远端名称时执行 `push --set-upstream <remote> HEAD:refs/heads/<branch>`。限时 300 秒，返回 `{ branch, remote, upstream }`。

Gateway 禁止终端与凭据管理器交互（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=Never`）。安装为系统服务时，进程可能无法访问用户会话中的钥匙串、凭据助手或 SSH Agent，此时推送返回认证失败提示，需要为服务进程配置可用的凭据。

## 生成提交信息

有 `sessionId` 时使用该会话的模型（未设置则继承 Agent），忽略请求中的 `modelId`；草稿可传 `modelId`，省略时使用 Agent 默认模型。均未配置返回 `404 MODEL_NOT_FOUND`。

宿主采集有界 Git 证据：完整文件列表（最多 300 行）、`diff --stat`（最多 8 KiB）以及跨目录抽样的最多 32 个文件补丁（合计 16 KiB，源码优先于锁文件和生成产物）。Auto access 下位于宿主敏感目录的文件只列出路径，不读取内容；Full access 不做此排除。证据作为不可信资料放入独立的无工具 Pi Session，使用模型最低可用思考档位，输出上限 8192 tokens，只允许一轮回答，限时 60 秒。

输出必须是 Conventional Commit：首行 `type(scope): summary`，type 限 feat、fix、refactor、perf、docs、style、test、chore、build、ci、revert，首行不超过 72 字符；正文保留最多 6 条 `- ` 列表。常见包装（代码块、“提交信息：”前缀、全角冒号、其他列表符号）会被规范化；仍不符合格式时返回 `502 MODEL_INVALID_RESPONSE`，不替换为其他文本。客户端断开会取消生成。生成结果只返回给客户端，不写入仓库。

## 互斥与失败边界

- 单文件差异、提交和推送只在仓库根目录执行，子目录或非仓库返回 `400 GIT_REPOSITORY_ROOT_REQUIRED`；改动摘要对子目录和非仓库只返回 `repository` 及空列表。
- 同一共享仓库的提交、推送与[工作树](./worktrees.md)创建、删除串行执行。
- 目录或其上下级仍有执行器（包括其他会话的任务）时返回 `409 GIT_OPERATION_BUSY`；正在删除的工作树或 Agent 目录沿用对应错误。提交期间新开始的任务不受此门禁阻止，外部 Git 与文件写入也不受应用内互斥保护。
- 存在冲突返回 `409 GIT_CONFLICTS`，无可提交内容返回 `409 GIT_NOTHING_TO_COMMIT`，分离 HEAD 或尚无提交时推送返回 `409 GIT_DETACHED_HEAD`。
- 提交、推送失败分别返回 `GIT_COMMIT_FAILED`、`GIT_PUSH_FAILED`，消息只包含按有限特征归纳的处理建议（如未配置 user.name、远端拒绝、认证失败），不回传 Git 或钩子的原始输出。
- 超时或响应丢失后先刷新改动核对实际状态，不自动重试。

## 生效与验证边界

无需新增 keiko.json 字段、环境变量或数据库结构，更新 Gateway 代码并重启后生效。本次仅完成源码与类型静态核对，并在临时仓库中核对了临时索引提交及差异所依赖的 Git 输出格式；未执行构建、应用启动或通过接口的实际提交、推送，不将这些检查表述为运行验证通过。
