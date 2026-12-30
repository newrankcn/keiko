# Gateway 与系统能力接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

本文档定义 Keiko Gateway 服务自身的健康检查、运行时元数据查询以及宿主系统原生能力的 HTTP 端点。

---

## 1. 健康检查

检查 Gateway 服务进程的基础存活与核心组件就绪状态。

| 项目 | 内容 |
| --- | --- |
| path | `/health` |
| method | `GET` |
| 鉴权 | 无需 Bearer Token；仍校验 Origin 或资源身份 |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.status` | `"ok"` | 是 | 进程可响应  |
| `data.service` | `"keiko-gateway"` | 是 | 服务标识  |
| `data.ready` | `boolean` | 是 | 当前是否 ready  |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "status": "ok",
    "service": "keiko-gateway",
    "ready": true
  },
  "msg": "success"
}
```
  ```json
  {
    "code": 0,
    "data": {
      "status": "ok",
      "service": "keiko-gateway",
      "ready": true
    },
    "msg": "success"
  }
  ```
* **字段说明**：
  * `ready` (`boolean`)：当 Gateway 处于 `ready` 状态时为 `true`；若处于 `starting`、`draining`、`stopped` 或异常时为 `false`。

`ready: true` 表示基础服务已完成监听并发布运行版本，供安装/更新协调器核验；不表示历史任务已恢复或执行完成。安装提交及恢复阶段仅开放健康、Gateway 状态查询与静态资源，普通业务接口返回 `GATEWAY_NOT_READY`；提交及恢复完成后自动开放，无需重启。此顺序已接源码，尚未运行验收。

---

## 2. 查询 Gateway 运行时状态

查询当前运行中的 Gateway 进程生命周期状态、实例标识、监听端口、数据目录与支持的能力集合。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/gateway/status` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `GatewayStatusResponse` | 是 | [GatewayStatusResponse](./schemas.md#gatewaystatusresponse) |
| `data.state` | `GatewayState` | 是 | 当前生命周期状态。 [GatewayState](./schemas.md#gatewaystate) |
| `data.dataRoot` | `string` | 是 | Gateway 使用的数据根目录。  |
| `data.homeDirectory` | `string` | 新源码返回 | Gateway 服务账号的用户主目录真实路径（`~` 展开结果），供客户端默认起点与路径展示使用。 |
| `data.capabilities` | `readonly GatewayCapability[]` | 是 | 当前服务支持的能力。 [GatewayCapability](./schemas.md#gatewaycapability) |
| `data.instanceId` | `string` | 是 | 数据目录的持久实例 ID，16 个 URL 安全随机字符；重启和迁移保持不变。 |
| `data.pid` | `number` | 是 | Gateway 进程 ID。  |
| `data.version` | `string` | 是 | Gateway 版本。  |
| `data.protocolVersion` | `number` | 是 | HTTP/SSE 协议版本。  |
| `data.host` | `string` | 是 | 实际绑定的主机。  |
| `data.port` | `number` | 是 | 实际监听端口。  |
| `data.basePath` | `string` | 新源码返回 | 实际 HTTP 挂载路径，如 `/`、`/keiko`；旧记录省略时按 `/` 处理。 |
| `data.startedAt` | `string` | 是 | 进程启动时间（ISO 8601）。  |
| `data.executable` | `string` | 是 | 启动入口路径。  |
| `data.runtimeMode` | service / desktop | 新源码返回 | 生命周期归属，历史省略按 service |
| `data.desktopOwner` | KeikoDesktopOwner | 桌面有 | launchId、appVersion、宿主与 guardian PID/启动指纹，不含凭据 |
| `data.platform` | `SandboxPlatform` | 新源码返回 | Gateway 进程运行平台（`linux` / `darwin` / `win32` / `other`），由服务端 `process.platform` 判定。 |
| `data.sandbox` | `SandboxCapabilitySummary` | 新源码返回 | 实例级本地沙盒可用性摘要（`available`、`status`、`platform`、`arch`、`reasonCode`、`message`、`effectiveLimits`、`runtime`、`checkedAt`）；其中 `runtime` 在自检通过时返回非敏感的 `pythonVersion` 与已检测到常用数据分析库名称列表 `packages`，不含宿主机路径等敏感信息，供系统设置页、智能体管理与新建会话共用。 |

data / 行为说明：`200 OK`，返回 `GatewayStatusResponse`：
  ```json
  {
    "code": 0,
    "data": {
      "instanceId": "K7m2x9_Qp4t8Vn6R",
      "pid": 48123,
      "version": "0.1.0",
      "protocolVersion": 3,
      "host": "127.0.0.1",
      "port": 16369,
      "basePath": "/",
      "state": "ready",
      "startedAt": "2026-09-14T01:00:00.000Z",
      "dataRoot": "/Users/user/.keiko",
      "executable": "/path/to/node",
      "capabilities": [
        "conversation-history",
        "runs",
        "sse",
        "approvals",
        "recovery",
        "agents",
        "message-channels"
      ]
    },
    "msg": "success"
  }
  ```
* **字段说明**：
  * `instanceId` (`string`)：数据目录的持久身份，保存在 `<dataRoot>/config/gateway-identity.json`，仅文件缺失时生成；同一次启动须结合 `pid`、`startedAt` 或进程指纹确认。参见[持久实例身份](../../configuration.md#gateway-持久实例身份)。
  * `state` (`GatewayState`)：生命周期状态，取值包含：`starting`（启动中）、`ready`（就绪可用）、`draining`（排空中，仅允许只读查询与取消）、`stopped`（已停止）、`failed`（失败）。
  * `dataRoot` (`string`)：当前 Gateway 所使用的数据根目录（默认 `~/.keiko`）。
  * `capabilities` (`string[]`)：服务支持的核心能力清单。`conversation-history` 对应[事务一致的对话快照与过程历史](./sessions.md#对话快照与历史分页)。`agents` 对应[智能体查询与选择](./agents.md)，`agent-management` 表示支持[配置详情与部分更新](./agents.md#6-查询智能体配置详情)，以及[在线新增与删除](./agents.md#8-新增智能体)，`agent-permanent-deletion` 表示支持带预览确认的同步永久删除，`jobs` 对应[共享业务操作记录与重试](./jobs.md)，`message-channels` 对应[消息渠道状态与收口](./channels.md)，`agent-memory` 对应 [Agent 文件记忆](./memory.md)，`system-settings` 对应[系统更新通道和检查更新](#7-读取系统设置)，`system-update` 对应[页面更新状态与提交](#10-页面更新状态)，`chat-attachments` 和 `sandbox-chat-attachments` 分别支持[普通与沙盒消息附件](./attachments.md)，`chat-images` 保留旧图片输入能力，`mcp-direct-catalog` 支持[筛选可原生直调的 MCP 服务](./mcp.md#查询-server-列表)，`session-plans` 对应[会话计划文档的列表、预览和下载](./plans.md)，`plan-implementation` 对应[固定方案修订的实施入口](./plans.md#实施指定修订)，`projects` 对应 [Project 管理](./projects.md)、Session 项目归属/筛选及 session 目录选择。

---

## 3. 唤起系统原生目录选择器 (Native Directory Picker)

由 Gateway 宿主借助操作系统原生能力（macOS `osascript`、Windows `PowerShell FolderBrowserDialog`、Linux `zenity/kdialog`）唤起系统的文件夹选择窗口。窗口出现在 Gateway 主机上，仅适用于具备交互式桌面的本机连接。Web 项目和会话目录选择使用下方的宿主目录浏览接口，无需服务器安装图形桌面。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/system/pick-directory` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| body | `prompt` | `string` | 否 | 窗口提示文案 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.path` | `string \| null` | 是 | 选中目录；取消为 null  |
| `data.cancelled` | `boolean` | 是 | 是否取消  |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "path": null,
    "cancelled": true
  },
  "msg": "success"
}
```

请求示例：

```json
{
  "prompt": "请选择项目所在文件夹"
}
```
  * **用户选择成功**：
    ```json
    {
      "code": 0,
      "data": {
        "path": "/Users/user/Projects/my-app",
        "cancelled": false
      },
      "msg": "success"
    }
    ```
  * **用户取消选择**：
    ```json
    {
      "code": 0,
      "data": {
        "path": null,
        "cancelled": true
      },
      "msg": "success"
    }
    ```

### 3.1 浏览 Gateway 主机目录

`GET /v1/system/directories` 需要 Bearer Token，成功返回 `200` 与普通 JSON 包络，并设置 `Cache-Control: no-store`。用于网页选择服务器已有文件夹，支持无图形界面的 Linux、容器及远程部署。

| 查询字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 否 | 已存在的宿主绝对路径，最长 8192 字符；省略使用运行 Gateway 的账号主目录 |
| `agentId` | `string` | 否 | 会话或草稿所属 Agent；省略时固定按 Auto access 校验，适用于项目表单 |
| `sessionId` | `string` | 否 | 与 `agentId` 一同提供，按已有会话权限偏好校验 |
| `permissionMode` | `"auto" \| "full"` | 否 | 与 `agentId` 一同提供，草稿偏好；省略继承 Agent，已有会话优先使用其持久化偏好 |

| data 字段 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` | 当前文件夹的真实绝对路径 |
| `parentPath` | `string \| null` | 可访问的父目录；根目录或父级受限时为 null |
| `directories` | `{ name: string, path: string }[]` | 按名称排序的直属真实文件夹，不包含文件或子项符号链接 |
| `truncated` | `boolean` | 扫描或结果达到上限，用户可输入完整路径继续浏览 |

每次最多扫描 2000 个直属条目，返回 200 个文件夹；不递归或读取文件正文。目录沿用 `WorkspaceService` 的真实路径与敏感目录校验；路径校验失败或已消失的子项跳过。当前目录无法读取返回 `PATH_FORBIDDEN`，不存在返回 `DIRECTORY_NOT_FOUND`，非法路径或策略排除返回 `INVALID_PATH` / `PATH_ESCAPE`。权限上下文须符合现有会话归属和到期规则。

Web 的“添加文件夹”和“选择工作目录”通过此接口浏览，可返回上级、跳转主目录或输入服务器绝对路径；确认后才将路径加入项目表单或保存会话，后续保存和执行继续校验当前目录。关闭弹窗、切换浏览路径或切换会话／权限上下文会取消旧请求，迟到响应不会回填。此能力已接入源码，尚未运行验收。

### 3.2 新建 Gateway 主机文件夹

`POST /v1/system/directories` 需要 Bearer Token 与 `chat:write`、`project:write`、`agent:manage` 之一（只读账号仅可浏览），成功返回 `201` 与普通 JSON 包络，并设置 `Cache-Control: no-store`。用于在已浏览到的宿主目录内新建单个文件夹，供网页选择器直接选用。

| body 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 是 | 已存在的宿主父目录绝对路径，最长 8192 字符 |
| `name` | `string` | 是 | 单个文件夹名称：不含路径分隔符与控制字符，最长 255 个字符 |
| `agentId` | `string` | 否 | 会话或草稿所属 Agent；省略时固定按 Auto access 校验，适用于项目表单 |
| `sessionId` | `string` | 否 | 与 `agentId` 一同提供，按已有会话权限偏好校验 |
| `permissionMode` | `"auto" \| "full"` | 否 | 与 `agentId` 一同提供，草稿偏好；省略继承 Agent，已有会话优先使用其持久化偏好 |

| data 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | `string` | 新建文件夹名称 |
| `path` | `string` | 新建文件夹的真实绝对路径，可直接用于继续浏览与选择 |

只创建一层，不递归、不覆盖已有条目，也不会因此授予工具权限；请求体不接受其他字段。父目录与新建目录均沿用 `WorkspaceService` 的真实路径与敏感目录排除校验：名称非法返回 `INVALID_ARGUMENTS`，父目录不存在返回 `DIRECTORY_NOT_FOUND`，目标位于敏感目录内返回 `PATH_ESCAPE`（且不会创建），同名文件或文件夹已存在返回 `FILE_ALREADY_EXISTS`，服务账号无写入权限返回 `PATH_FORBIDDEN`。此能力已接入源码，尚未运行验收。

## 4. 查询工作目录 Git 状态

| 项目 | 内容 |
| --- | --- |
| path | `/v1/system/git-status` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `sessionId` | `string` | 否 | 已有会话 ID，按该会话的权限偏好校验 |
| query | `permissionMode` | `"auto" \| "full"` | 否 | 无 sessionId 的草稿偏好；省略继承 Agent |
| query | `path` | `string` | 是 | 已存在的宿主绝对目录 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `GitStatus` | 是 | [GitStatus](./schemas.md#gitstatus) |

data / 行为说明：`200 OK`，按下表返回 Git 状态，响应禁止缓存。

`agentId` 指定用于目录授权校验的已配置 Agent，`path` 是 Gateway 宿主上的目录。提供 sessionId 时按该会话 permissionMode 优先、Agent 默认值兜底解析真实路径并校验资源边界；未创建会话的草稿可传 permissionMode，均省略时沿用 Agent 默认值。会话不存在返回 SESSION_NOT_FOUND，Agent 归属不匹配返回 INVALID_ARGUMENTS，已进入清退或到期返回 SESSION_EXPIRED。不创建目录或修改仓库。

成功返回 `200 OK`，响应禁止缓存：

| 响应 | 含义 |
| --- | --- |
| `{ "status": "branch", "branch": "main" }` | 当前分支，支持尚无提交的仓库、仓库子目录与 worktree |
| `{ "status": "detached", "commit": "a1b2c3d" }` | detached HEAD，返回短提交哈希 |
| `{ "status": "not_repository" }` | 目录不属于 Git 仓库 |
| `{ "status": "unavailable" }` | Git 不可用、命令超时或读取失败 |

参数缺失返回 `INVALID_ARGUMENTS`；未知 Agent 返回 `AGENT_NOT_FOUND`；目录不存在或越界沿用 `DIRECTORY_NOT_FOUND`、`INVALID_PATH`、`PATH_ESCAPE`。

多文件夹项目可调用 `POST /v1/system/git-status/batch` 批量查询只读状态，请求体为 `{ agentId, paths, sessionId?, permissionMode? }`（`paths` 限 1～32 个非空宿主绝对目录，按请求顺序去重），返回 `{ items: Array<{ path, status }> }`，单目录不可访问或读取失败时返回 `unavailable`，不中断其余目录。

Web（含 Desktop）切换会话时，等目标会话的目录与权限上下文就绪后再查询，不先按草稿或 Agent 默认目录查询。显式工作目录（包括 worktree）优先，其次为所属项目主目录，无项目时使用 Agent 默认目录。单目录查询一次，多目录优先批量查询；无工作目录时不发起查询。窗口恢复焦点、页面恢复可见或应用内 Git 操作后仍可刷新；已取消的请求不会覆盖新目标的结果。

`system-traces` 能力表示提供系统 Trace、复数 Run 关联及 Span/Event 有界查询；会话性能独立从模型调用事实计算，见 [Trace API](./traces.md)。

## 5. 查询文件与目录引用候选

| 项目 | 内容 |
| --- | --- |
| path | `/v1/system/file-mentions` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `sessionId` | `string` | 否 | 已有会话 ID，按该会话的权限偏好校验 |
| query | `permissionMode` | `"auto" \| "full"` | 否 | 无 sessionId 的草稿偏好；省略继承 Agent |
| query | `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| query | `query` | `string` | 否 | 最多256字符；空值列直属项，否则有界递归搜索 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `FileMentionList` | 是 | [FileMentionList](./schemas.md#filementionlist) |
| `data.directory` | `string` | 是 | 宿主真实绝对目录  |
| `data.entries` | `FileMentionEntry[]` | 是 | 业务字段 [FileMentionEntry](./schemas.md#filementionentry) |
| `data.truncated` | `boolean` | 是 | 是否达到返回预算而截断  |

data / 行为说明：`200 OK`，返回 `{ directory, entries, truncated }`，响应禁止缓存；`entries` 为 `{ name, path, relativePath, kind }[]`，示例见下方。

供消息输入区的 `@` 选择器使用。

- `agentId`：已配置 Agent 的 ID。提供 sessionId 时校验其归属并优先使用会话权限；无会话草稿使用 permissionMode，省略时继承 Agent。
- `path`：Gateway 宿主上的绝对目录，解析为真实路径并校验。可使用已选候选目录的 `path` 继续浏览。
- `query`：可选，最多 256 字符。空值列出直属文件和目录；非空时按不区分大小写的相对路径子串，在该目录下有界递归搜索，路径分隔符统一为 `/`。

成功返回 `200 OK`：

```json
{
  "code": 0,
  "data": {
    "directory": "/Users/user/Projects/my-app",
    "entries": [
      {
        "name": "src",
        "path": "/Users/user/Projects/my-app/src",
        "relativePath": "src",
        "kind": "directory"
      },
      {
        "name": "README.md",
        "path": "/Users/user/Projects/my-app/README.md",
        "relativePath": "README.md",
        "kind": "file"
      }
    ],
    "truncated": false
  },
  "msg": "success"
}
```

`directory` 为规范化后的真实目录；`path` 为条目的绝对路径，`relativePath` 使用 `/` 分隔。返回值目录在前，再按相对路径排序。接口只返回路径元数据，不读取正文、不跟随符号链接，并跳过 `.git`、`node_modules`、`dist`、`build`、`coverage`、`.next`、`.nuxt`、`.cache`、`.turbo` 目录。Auto 模式仍排除宿主敏感资源；Full 模式沿用其既有资源边界语义。

固定上限为 80 项候选、5000 个已扫描条目、200 个待扫描目录及 1500ms 搜索预算。达到上限或部分子目录不可读取时，`truncated: true`，客户端提示缩小搜索或进入子目录。无匹配返回空数组；根目录不可读取返回 `INVALID_PATH`，参数非法返回 `INVALID_ARGUMENTS`，未知 Agent 返回 `AGENT_NOT_FOUND`，目录不存在或越界沿用 `DIRECTORY_NOT_FOUND`、`INVALID_PATH`、`PATH_ESCAPE`。

客户端选中后以 `@"/absolute/path"` 将引用写入普通消息文本；目录保留末尾分隔符，空格和特殊字符使用 JSON 字符串转义。接口不创建附件或扩大授权，模型按需通过现有文件工具读取内容。

## 6. 读取本地文件预览

| 项目 | 内容 |
| --- | --- |
| path | `/v1/system/file-preview` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `sessionId` | `string` | 否 | 已有会话 ID，按该会话的权限偏好校验 |
| query | `permissionMode` | `"auto" \| "full"` | 否 | 无 sessionId 的草稿偏好；省略继承 Agent |
| query | `directory` | `string` | 是 | 工作目录绝对路径 |
| query | `path` | `string` | 是 | 绝对或相对文件路径，最多8192字符 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `FilePreview` | 是 | [FilePreview](./schemas.md#filepreview) |
| `data.path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束  |
| `data.content` | `string` | 是 | 完整正文  |
| `data.format` | `"markdown" \| "text"` | 是 | 业务字段  |

data / 行为说明：`200 OK`，返回 `{ path, content, format }`，`format` 为 `markdown` 或 `text`，响应禁止缓存，示例见下方。

- `agentId`：已配置 Agent 的 ID。已有会话提供 sessionId，按其权限偏好校验工作目录；无会话草稿使用 permissionMode，省略时继承 Agent。
- `directory`：Gateway 宿主上的绝对工作目录；Web 按会话当前目录配置解析，不读取旧 Run 的目录。
- `path`：非空文件路径，最多 8192 字符，支持绝对路径和相对于 `directory` 的路径，不接受空字节。客户端先移除链接的行号、查询和锚点部分。

成功返回 `200 OK`：

```json
{
  "code": 0,
  "data": {
    "path": "/Users/user/Projects/my-app/docs/guide.md",
    "content": "# 使用指南\n",
    "format": "markdown"
  },
  "msg": "success"
}
```

接口读取文件的当前内容，不返回工具执行时的历史快照，也不修改文件权限。仅支持不超过 512 KiB 的 UTF-8 普通文本；`.md`、`.markdown`、`.mdown` 返回 `format: "markdown"`，其他文本返回 `"text"`。读取按固定缓冲区限制分配，并在读取前后核对文件状态。解析后的文件真实路径必须位于 `directory` 内，符号链接不得逃逸；Auto 模式继续排除宿主敏感目录，Full 模式也不能越出本次指定的目录。

未知 Agent 返回 `AGENT_NOT_FOUND`，文件不存在或已移动返回 `FILE_NOT_FOUND`，文件越界返回 `PATH_ESCAPE`。不支持的文件类型、非 UTF-8、超限、读取期间变化或系统读取权限不足返回 `INVALID_PATH`，参数非法返回 `INVALID_ARGUMENTS`；工作目录自身沿用 `DIRECTORY_NOT_FOUND`、`INVALID_PATH`、`PATH_ESCAPE`。

Web 正文中的本地文件链接在右侧预览，窄屏使用右侧抽屉；支持绝对路径、相对路径和本机 `file:` 链接，`:行号`、`:行号:列号` 与 `#L行号` 定位到源码行。Markdown 默认展示排版正文，可切换源码；预览内相对文件链接按当前文件所在目录解析，范围仍限制在会话当前配置的目录。外部链接保留浏览器打开行为。刷新重新读取当前文件，关闭预览、切换文件或离开会话会取消旧请求。

## 6.1 通用文件管理器与在线编辑

能力标识：`file-manager`，全部接口位于 `/v1/file-manager/*`，与 Agent、Session 及工作区策略完全解耦，按 `root` / `roots` 目录路径寻址（支持宿主机绝对路径与 `~` / `~/...` 展开）。所有接口设置 `Cache-Control: no-store`，不设应用层特权目录或排除目录，读写边界分别由独立 RBAC 权限点 **`file_manager:read`**（读接口同时允许 `file_manager:write`）与 **`file_manager:write`** 控制，相对路径操作仍逐段拒绝符号链接穿越。

| 接口 | 方法 | 权限 | 说明 |
| --- | --- | --- | --- |
| `/v1/file-manager/tree` | `GET` | `file_manager:read` 或 `file_manager:write` | 懒加载列出单个 `root` 下可选相对 `path` 的直属子项（最多扫描 2000 项、返回 1000 项）与上级目录 `parentDirectory`；完整展示普通目录与文件，符号链接标记为 `symlink` 只读占位 |
| `/v1/file-manager/search` | `POST` | `file_manager:read` 或 `file_manager:write` | 跨 `roots`（1~32 个根目录）按空白分词 AND 匹配相对路径，支持 `limit`（1~200，默认 100）；默认跳过 `.git`、`node_modules`、`dist`、`build` 等目录；单根异常记入 `rootErrors` 不阻断其余根目录 |
| `/v1/file-manager/content` | `GET` | `file_manager:read` 或 `file_manager:write` | 有界读取 512 KiB 以内 UTF-8 普通文本，返回 `FileDocument`（含原始字节 SHA-256 `revision`）及强 `ETag` |
| `/v1/file-manager/content` | `PUT` | `file_manager:write` | 强条件头保存单个文本文件（路由 `bodyLimit` 为 2 MiB，原文上限 512 KiB）：`If-None-Match: *` 独占新建（支持 `createParents` 自动创建缺失父目录，HTTP 201）；`If-Match: "<rev>"` 按单文件当前字节哈希原子替换并保留原权限位（HTTP 200）；缺失条件头返回 `50010 PRECONDITION_REQUIRED`，内容已变返回 `50009 RESOURCE_VERSION_CONFLICT` |
| `/v1/file-manager/directories` | `POST` | `file_manager:write` | 在 `root` 下按相对路径新建目录（支持嵌套路径），目标已存在返回 `50414 FILE_ALREADY_EXISTS` |
| `/v1/file-manager/rename` | `POST` | `file_manager:write` | 重命名/移动文件或目录；`path` 为空字符串 `""` 时支持重命名或移动当前挂载的根目录本身（文件系统根除外，且不能移入自身子目录），不覆盖已有目标，兼容 macOS/Windows 纯大小写重命名 |
| `/v1/file-manager/entry` | `DELETE` | `file_manager:write` | 删除 `root` 内文件或目录；`path` 为空字符串 `""` 时支持删除当前根目录本身（文件系统根除外）；非空目录未传 `recursive=true` 返回 `50417 DIRECTORY_NOT_EMPTY`；删除已打开单文件时可选携带 `If-Match` |
| `/v1/file-manager/uploads` | `POST` | `file_manager:write` | 单文件二进制直传；按条件新建或覆盖普通文件，返回 [FileUploadResult](./schemas.md#fileuploadresult) |

上传使用查询参数 `root`、`directory`（可选）与 `path`（见 [FileUploadInput](./schemas.md#fileuploadinput)）。`directory` 是 `root` 下必须已存在的相对目录，省略或传空字符串表示根；`path` 是所选目录下的相对文件路径，只补齐该路径中缺失的子目录。正文以 `application/octet-stream` 传输原始字节，允许空文件，单文件最多 **10 MiB**（10,485,760 字节），不限制实际内容、扩展名或编码。缺少或错误的媒体类型返回 HTTP 415，超限返回 `50418 UPLOAD_TOO_LARGE`。

- `If-None-Match: *`：独占新建，成功返回 HTTP 201。重名返回 `50414 FILE_ALREADY_EXISTS`；仅当目标是可覆盖的普通文件时提供 `data.currentRevision`。
- `If-Match: "<revision>"`：按上传冲突提供的版本原子替换普通文件，成功返回 HTTP 200；旧版本或目标已消失返回 `50009 RESOURCE_VERSION_CONFLICT`，若仍是可覆盖的文件可返回新版本，客户端须重新确认。上传版本不是文本编辑的 ETag，不可互用。缺少条件头返回 `50010 PRECONDITION_REQUIRED`；不支持 `overwrite` 参数。
- 单实例最多 3 个在途上传，满额在解析正文前返回 `50419 UPLOAD_BUSY`（HTTP 503），本次未写入。每个请求从准入起最多用 10 分钟接收正文；超时终止接收并返回 HTTP 408（连接仍可返回响应时），不写磁盘。完整接收后才准备目录和暂存文件，提交前取消或失败不会发布半个文件；批次不回滚已提交文件。新建依赖目标卷支持原子无覆盖发布（硬链接），不支持时拒绝新建。
- 反向代理需允许至少 10 MiB 的请求体，接收超时由两端各自生效；代理拒绝时不一定返回 Gateway JSON 包络。

字段定义见 [schemas.md](./schemas.md#directorylisting)。

## 7. 读取系统设置

`GET /v1/system/settings`，Bearer Token 鉴权，HTTP 200，禁止缓存。返回标准包络中的 [SystemSettings](./schemas.md#systemsettings)，不访问发行源、不创建缺失偏好文件。能力 `system-settings`；未装配时返回 `51701 SYSTEM_SETTINGS_UNAVAILABLE`。

```json
{
  "code": 0,
  "data": {
    "channel": "alpha",
    "currentVersion": "0.2.0-alpha.12",
    "registry": "https://github.com/newrankcn/keiko/releases/",
    "source": "github",
    "sourceType": "oss-distribution",
    "product": "service",
    "target": "linux-x64"
  },
  "msg": "success"
}
```

新完整服务包按 `KEIKO_REGISTRY` → `KEIKO_SOURCE` → `config/update.json` 的 `source` → 已核验安装来源 → 默认 `github` 选择；桌面应用按 `config/desktop-update.json` 的 `source` → 发行声明默认源选择；通道按保存偏好、安装记录、stable 选择。普通 npm/源码返回 `sourceType: npm`，不会把 OSS 作为 npm registry 或自动转换来源。历史 SEA 返回 `legacy-oss` 及当前平台目标，检查源采用 `KEIKO_REGISTRY`、`KEIKO_SOURCE`、保存偏好 `source` 或默认 `github`，不沿用旧 `/registry/` 来源。

## 8. 保存系统设置

`PUT /v1/system/settings`，Bearer Token 鉴权，HTTP 200，禁止缓存。请求接受 `channel`、`source` 中的至少一项：

```json
{ "channel": "beta", "source": "newrankcn" }
```

`channel` 为 `stable`、`beta`、`alpha`；`source` 为官方预置源 `github` 或 `newrankcn`（普通 npm / 源码安装不允许切换 `source`），其他字段拒绝。保存即时生效，原子合并通道、预置源、当前实际源及来源类型到 `<dataRoot>/config/update.json`（桌面为 `config/desktop-update.json`）；不修改业务配置或程序安装记录，不验证远端渠道。响应为 SystemSettings。非法参数 `50002`、偏好损坏 `51702`、保存冲突 `51703`、写入失败 `51704`。

### 网络访问设置

`GET /v1/system/gateway-access` 和 `PUT /v1/system/gateway-access` 需要 Bearer Token 与 `system:manage`。写入额外要求管理员身份（包括现有实例 Gateway Token 管理员）。响应 HTTP 200，禁止缓存，带强 `ETag`；标准包络中 `data` 为：

| 字段 | 说明 |
| --- | --- |
| `revision` | `keiko.json` 的当前修订，供 `If-Match` 使用 |
| `managed` | 是否由 `AppConfig.gateway` 接管；为 `true` 时只读 |
| `saved` | 已保存 `publicUrl`（可为 `null`）、下次启动的 `basePath` 与显式 `explicitBasePath`（未配置为 `null`） |
| `effective` | 进程当前使用的 `publicUrl`、`basePath`，实际绑定 `host` 和监听 `port` |
| `restartRequired` | 未被宿主接管且对外地址或挂载路径与启动快照不一致 |

PUT 请求体只能是 `{ "publicUrl": "https://tools.example.com/keiko" }` 或 `{ "publicUrl": null }`（清空），必须带 `If-Match`。写入只原子合并此字段到 `<dataRoot>/keiko.json`，不检测地址可达性、不重启 Gateway；清空后回到显式路径或 `/`。非法参数返回 HTTP 400 `INVALID_ARGUMENTS`，无权限或托管返回 403 `PERMISSION_DENIED`，缺少修订返回 428 `PRECONDITION_REQUIRED`，冲突返回 409 `CONFIG_REVISION_CONFLICT`。部署与生效规则见 [Gateway 访问配置](../../configuration.md#gateway-监听与远程访问)。

## 9. 手动检查更新

`POST /v1/system/updates/check`，Bearer Token 鉴权，无请求正文，HTTP 200，禁止缓存。通道、源、当前版本和目标来自服务端。返回 [KeikoUpdateCheckResult](./schemas.md#keikoupdatecheckresult)，继承 SystemSettings：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `latestVersion` | string | 本目标可取得的版本；手动 npm 管理时等于 currentVersion，不能解释为查到了 npm 最新版本 |
| `status` | update_available / up_to_date / current_ahead / manual_update | 可升级、相同、本地更高或由用户手动管理 |
| `checkedAt` | string | ISO 8601 UTC 检查时间 |
| `candidate` | KeikoSelectedDistribution | 新 OSS 完整包结果包含固定的完整候选；旧 SEA 与普通 npm 省略 |
| `reason` | string，可选 | 手动管理等情况的说明 |
| `publishedAt` | string，可选 | 只有发行源提供真实合法时间才返回，不以构建时间代替 |
| `releaseNotes` | KeikoRelease，可选 | 与目标版本及通道匹配的纯文本发布说明 |

新服务检查读取 `<target>/channels/<channel>.json` 的 service 节点，再按其路径和 SHA-256 取得平台统一版本清单 `<target>/<serviceVersion>/manifest.json`，完整包位于同目录；桌面读取同一渠道文件的 desktop 节点及对应版本清单。渠道和统一清单使用 schemaVersion 2，分别包含 service / desktop 节点。candidate 仍包含 source、channel、manifestPath、manifestSha256 及所选产品条目的 manifest（格式 1）；manifestSha256 绑定整个统一清单文件，manifest 固定产品、目标、版本、包路径/大小/摘要、源码/依赖快照和 Node/rg 身份。缺少产品/目标、协议不兼容或清单发生变化时失败，不选择其他架构或另一产品。历史 SEA 读取同一新版服务渠道及清单，返回真实 latestVersion、可选说明和 `manual_update`，reason 提示手动换装；不返回 candidate，也不将完整包交给旧安装器。普通 npm 不发 OSS 查询，不生成可执行候选。

检查整体限时 15 秒，客户端断开取消；不下载完整包、不安装、不打开业务库或保存检查结果。OSS 检查只使用显式 `KEIKO_REGISTRY_AUTH`，不读取 npm 认证；HTTPS 认证按真实请求 URL 匹配，不向无关重定向目标转发认证。无效版本 `51711`、清单/元数据 `51712`、源 `51713`、超时 `51714`；远端鉴权失败返回 HTTP 502，不能误判为 Gateway Token 失效。

## 10. 页面更新状态

`GET /v1/system/updates/status`，Bearer Token 鉴权，HTTP 200，禁止缓存。返回 [KeikoUpdateStatus](./schemas.md#keikoupdatestatus)：supported、可选 reason、active、最近 operation 与可选 `activeWork`（当前可自动恢复会话、等待审批/提问会话、在途副作用工具、排队输入及阻断性删除任务摘要）。查询不访问更新源，但会核对进程与独立任务、标记中断并清理已退出任务的执行环境。

新完整服务包页面执行要求相同数据根、可核验安装账号与实际运行服务及可用独立任务设施。Linux user/system 作用域来自真实 unit；系统服务的 User 须与原安装账号一致，并具备已有非交互 sudo 授权，root Gateway 不开放此入口。当前命令策略在状态检查时核对，候选切换与恢复策略在停机前核对，实际操作使用 sudo -n，不收集口令。无用户 bus 时可创建以原账号运行的一次性系统任务，任务作用域落盘后用于后续查询。历史 SEA、普通 npm、来源不明、权限不足或任务设施不可用时返回 supported=false 或在受理操作中记录明确失败；预检后权限失效也不得伪造更新成功。历史 SEA 只查新版信息，reason 提示手动换装。桌面应用读取发行声明的 desktop 渠道，按 appVersion 比较并展示随附 serviceVersion；实际托管实例、原账号安装位置可核验且可写、任务设施可用时，可将完整应用候选交给独立更新事务。macOS 替换完整 APP，Windows 使用原安装根的完整 EXE，不把服务候选当作应用候选。

桌面失败/中断时保留操作目录的 resume.sh / resume.ps1 及完整执行副本；未提交事务继续关闭业务准入，active 可表示等待恢复，并不表示协调器仍存活。页面分别呈现等待恢复与实际运行中；成功后按应用版本及随附服务版本共同核验再刷新。以上已接源码，尚未运行验收。

operation.progress 记录实际进入阶段与开始时间，不推算下载量或整体百分比。active 包括终态已写但工作进程仍存活的收尾阶段；未知 spawn、进程身份或残留记录保持阻塞，记录无效返回 `51717`。新候选启动至事务提交期间同样保持维护门禁，健康探针可以先到 ready。

## 11. 提交页面更新

`POST /v1/system/updates/apply`，Bearer Token 鉴权，提供有效的 1–128 位 Idempotency-Key。接受后 HTTP 202 返回 KeikoUpdateStatus；相同最近幂等键返回原操作。

| 请求字段 | 类型 | 说明 |
| --- | --- | --- |
| `targetVersion` | string | 已查看的完整目标版本 |
| `channel` | string | 同次检查通道 |
| `registry` | string | 同次检查无凭据源，只核对，不覆盖服务端来源 |
| `candidate` | KeikoSelectedDistribution | 必须原样提交同次检查的完整候选；旧 SEA 不支持提交页面更新 |

其他字段、空请求、部分快照或额外执行命令均拒绝。服务端先关闭写入准入并核对无破坏性删除任务或未完成渠道入站操作，再从当前可信源重新检查；版本、渠道、源或完整候选变化及非升级目标返回 `51719 KEIKO_UPDATE_TARGET_CHANGED`。请求里的路径/地址不会直接执行或下载，只将重新取得并核对一致的服务端候选保存到 operation；操作登记后立即触发安全检查点软排空，利用独立更新器下载与校验窗口收敛活跃会话。

接受后复制当前完整运行环境，在独立系统任务中执行安装事务；候选不再按渠道重选，Gateway 停止不终止执行器。只有完整包全部核验后才停旧服务，保留运行、自启和注册状态；若更新未触发停机即失败退出，门禁解除时自动回退软排空并原地恢复被挂起会话。候选未运行前可恢复旧定义，可能开过业务库后不自动降级。异常记录供原账号在终端执行 keiko update 恢复同候选，不删除锁强行重试。HTTP 断开不取消已接受操作。

存在正在执行的破坏性删除任务（`agent.delete` / `session.delete`）、未完成的渠道入站操作或其他进行中的更新操作时返回 `51715`；普通进行中会话、等待审批/提问会话与排队输入不再阻断更新（将在重启后自动恢复）；不支持的安装返回 `51716`。客户端只有在操作成功、工作进程退出及实际运行版本相符后确认成功，不能仅凭断连或 ready 推断。

## 12. 重启服务

`GET /v1/system/restart` 与 `POST /v1/system/restart` 均要求 `system:manage`，响应禁止缓存。页面只重启当前已核实归属的受管服务，复用 `keiko gateway restart` 的平台管理路径，不更新程序。

- **GET** 返回 `supported`、可选 `reason`（不支持）或 `blockedReason`（暂不可用）、最近的 `operation`（没有则为 `null`），以及可选的在途工作 `activeWork`、待恢复摘要 `pendingRestore` 和可提交的 `confirmation`。`GET /v1/system/restart?key=<Idempotency-Key>` 只查匹配的 `operation`，没有则返回 `null`。
- **POST** 传有效的 1–128 位 `Idempotency-Key`，请求体原样提交 `confirmation`：`source` 为确认时的 `{ instanceId, pid, startedAt }`；`restoreRevision` 为待恢复记录的修订（没有则为 `null`）；`previousOperationId` 为最近一次操作 ID（没有则为 `null`）。这些字段只作前置条件，不指定目标。接受后返回 HTTP 202 和 `operation`，应答结束或断开后由独立系统任务执行。相同的最近请求键及快照只返回原操作。
- `operation` 包含 `id`、`idempotencyKey`、`source`、`startedAt` 和 `state`。`running` 表示已受理；`succeeded` 附带已验证的 `replacement` 进程身份；`failed` 或 `unconfirmed` 附带可公开的原因。客户端仅在读到匹配的成功结果且已认证的新服务就绪时确认重启；应答丢失只查询，不自动重发。

无法核实归属或权限不足返回 `50213 GATEWAY_RESTART_UNAVAILABLE`；已有维护、删除或在途渠道入站事务返回 `50214 GATEWAY_RESTART_BUSY`；确认快照变化返回 `50215 GATEWAY_RESTART_CHANGED`，须重新查看影响。待恢复的备份仍按原有启动流程生效。诊断位于数据根的 `runtime/restart-runner/<operationId>/restart.log`。

## 13. 重新执行本地沙盒隔离自检

`POST /v1/system/sandbox/probe` 要求 Bearer Token 与 `system:manage` 权限，不接受额外请求参数（允许空体或 `{}`），HTTP 200，响应禁止缓存（`Cache-Control: no-store`）。

- 触发服务端重新按配置或 `PATH` / 标准系统目录发现 `bwrap` 与 `python3`，执行一次无业务数据的受限隔离探针，并热刷新 `/v1/gateway/status` 中缓存的 `sandbox` 摘要；多个并发请求会自动串行合并为单次探测。
- 运维在 Linux 宿主机补装 `bubblewrap`、`python3`、预装分析库或放开非特权 userns 权限后，可直接通过此接口或页面「重新自检」按钮免重启生效；不修改 `keiko.json`。
- 非 Linux 平台或 `sandbox.enabled === false` 显式关闭时零探针直接返回当前摘要；请求体包含多余字段返回 `50002 INVALID_ARGUMENTS`。

**响应示例**

```json
{
  "code": 0,
  "data": {
    "sandbox": {
      "available": true,
      "status": "available",
      "platform": "linux",
      "arch": "x64",
      "runtime": {
        "pythonVersion": "3.12.3",
        "packages": ["numpy", "pandas", "matplotlib"]
      },
      "effectiveLimits": {
        "maxConcurrentExecutions": 4,
        "maxResidentInterpreters": 8,
        "scriptTimeoutMs": 120000,
        "idleTtlMs": 1200000,
        "maxLifetimeMs": 7200000,
        "addressSpaceBytes": 4294967296,
        "workTmpfsBytes": 268435456,
        "outputsTmpfsBytes": 268435456,
        "tmpTmpfsBytes": 67108864,
        "mcpFileDeliveryThresholdBytes": 16384
      },
      "checkedAt": "2026-12-29T09:00:00.000Z"
    }
  },
  "msg": "success"
}
```

`effectiveLimits.mcpFileDeliveryThresholdBytes` 仅为旧客户端保留，不再参与 MCP 转存判定。新版按本次 Run 的工具输出预算判定。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50301 | 404 | `AGENT_NOT_FOUND` | Agent 不存在 |
| 50407 | 400 | `INVALID_PATH` | 路径不合法或不可读取 |
| 50408 | 400 | `PATH_ESCAPE` | 路径超出授权范围 |
| 50409 | 404 | `DIRECTORY_NOT_FOUND` | 目录不存在 |
| 50410 | 404 | `FILE_NOT_FOUND` | 文件不存在 |
| 50414 | 409 | `FILE_ALREADY_EXISTS` | 目标文件或目录已存在 |
| 50415 | 413 | `FILE_TOO_LARGE` | 文件超过 512 KiB 读写限制 |
| 50416 | 415 | `FILE_NOT_TEXT` | 文件不是可编辑的 UTF-8 文本 |
| 50417 | 409 | `DIRECTORY_NOT_EMPTY` | 目录非空，请确认后递归删除 |
| 50418 | 413 | `UPLOAD_TOO_LARGE` | 上传文件超过 10 MiB 大小限制 |
| 50419 | 503 | `UPLOAD_BUSY` | 文件上传繁忙，本次未写入 |
| 50009 | 409 | `RESOURCE_VERSION_CONFLICT` | 单文件修订冲突，请刷新后合并 |
| 50010 | 428 | `PRECONDITION_REQUIRED` | 缺少 If-Match 或 If-None-Match 版本前置条件 |
