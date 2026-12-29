# Agent 智能体接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

一个 Gateway 可以装配多个独立 Agent，例如 `main`、`a2`。每个 Agent 使用自己的档案提示词、模型 ID、运行限额、执行模式（`executionMode`: `"host"` 或 `"sandbox"`）、可配置工具能力组（`toolCapabilities`: `mcp` / `memoryRead` / `memoryWrite` / `todo` / `question`）和默认工作目录（仅 `host` 模式自动创建 `<dataRoot>/workspace/<规范小写 agentId>`）。`AgentSummary` / `AgentConfigurationView` 同时返回运行时投影字段 `executionModeAvailable` 与 `executionModeUnavailableReason`（不参与配置修订号计算）。创建或切换至 `sandbox` 时服务端强制校验 Linux 沙盒自检能力；迁移到非 Linux 平台的既有沙盒配置原样保留并标记不可用，编辑名称、模型、工具等其他字段不重置 `executionMode`。创建 Session 时自动继承目标 Agent 的 `executionMode`，后续 Run 始终受该不可变绑定约束。

## 1. 查询可用智能体

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents` |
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
| `data` | `AgentListResponse` | 是 | [AgentListResponse](./schemas.md#agentlistresponse) |
| `data.defaultAgentId` | `string` | 是 | 业务字段  |
| `data.agents` | `AgentSummary[]` | 是 | 业务字段 [AgentSummary](./schemas.md#agentsummary) |

data / 行为说明：`200 OK`，返回 `AgentListResponse`：

```json
{
  "code": 0,
  "data": {
    "defaultAgentId": "main",
    "agents": [
      {
        "id": "main",
        "name": "主智能体",
        "modelId": "openai/model-a",
        "workspace": "/Users/user/.keiko/workspace/main",
        "accessMode": "auto"
      },
      {
        "id": "a2",
        "name": "代码助手",
        "modelId": "openai/model-a",
        "workspace": "/Users/user/.keiko/workspace/a2",
        "accessMode": "full"
      }
    ]
  },
  "msg": "success"
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `defaultAgentId` | `string` | 新会话未指定目标时使用的 Agent，属于返回列表 |
| `agents` | `AgentSummary[]` | 当前实例已装配的 Agent 列表，包含在线新增的 Agent |
| `agents[].id` | `string` | 规范小写稳定标识，例如 `a2`；输入大小写不敏感，不包含 `agent:` 前缀 |
| `agents[].name` | `string`，可选 | 显示名称；未配置时客户端展示 id |
| `agents[].modelId` | `string` | 模型 ID，Provider 模型格式为 `providerId/modelId`，可被多个 Agent 共享；空字符串表示尚未绑定，不阻止 Gateway 启动 |
| `agents[].workspace` | `string`，可选 | 新 Run 默认继承的宿主绝对目录，包含 Gateway 自动创建的目录；显式配置中的 `~` 已展开，存在性与授权仍在创建 Run 时校验。保留协议可选性，Gateway 装配后会提供此值 |
| `agents[].accessMode` | `"auto" | "full"` | 当前 Agent 访问模式；省略时为 `auto`。每次接管按当前会话偏好或此默认值计算，并保存权限审计事实。 |

此接口只返回选路摘要，不返回系统提示词、`soul.md`、`agents.md`、本地配置路径、运行限额或模型凭据。Gateway 状态中的 `agents` capability 表示支持此接口及多 Agent 会话路由。

## 2. 选择 Agent 创建会话

向 `POST /v1/sessions` 发送：

```json
{ "agentId": "a2" }
```

也可以通过稳定 SessionKey 的 `agent:a2:...` 前缀指定。两者同时提供时，新会话要求一致；未知 Agent 返回 `404 AGENT_NOT_FOUND`。创建会话不要求选择项目，目录路径通过 Session 创建或空闲时 POST 保存，每次新建或恢复执行重新解析。完整路由规则见 [Session 接口](./sessions.md)。

Desktop / Web 的“设置 → 智能体管理”（`/settings/agents`）展示智能体列表、默认智能体标记和默认工作目录，支持按名称、ID、模型或目录搜索。列表顶部“+”通过第 8 节接口新增智能体，详情顶部“编辑资料”通过第 6、7 节接口加载并修改名称和默认目录，仅提交改变的字段；默认工作约定通过第 10 节接口单独编辑；第 4、5 节接口继续分别保存默认模型和访问模式，模型仅可选择已启用提供商下已启用的配置。详情顶部的删除按钮打开确认框，通过第 9 节预览并永久删除智能体及专属数据；默认智能体禁用删除，忙碌与共享资源冲突由服务端核验并展示原因。增删改成功后同步共享列表，新增或编辑后选中保存的智能体，后台刷新不重置表单输入。加载或保存失败会展示原因，保存失败保留草稿，宿主管理字段或名单不能通过页面覆盖。

HTTP 支持第 8、9 节的在线创建和删除；既有 Agent 的四项配置可通过第 6、7 节统一读取和更新，模型分配见第 4 节，访问模式修改见第 5 节。手工修改结构化启动配置后重启生效；通过管理接口保存的配置，以及 Agent 目录中的 USER、IDENTITY、SOUL、AGENTS，则从后续新 Run 生效，无需重启。文件记忆另有 [管理接口](./memory.md)，不通过 Agent 摘要返回正文；配置示例见 [Gateway 安装与服务管理](../../gateway-installation.md#多智能体配置)。

## 3. 查询 Skill 目录

`GET /v1/agents/:agentId/skills` 返回该 Agent 在默认工作目录下可见的 Skill 摘要。接口只做查询预览，不创建 Run 或 Bundle。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/skills` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `path` | `string` | 否 | 省略使用Agent目录；空字符串不使用目录 |
| query | `sessionId` | `string` | 否 | 使用该会话的权限偏好，必须属于路径中的 Agent |
| query | `permissionMode` | `"auto" \| "full"` | 否 | 无 sessionId 的草稿权限选择；省略继承 Agent |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `SkillListResponse` | 是 | [SkillListResponse](./schemas.md#skilllistresponse) |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.directorySelection` | `"agent" \| "current"` | 是 | 业务字段  |
| `data.skills` | `readonly SkillSummary[]` | 是 | 业务字段 [SkillSummary](./schemas.md#skillsummary) |
| `data.diagnostics` | `readonly SkillDiagnostic[]` | 是 | 业务字段 [SkillDiagnostic](./schemas.md#skilldiagnostic) |

data / 行为说明：`200 OK`，返回 `{ agentId, directorySelection, skills, diagnostics }`，示例见下方。`skills` 每项为 `name`、`description`、`source`、`explicitOnly`；诊断结构见 [Skill 协议](../../../packages/protocol/src/domain/skill.ts)。

可选查询参数 `path` 指定本次预览的宿主绝对目录，并按该 Agent 的访问模式校验真实路径和资源边界；`path=` 表示不使用工作目录。省略时沿用 Agent 默认目录，响应 `directorySelection` 为 `agent`；显式传入时为 `current`。Desktop 加号菜单使用当前选择的项目、工作区或文件夹目录查询，避免展示其他目录的技能。

```json
{
  "code": 0,
  "data": {
    "agentId": "main",
    "directorySelection": "agent",
    "skills": [
      {
        "name": "code-review",
        "description": "检查代码变更的正确性与兼容性",
        "source": "workspace",
        "explicitOnly": false
      }
    ],
    "diagnostics": []
  },
  "msg": "success"
}
```

来源 `source` 为 `agent`、`workspace`、`user` 或 `builtin`，按此顺序选择同名条目；内置 `keiko-guide` 以 `builtin` 来源提供，允许同名自定义覆盖。

接口不返回 Skill 正文、资产、源绝对路径或 Bundle 路径。Session 显式选择其他目录时，每次执行在实际目录下重新发现 Skill；查询结果不能代替执行时的装配与授权。

Web 加号菜单按“技能 / MCP”分组展示与搜索能力摘要。选择后在光标处插入行内标签，只改草稿，不立即执行工具。一次发送可显式选择多项技能，目录解析及 Bundle 校验以执行时的配置为准；MCP 标签生成使用提示，不改变连接状态、工具权限或审批。

## 4. 分配模型

将已经配置并启用的 `modelId` 分配给 Agent。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/model` |
| method | `PUT` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.agent` | `AgentSummary` | 是 | 更新后的 Agent 摘要 [AgentSummary](./schemas.md#agentsummary) |

data / 行为说明：`200 OK`，返回 `{ agent: AgentSummary }`，字段沿用查询智能体的摘要结构。未知 Agent 或模型返回 `404 AGENT_NOT_FOUND` / `MODEL_NOT_FOUND`；宿主管理绑定返回 `409 MODEL_BINDING_MANAGED_EXTERNALLY`。

该操作不创建或删除 Agent，也不改变现有 Session 的 Agent 绑定。后续新 Run 使用新的模型；由宿主 `AppConfig` 显式托管的 Agent 模型不能通过此接口覆盖。

## 5. 修改访问模式

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/access-mode` |
| method | `PUT` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `accessMode` | `"auto" \| "full"` | 是 | 按字段值指定目标 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.agent` | `AgentSummary` | 是 | 更新后的 Agent 摘要 [AgentSummary](./schemas.md#agentsummary) |

data / 行为说明：`200 OK`，返回 `{ agent: AgentSummary }`。

```json
{ "accessMode": "full" }
```

成功返回 `200` 和 `{ "agent": AgentSummary }`。先原子保存对应 `agents[].accessMode`，再更新运行时；未配置 agents 的单 Agent 部署补充仅含 id/accessMode 的声明，其余配置继续继承默认值。保存失败时保持运行时原模式。

该设置是同一 Agent 的默认权限，未设置会话 permissionMode 的会话在后续新 Run 使用新模式；会话显式偏好优先。准备中的任务和首次执行沿用创建时固定的策略，已接管的执行保持本轮策略；后续恢复接管按当前会话 permissionMode 优先、Agent 默认值兜底重新判定，并沿用已有策略变更事件与审批规则。工具的显式 deny、已完成结果和未知副作用的不可重放约束继续有效。

错误：`400 INVALID_ARGUMENTS`（缺失、非法值或未知字段）、`404 AGENT_NOT_FOUND`、`409 AGENT_ACCESS_MODE_MANAGED_EXTERNALLY`（由宿主 AppConfig.agents / AppConfig.agentConfig.accessMode 托管，或未装配更新能力）。Desktop 保存期间禁止重复切换与提交任务，失败时保留原选择。

## 6. 查询智能体配置详情

`GET /v1/agents/:agentId` 使用 Bearer Token 鉴权，成功返回 `200` 和 `{ agent: AgentConfigurationView }`（位于统一响应的 `data` 中）。Gateway 的 `agent-management` capability 表示支持配置详情、更新及第 8、9 节的增删接口。响应使用 `Cache-Control: no-store`。

| 项目 | 内容 |
| --- | --- |
| path / method | `/v1/agents/:agentId` / `GET` |
| 鉴权 / 成功 HTTP 状态 | Bearer Token / 200 |
| request body/params | 无请求体；路径参数见下表 |
| response body | `{ code: 0, data: { agent }, msg: "success" }` |

| 位置 | 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | string | 是 | 大小写不敏感的既有 Agent ID，须 URL 编码 |

| 响应字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功为 0，失败见错误码字典 |
| `msg` | string | 是 | 成功为 success |
| `data.agent` | [AgentConfigurationView](./schemas.md#agentconfigurationview) | 是 | 有效结构化配置，字段与 AgentSummary 一致 |

```json
{
  "code": 0,
  "data": {
    "agent": {
      "id": "main",
      "name": "代码助手",
      "modelId": "openai/model-a",
      "workspace": "/Users/user/projects/example",
      "accessMode": "auto"
    }
  },
  "msg": "success"
}
```

详情字段与第 1 节的 Agent 摘要一致，不包含 Pi 原生基础提示词、档案、记忆或时间等装配内容。工作目录返回展开 `~` 后的绝对路径。未知 Agent 返回 `404 AGENT_NOT_FOUND`。

## 7. 部分更新智能体配置

`POST /v1/agents/:agentId` 使用 Bearer Token 鉴权和 JSON 请求体，至少提交下表一项。省略项保持不变，不接受 `null`、未知字段或修改稳定 ID。

| 项目 | 内容 |
| --- | --- |
| path / method | `/v1/agents/:agentId` / `POST` |
| 鉴权 / 成功 HTTP 状态 | Bearer Token / 200 |
| request body/params | 路径 agentId 同第 6 节；Content-Type 为 application/json；正文见下表 |
| response body | `{ code: 0, data: { agent }, msg: "success" }`；字段及完整响应同第 6 节 |

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `name` | string | 非空，保存时去除首尾空白；只修改界面显示名，不编辑 IDENTITY.md |
| `modelId` | string | 已启用供应商下已启用模型的复合 ID |
| `workspace` | string | 绝对路径、`~` 或 `~/...`；不允许 NUL，不自动创建目录，存在性与授权在创建 Run 时校验 |
| `accessMode` | `"auto" \| "full"` | Agent 默认权限；会话显式 permissionMode 优先，恢复接管规则沿用第 5 节 |

```json
{
  "name": "代码助手",
  "modelId": "openai/model-a",
  "workspace": "~/projects/example",
  "accessMode": "auto"
}
```

全部字段校验通过后，一次原子保存到 `keiko.json` 的对应 `agents[]`，再更新共享运行时对象；保存失败不会更新运行时。未声明 agents 的单 Agent 部署补充仅含 id 和本次提交字段的声明，其余字段继续继承默认值。成功返回 `200`、`Cache-Control: no-store` 和 `{ agent: AgentConfigurationView }`，字段同第 6 节。

显示名称立即在后续查询中可见；模型与默认目录供后续新 Run 使用，无需重启，不替换准备中或已接管执行的内存配置。后续恢复使用当前配置，Session 的模型覆盖与目录路径覆盖继续优先；来源校验、审批与未知副作用规则保留。此操作不创建或删除 Agent，不修改默认目标、会话绑定或限额。扩展工具配置已移除。

`AppConfig.agents` 托管时拒绝全部更新；`AppConfig.agentConfig` 显式给出的对应字段拒绝覆盖；注入 `modelResolver` 时拒绝覆盖模型。名称或目录托管返回 `409 AGENT_CONFIGURATION_MANAGED_EXTERNALLY`，模型和访问模式分别沿用 `MODEL_BINDING_MANAGED_EXTERNALLY` 与 `AGENT_ACCESS_MODE_MANAGED_EXTERNALLY`。任一字段失败会拒绝整次更新。其他错误包括 `400 INVALID_ARGUMENTS`、`404 AGENT_NOT_FOUND` 和 `404 MODEL_NOT_FOUND`。接口不消费幂等键，写请求结果未知时先查询详情核对，不自动重试。

扩展通过 `ctx.api.agents.get/update` 类型化方法调用同一应用服务（`get` 为基础只读，`update` 对应统一权限 `agent:manage`）。Gateway Client 提供 `getAgentConfiguration(agentId)` 和 `updateAgentConfiguration(agentId, input)`，均返回解包后的配置对象。

## 8. 新增智能体

`POST /v1/agents` 使用 Bearer Token 鉴权和 JSON 请求体，成功返回 `201`、`Cache-Control: no-store` 和 `{ agent: AgentConfigurationView }`（位于统一响应的 `data` 中）。

| 字段 | 类型 | 必填 | 约束和默认值 |
| --- | --- | --- | --- |
| `id` | string | 是 | ASCII 字母或数字开头，后续可含字母、数字、`_`、`-`；规范为小写，不可与当前名单重复 |
| `name` | string | 否 | 非空并去除首尾空白；省略时显示 ID |
| `modelId` | string | 否 | 已启用模型；省略时不分配模型（运行时返回空字符串；若已有 `agents[]` 且手工配置了顶层 `defaultModelId`，则继承该顶层默认值） |
| `workspace` | string | 否 | 显式路径沿用第 7 节格式校验，不自动创建；省略创建或复用 `<dataRoot>/workspace/<id>` |
| `accessMode` | `"auto" \| "full"` | 否 | 默认 `auto` |

运行限额继承顶层默认值。已应用的 Host 工具对所有 Agent 的后续普通 Run 可见。创建或更新时提交 `extensionTools` 返回 `INVALID_ARGUMENTS`，查询不返回旧字段。请求校验及字段见 [CreateAgentInput](./schemas.md#createagentinput)。

```json
{
  "id": "code-helper",
  "name": "代码助手",
  "modelId": "openai/model-a",
  "accessMode": "auto"
}
```

先校验输入和模型，再补齐专属工作目录、档案及数据库；数据库通过统一建库入口创建当前完整 DDL 并校验结构。准备成功后一次原子保存 `keiko.json` 的 `agents[]`，再发布共享运行时，返回后立即可创建会话，无需重启。原单 Agent 配置会补为数组并固化当前 `defaultAgentId`，若存在顶层 `defaultModelId` 则下沉到原默认 Agent 并清理顶层字段，避免新智能体静默继承或新增 `main` 改变原默认目标。创建失败不发布运行时；已经准备的目录或空库保留，重试相同 ID 时复用，不能据其存在判断创建成功。成功完成永久删除后，同 ID 创建获得新的档案、记忆与数据库；省略目录时重新创建空的系统默认工作目录。未完成清理的 ID 返回 `AGENT_DELETING`，不能创建。

错误包括 `400 INVALID_ARGUMENTS`、`404 MODEL_NOT_FOUND` 和 `409 AGENT_ID_CONFLICT`。原单 Agent 部署尚未绑定模型时不阻止新增智能体；仅当显式提交或继承的非空 `modelId` 不存在或未启用时返回 `MODEL_NOT_FOUND`。宿主显式提供 `AppConfig.agents`、`agentConfig`、`modelResolver` 或 `defaultAgentId` 时，在线创建及删除均返回 `409 AGENT_CONFIGURATION_MANAGED_EXTERNALLY`，由宿主维护名单。

## 9. 预览并永久删除智能体

Gateway 必须声明 `agent-permanent-deletion` 能力。先调用 `GET /v1/agents/:agentId/deletion-preview`，返回 `AgentDeletionPreview`：`agentId`、`canDelete`、`blockers`、`remove`、`preserve`、`accounts`、`projectIds` 和 `impactRevision`。响应同时提供同值 ETag；预览不会冻结目标，提交时再次检查。

`DELETE /v1/agents/:agentId` 不接受正文，必须提供 `If-Match: <impactRevision>` 和 `Idempotency-Key: <本次稳定请求身份>`。缺少预览确认返回 `428 AGENT_DELETION_CONFIRMATION_REQUIRED`；范围变化返回 `409 CONFIG_REVISION_CONFLICT`。接口同步等待，配置、渠道、连接和必需文件清理全部完成且 Job 成功落盘才返回 HTTP 200、`Cache-Control: no-store` 和 `{ code: 0, data: { job: JobSummary }, msg: "success" }`，其中 `job.status = "succeeded"`。正常流程不返回 202，也不通过轮询等待完成。

默认智能体返回 `AGENT_IS_DEFAULT`；宿主显式托管名单或受影响渠道时拒绝。目标存在 pending/running/waiting_approval/waiting_input/interrupted/cancelling Run、准备操作、尚未退出的执行器或文件/后台管理操作时返回 `AGENT_IN_USE`，不会取消工作或预约空闲后删除。终态和归档历史本身允许被清理。共享账号中其他智能体仍有未结束任务、队列、投递或执行器时同样拒绝。

删除覆盖 `<dataRoot>/agents/<id>/` 的档案、记忆、私有技能、SQLite 与伴随文件、全部会话、附件和计划，以及固定系统默认工作目录 `<dataRoot>/workspace/<id>/` 及其全部内容。该固定目录无论是否为旧目录、是否显式配置为工作目录，均纳入预览和清理，不依赖额外归属记录；被其他智能体、项目、会话或执行资源引用时阻止删除。专属项目只删除资料，所有项目文件夹和 Git 工作树保留；固定系统默认目录之外的显式工作目录也保留。清理拒绝符号链接根和目录身份替换。

所有指向目标的保存及活动渠道绑定会移除。受影响账号包括这些绑定使用的账号，以及目标库中仍有收件记录的账号。仍在配置中的受影响账号会停用，保留账号、访问名单和 Secret。停用账号可暂缺默认路由，用户确认路由后显式启用。重新创建同 ID 不恢复路由或账号启用状态。

受理后以共享 `agent.delete` Job 固化范围，并关闭目标库和受影响账号的新操作。失败、阻断及重启时门禁继续生效，不打开部分清理的库，不允许同 ID 创建。执行失败返回 `500 AGENT_DELETION_FAILED` 和 `data.job`，不能把名单移除当作清理成功。同请求复用实际执行或原结果；不同确认范围复用同幂等键返回 `IDEMPOTENCY_CONFLICT`。失败不会自动后台重试，`POST /v1/jobs/:jobId/retry` 仍同步等待。

断线或超时不撤销已受理删除。通过 `GET /v1/jobs/:jobId`，或 `GET /v1/jobs?type=agent.delete&agentId=<id>&idempotencyKey=<原身份>` 核对；名单中已没有目标也能查询。失败后可在设置页“未完成的智能体清理”查看并同步重试；事实不匹配保持 blocked。Job 契约见[共享业务操作](./jobs.md)。

内部 Gateway Client 与 Extension 类型化 API 共用业务服务；扩展通过 `keiko.agents` 和 `keiko.jobs` 调用，修订及幂等参数使用命名输入。见 [管理 API](../../extensions/api/management.md)。

## 10. 读取和编辑默认工作约定

`GET /v1/agents/:agentId/instructions` 和 `PUT /v1/agents/:agentId/instructions` 使用 Bearer Token 鉴权，成功返回 HTTP 200、`Cache-Control: no-store` 及统一响应中的 `data: AgentInstructionsDocument`。只访问 `<dataRoot>/agents/<agentId>/AGENTS.md`，agentId 沿用第 6 节的格式与大小写规则，不接受文件路径，不操作工作区规则。

GET 无请求体，返回完整正文和基于原始 UTF-8 字节计算的 SHA-256 revision：

```json
{
  "code": 0,
  "data": {
    "content": "# 工作约定\n\n修改前先阅读相关代码。\n",
    "revision": "<64 位小写十六进制 SHA-256>"
  },
  "msg": "success"
}
```

PUT 使用 `Content-Type: application/json`，必须携带强 ETag `If-Match: "<revision>"` 请求头，请求体只接受必填字段 `content`（不再接受请求体内的 `expectedRevision`）：

| 位置 | 字段 | 类型 | 约束 |
| --- | --- | --- | --- |
| header | `If-Match` | string | 必填，最近读取的 64 位小写十六进制 SHA-256（强 ETag）；缺失返回 `428 PRECONDITION_REQUIRED`，文件缺失或版本变化时拒绝覆盖 |
| body | `content` | string | 完整 UTF-8 Markdown，最多 64 KiB；允许空字符串，保留首尾空白，不接受 null |

保存时重新读取最新四份 Agent 档案，校验修改后的总量不超过 128 KiB，随后核对文件版本并在同目录原子替换。复用既有大小写文件名，拒绝多个名称匹配、符号链接和非 UTF-8 文件。成功返回 [AgentInstructionsDocument](./schemas.md#agentinstructionsdocument)，其中 content 为提交原文、revision 为保存后的字节版本；正文未变化仍需版本一致。执行装配时再合并实际工作区 AGENTS.md 校验总预算。

此入口与结构化配置独立，不写入 keiko.json，不受结构化字段的宿主托管标记影响。未知 Agent 返回 `404 AGENT_NOT_FOUND`，正在删除的 Agent 返回 `409 AGENT_DELETING`；HTTP 共用删除占用门禁，读写期间不允许清理目标。文件正文不进入 Agent 列表摘要，也不扩展 `profile_get` / `profile_update` 的 kind。

内部 Gateway Client 与 Extension 类型化 API 共用业务服务；扩展通过 `keiko.agents` 和 `keiko.jobs` 调用，修订及幂等参数使用命名输入。见 [管理 API](../../extensions/api/management.md)。

错误包括 `400 INVALID_ARGUMENTS`、`400 CONTEXT_DOCUMENT_INVALID`（含单文件和档案总量超限）、`409 MEMORY_VERSION_CONFLICT`、`409 TOOL_OUTCOME_UNKNOWN` 和 `503 CONTEXT_DOCUMENT_UNAVAILABLE`。版本冲突沿用共享文件操作错误码；结果未知表示文件可能已替换，须重新读取核对。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50301 | 404 | `AGENT_NOT_FOUND` | Agent 不存在 |
| 50302 | 409 | `AGENT_ACCESS_MODE_MANAGED_EXTERNALLY` | Agent 访问模式由宿主管理 |
| 50309 | 409 | `AGENT_CONFIGURATION_MANAGED_EXTERNALLY` | Agent 配置或名单由宿主管理 |
| 50310 | 409 | `AGENT_ID_CONFLICT` | Agent ID 已存在 |
| 50311 | 409 | `AGENT_IN_USE` | Agent 仍有任务、执行器、共享资源或后台操作占用 |
| 50312 | 409 | `AGENT_IS_DEFAULT` | 不能删除默认 Agent |
| 50313 | 409 | `AGENT_DELETING` | 专属数据清理尚未完成 |
| 50314 | 428 | `AGENT_DELETION_CONFIRMATION_REQUIRED` | 缺少永久删除预览确认 |
| 50315 | 500 | `AGENT_DELETION_FAILED` | 已隔离目标，清理未完成；data.job 可查询和重试 |
| 50618 | 409 | `TOOL_OUTCOME_UNKNOWN` | 文件可能已替换，最终持久化结果未知，须重新读取核对 |
| 50802 | 404 | `MODEL_NOT_FOUND` | 模型不存在或未启用 |
| 50806 | 409 | `MODEL_BINDING_MANAGED_EXTERNALLY` | Agent 模型绑定由宿主管理 |
| 51102 | 409 | `MEMORY_VERSION_CONFLICT` | 默认工作约定的文件版本变化或文件已删除 |
| 51107 | 400 | `CONTEXT_DOCUMENT_INVALID` | 档案源文件非法、单文件或档案总量超限 |
| 51108 | 503 | `CONTEXT_DOCUMENT_UNAVAILABLE` | 档案文件读取或保存不可用 |
