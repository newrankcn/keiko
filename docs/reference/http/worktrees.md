# Git 工作树接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

所有接口使用 Gateway Bearer Token，JSON 请求使用 `Content-Type: application/json`，响应沿用 `{ code, data, msg }`。capability `project-worktrees` 表示支持本接口和项目会话的工作树选择。契约集中在 [worktree.ts](../../../packages/protocol/src/domain/worktree.ts)。

工作树归属由 Git 的共享仓库与 `worktree list --porcelain -z` 确认，不另建工作树表。项目目录必须是非裸仓库的工作树根目录；仓库子目录、不含提交的新仓库或不可用 Git 无法创建工作树。默认目标位于 `<dataRoot>/worktrees/<项目名-8位ID>/<分支名-8位随机ID>`，列表只给出建议路径，不创建目录。

## 接口

| 方法 | 路径 | 输入 | data / 成功状态 |
| --- | --- | --- | --- |
| GET | `/v1/projects/:projectId/worktrees` | 无 | `ProjectWorktrees` / 200 |
| POST | `/v1/projects/:projectId/worktrees` | `CreateProjectWorktreeInput` | `{ worktree: GitWorktree }` / 201 |
| POST | `/v1/projects/:projectId/worktrees/removal-preview` | `{ path: string }` | `{ preview: WorktreeRemovalPreview }` / 200 |
| DELETE | `/v1/projects/:projectId/worktrees` | `RemoveProjectWorktreeInput` | `null` / 200 |

读取列表返回：

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `supported` | boolean | 项目是否为可用 Git 工作树根目录 |
| `reason` | string 或 null | 不支持时的可读原因 |
| `suggestedPath` | string | 本次生成的建议绝对路径，不预留目录 |
| `worktrees` | GitWorktree[] | 包括失效条目，便于通过 Git 修复 |

`GitWorktree` 包含 `path`、可空 `branch`、`head`、`isMain`、`detached`、`locked`、`prunable`、`available`。路径按真实路径解析；不可用或可清理条目不能被选为会话目录。

## 创建

```json
{
  "branch": "feature/my-task",
  "startPoint": "HEAD",
  "worktreePath": "/Projects/demo",
  "targetPath": "/Projects/demo-feature"
}
```

`branch` 必填，为合法的新分支名称，最多 256 字符。`startPoint` 可省略，默认为 HEAD；先解析为确定提交再创建。`worktreePath` 可省略，表示解析 HEAD 等引用时使用项目所属仓库的哪个已登记工作树；省略使用项目目录。`targetPath` 可省略，服务端自动生成独立目录。

自定义目标须是绝对路径、新目录或空目录，不能为符号链接，不能覆盖或嵌套当前仓库工作树、已登记项目、Agent 默认目录或宿主敏感目录。默认工作树采用与 Meerkat 一致的独立存储根，与 workspace 目录并列。当前 Auto access 仅为所选目录生成资源排除例外，配置、凭据、数据库和其他工作树仍不因此获得自动访问权；Full access 沿用自身权限语义。整个工作树存储根不能作为单个工作树。Git 调用不经过 Shell，禁止交互，单次限时 30 秒、输出上限 8 MiB。相同共享仓库的应用内创建与删除串行。

创建失败不会强制删除目录、分支或已有文件。Git 和 SQLite 不存在跨介质事务；超时或响应丢失后先刷新列表检查实际状态，不自动重试。创建成功不自动绑定会话，由用户显式选择。

## 会话工作位置

创建普通项目会话可传 `workDirectory`：

```json
{
  "agentId": "main",
  "projectId": "project_demo",
  "workDirectory": "/Projects/demo-feature"
}
```

也可对空闲普通项目会话调用 `POST /v1/sessions/:sessionId`：

```json
{ "workDirectory": "/Projects/demo-feature" }
```

传 null 恢复继承所属项目或 Agent 默认目录。普通本地及当前主会话都可保存任意已有目录路径，工作树菜单只是目录选择快捷入口；渠道会话不能修改。存在未结束 Run、准备中的请求、尚未退出的执行器或待处理输入时返回 `409 SESSION_BUSY`。标题和目录字段可单独提交，不覆盖未提交字段。

`Session.workDirectory` 非空时优先使用该路径，否则使用所属 `Project.directory`；无项目归属时使用 Agent 默认目录。不再保存目录来源或 Git 元数据。工作树列表、创建及删除通过 Git 命令核对登记和仓库身份；执行时统一校验真实目录和资源策略，目录失效时失败，不回退。准备与最终准入之间会话路径或实际使用的项目目录变化返回 `409 WORKING_DIRECTORY_CHANGED`。

会话选择保存在 Agent SQLite `sessions.work_directory`，刷新页面和重启后保留。路径偏好保存在 Session，实际目录仅驻留本次执行内存；恢复重新解析当前会话、项目或 Agent 目录，原审批仅覆盖原目标，同幂等键重试只返回原 Run；工作树切换不改变项目归属或撤销历史上下文。删除 Session 不自动删除工作树。

Web 在项目草稿、新建会话和现有项目会话提供“工作位置”菜单。输入区底栏按项目／目录、工作位置、实际 Git 分支排列；菜单包含“本地”“新建工作树”、已登记工作树和“管理工作树”，当前选择显示勾选。新建与管理分别打开对应弹窗，创建成功后进入管理列表，由用户显式选择。选择后直接保存目录路径；文件引用、技能预览与分支状态使用所选目录。菜单支持方向键、Home／End、Escape、点击外部关闭，并根据视口空间调整展开方向。

## 删除

先预览，再将预览中的 revision 原样提交：

```json
{
  "path": "/Projects/demo-feature",
  "revision": "64位小写SHA-256",
  "confirmIgnoredFiles": false
}
```

预览包含 `worktree`、`blockers`、引用该目录的 `sessions`（sessionId/title）、前 20 个 `ignoredPaths`、忽略项总数 `ignoredCount` 和 `revision`。忽略项按 Git 顶层条目统计，目录后代元数据也参与修订计算，最多检查 100000 项，不读取正文或跟随符号链接。

以下状态阻止删除：主工作树、锁定、失效登记、包含其他工作树、已登记项目／Agent 默认目录、宿主运行数据、会话引用（覆盖全部已发现的 Agent 及历史实体）、活动任务、尚未退出的执行器、进行中的工作树管理操作、未提交或未跟踪文件、冲突、子模块，以及无法完整读取本地状态。存在忽略文件时还须 `confirmIgnoredFiles: true`。

删除先关闭目录的新引用，再重新预览并核对 revision。状态改变必须重新查看预览。仅执行 `git worktree remove`，不使用 force，不递归强制清理，不删除 Git 分支。外部 Git、文件系统写入和符号链接替换不受应用内互斥保护；Git 最终检查失败时保留现场，不承诺与外部操作原子化。

## 生效与验证边界

无需新增 keiko.json 字段或环境变量。默认路径调整只影响之后新建工作树的建议位置，不自动搬移已有 Git 登记目录或改写 Session 中已保存的目录选择。Session 在 `work_directory` 中保存单一目录路径，规则见[配置参考](../../configuration.md)。会话创建、更新及响应统一使用 `workDirectory`；工作树创建接口的来源参数仍为 `worktreePath`。

本次仅完成源码与类型静态核对，未执行构建、应用启动、Git 工作树操作或数据库升级；不将这些检查表述为运行验证通过。不存在的项目沿用 `404 PROJECT_NOT_FOUND`，非法路径、分支、Git 状态和删除修订沿用 `400 INVALID_ARGUMENTS`。
