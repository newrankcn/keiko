# Project 接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

Project 保存项目名称、简介、主要文件夹和附加文件夹，供普通本地 Session 固定关联。项目任务以主要文件夹为默认工作目录，全部项目文件夹进入既有资源快照，沿用工具策略与宿主敏感目录排除；不新增执行内核或项目锁，同项目内不同 Session 可以并行。

Gateway capability `projects` 表示支持本接口、会话项目归属、项目筛选及默认项目目录继承。

所有接口需要 Bearer Token；JSON 请求使用 `Content-Type: application/json`。`Project` 字段见下表，完整契约见 [Project 协议](../../../packages/protocol/src/domain/workspace.ts)。

## 字段

| 字段 | 语义 |
| --- | --- |
| `id` | 服务端生成的稳定标识 |
| `name` | 去除首尾空白后 1～100 字符 |
| `description` | 可选简介，最多 500 字符；仅管理展示，不注入系统指令 |
| `directory` | 主要文件夹，Gateway 宿主上已存在、通过资源校验的真实绝对目录 |
| `additionalDirectories` | 附加文件夹的真实绝对路径数组，缺省为空；与主要文件夹统一去重 |
| `agentId` | 可选适用 Agent；缺失表示共享，规范化为小写 |
| `createdAt` / `updatedAt` | ISO 8601 UTC 时间 |

Project 响应包含乐观锁修订令牌 `revision`（单资源响应同时输出强 `ETag`）；HTTP 更新与删除必须通过 `If-Match` 请求头携带当前 `revision`（缺失返回 `428 PRECONDITION_REQUIRED`，版本冲突返回 `409 RESOURCE_VERSION_CONFLICT`）。相同目录及父子目录可以登记为不同项目。

## 查询项目列表

| 项目 | 内容 |
| --- | --- |
| path | `/v1/projects` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `agentId` | `string` | 否 | 省略返回全部，否则返回共享及该Agent项目 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.projects` | `Project[]` | 是 | 项目列表 [Project](./schemas.md#project) |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "projects": []
  },
  "msg": "success"
}
```

data / 行为说明：`200 OK`，返回 `{ projects: Project[] }`。省略 `agentId` 返回全部项目；传入时返回共享项目与该 Agent 专属项目。

## 查询项目详情

| 项目 | 内容 |
| --- | --- |
| path | `/v1/projects/:projectId` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `projectId` | `string` | 是 | 固定项目归属；null 表示未归组 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.project` | `Project` | 是 | 项目详情 [Project](./schemas.md#project) |

data / 行为说明：`200 OK`，返回 `{ project: Project }`。

## 创建项目

| 项目 | 内容 |
| --- | --- |
| path | `/v1/projects` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 201 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| body | `name` | `string` | 是 | 显示名称或资源名称 |
| body | `description` | `string` | 否 | 说明文字 |
| body | `directory` | `string` | 是 | 主要文件夹的宿主真实绝对路径 |
| body | `additionalDirectories` | `string[]` | 否 | 附加文件夹路径列表，省略为 [] |
| body | `agentId` | `string` | 否 | 所属或目标 Agent ID，规范小写 |

完整请求结构：[CreateProjectInput](./schemas.md#createprojectinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.project` | `Project` | 是 | 新建项目 [Project](./schemas.md#project) |

data / 行为说明：`201 Created`，返回 `{ project: Project }`。

```json
{
  "name": "Keiko",
  "description": "本地 Agent 服务",
  "directory": "/Users/user/Projects/keiko",
  "additionalDirectories": ["/Users/user/Projects/my-extension"],
  "agentId": "main"
}
```

## 更新项目

| 项目 | 内容 |
| --- | --- |
| path | `/v1/projects/:projectId` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `projectId` | `string` | 是 | 固定项目归属；null 表示未归组 |
| body | `name` | `string` | 否 | 显示名称或资源名称 |
| body | `description` | `string \| null` | 否 | 说明文字 |
| body | `directory` | `string` | 否 | 主要文件夹的宿主真实绝对路径 |
| body | `additionalDirectories` | `string[]` | 否 | 替换完整附加列表，[] 清空，省略保留 |
| body | `agentId` | `string \| null` | 否 | 所属或目标 Agent ID，规范小写 |

完整请求结构：[UpdateProjectInput](./schemas.md#updateprojectinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.project` | `Project` | 是 | 更新后的项目 [Project](./schemas.md#project) |

data / 行为说明：`200 OK`，返回 `{ project: Project }`。

未知字段返回 `400 INVALID_ARGUMENTS`。`description: null` 清除简介，`agentId: null` 改为共享项目。服务端在存储准入内串行合并提交字段，同字段以最后成功提交值为准。

设置主要文件夹时同时提交新的 `directory` 和 `additionalDirectories`，将原主要文件夹放入附加列表即可保留它。只提交 `directory` 表示替换主要目录；只提交 `additionalDirectories` 不改变主要目录。附加列表按规范化真实路径去重，并移除与主要目录重复的路径。移除文件夹不删除磁盘内容，主要文件夹必须保留一个。

## 删除项目

| 项目 | 内容 |
| --- | --- |
| path | `/v1/projects/:projectId` |
| method | `DELETE` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `projectId` | `string` | 是 | 固定项目归属；null 表示未归组 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `null` | 是 | 无返回数据 |

**完整响应示例**

```json
{
  "code": 0,
  "data": null,
  "msg": "success"
}
```

data / 行为说明：`200 OK`，data 为 null。

## 管理约束

不存在的项目返回 `404 PROJECT_NOT_FOUND`；未知 Agent 返回 `404 AGENT_NOT_FOUND`。名称、简介、目录格式及存在性校验沿用现有目录规则。目录可位于任意磁盘，无需配置白名单；保存仍排除宿主敏感目录，真实内置工作区子树沿用既有例外。登记和删除项目均不创建或删除物理目录。智能体永久删除会在无跨智能体引用时清理其专属项目资料，项目文件夹及 Git 工作树继续保留；相关管理操作尚未退出时阻止智能体删除，见 [Agent 删除](./agents.md#9-预览并永久删除智能体)。

改变 `agentId` 范围前检查全部已发现的 Agent 库的 Session，含历史和冻结实体；存在关联返回 `409 PROJECT_IN_USE`，不会自动解绑或删除会话。删除项目时，归属该项目的空闲会话按既有会话删除流程移除，含历史和冻结实体；其他会话保存的独立目录路径不建立项目引用，不受删除影响。任一引用该项目的会话仍有未结束任务、执行器或待处理渠道输入时返回 `409 SESSION_BUSY`，不删除项目，也不修改已检查到的会话。读取库失败不会视为无引用。不删除物理目录或 Git 工作树。旧 Run 只显式使用过该项目目录而没有 Session 关联时，不阻止删除。

## 在项目内对话

```json
{
  "agentId": "main",
  "projectId": "project_123"
}
```

向 `POST /v1/sessions` 提交以上请求；省略 Agent 仍使用默认 Agent，不从项目推断。Session 创建后不能改绑项目或 Agent，主会话、渠道和扩展任务会话不支持项目归属。

之后向 `POST /v1/sessions/:sessionId/runs` 发送 `{ "input": "检查这个项目" }` 即使用会话当前目录。需要覆盖默认目录时，通过 Session 创建或空闲时 POST 保存 `workDirectory` 路径；选择影响后续新建和恢复执行，不改变 Session 项目归属。详见[会话接口](./sessions.md)和 [Run 接口](./runs.md)。

项目编辑无需重启。名称、简介及目录变更供后续新建和恢复执行读取；已接管执行保持本轮内存配置，同一幂等键在创建缓存有效期内的重试只返回原 Run，不重新装配。实际选中的主要目录或附加文件夹集合在准备至最终准入之间变化时返回 `409 WORKING_DIRECTORY_CHANGED`，不写入新 Run、用户消息或事件；项目名称或简介变化不会产生该冲突。

## Git 工作树

项目目录是可用 Git 工作树根目录时，可通过[工作树 API](./worktrees.md)列出、创建和预览删除关联工作树，并为普通项目会话选择工作位置。capability 为 `project-worktrees`；工作树目录与新分支由显式请求创建，不随项目登记或会话删除自动创建、清理。项目自身的主要文件夹仍是默认目录和 Git 仓库入口，选择工作树以其替换本次主要目录，附加文件夹继续可用；不会改写项目资料或会话项目归属。切换主要文件夹到其他仓库后，已有会话若选定了旧仓库工作树，需重新选择工作位置。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50301 | 404 | `AGENT_NOT_FOUND` | Agent 不存在 |
| 50403 | 404 | `PROJECT_NOT_FOUND` | 项目不存在或不适用于当前 Agent |
| 50405 | 409 | `PROJECT_IN_USE` | 改变适用范围时项目仍有关联会话 |
| 50406 | 409 | `WORKING_DIRECTORY_CHANGED` | 所选工作目录在创建期间变化 |
| 50502 | 409 | `SESSION_BUSY` | 删除项目时仍有进行中的会话 |
