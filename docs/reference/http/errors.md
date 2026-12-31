# Gateway 数字错误码

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

HTTP 普通 JSON 响应固定为 `{ code, data, msg }`。`code` 为 number：`0` 成功；异常从 `50001` 开始，每 100 个号码划分一类。区间的整百号码预留，例如 `50100` 不分配，类别从 `50101` 开始。数字码与 HTTP 状态独立，`50501` 对应 HTTP 404。

[API 总览](./README.md) · [公共对象字段](./schemas.md) · [源码登记](../../../packages/protocol/src/gateway/response.ts)

## 响应规则

[会话输入队列](./session-inputs.md)复用既有错误编号：受理缺键使用 `50603`，同键异载荷、队列版本/状态冲突、输入不存在及容量超限使用 `50602`；引导目标不可用使用执行占用相关冲突码。持久记录损坏使用 `51410 STORAGE_CONSISTENCY_ERROR`，不将正文或内部凭据放入错误消息。本轮不新增或重排数字码。

扩展内容变化使用 EXTENSION_INTEGRITY_MISMATCH，配置修订冲突使用 CONFIG_REVISION_CONFLICT。字典只登记当前契约的错误码。

| 项目 | 约定 |
| --- | --- |
| 成功 | HTTP 200 / 201 / 202，`code: 0`，业务对象位于 `data` |
| 无数据成功 | HTTP 200，`{ "code": 0, "data": null, "msg": "success" }` |
| 失败 | HTTP 4xx / 5xx，`code` 为下表固定数字，普通 JSON 失败的 `data.requestId` 用于定位日志，`msg` 为可读说明 |
| 附加错误信息 | `data` 按需包含 `operationId`、`diagnostics`、最新 `settingsRevision` 或脱敏 `job`；仍是同一包络 |
| 框架解析错误 | 无效 JSON、MIME、请求体大小、未知路由均有固定编号；对话附件上传超限使用附件码 |
| 未登记异常 | 固定 `50001`，不把底层异常栈或未登记内部错误标识作为响应正文；扩展安装接口将此类异常归为 `51063`，并返回有界、脱敏的安装原因 |
| 固定登记 | 不按排序、哈希或 HTTP 状态动态生成号码；已分配的数字不得重排、复用 |
| SDK | 自动解包 `data`；错误保留 `responseCode` 数字、`code` 本地可读标识、`status` HTTP 状态，以及可取得的 `requestId`、`operationId` |
| 业务数据中的错误 | `run.errorReason`、`ToolResult.errorCode`、SSE、扩展诊断及整理任务候选仍使用领域字符串；外层 `code: 0` 表示查询成功，不能据此认为被查询任务执行成功 |

错误示例（HTTP 404）：

```json
{
  "code": 50501,
  "data": { "requestId": "c18d9ce6-f514-4cb8-9233-f19a1c52b7c2" },
  "msg": "会话不存在"
}
```

修订冲突示例（HTTP 409）：

```json
{
  "code": 51003,
  "data": { "requestId": "c18d9ce6-f514-4cb8-9233-f19a1c52b7c2", "settingsRevision": "当前配置修订" },
  "msg": "配置修订冲突"
}
```

客户端按数字 `code` 处理错误，`msg` 的具体文案可以随上下文变化。除接口明确说明的幂等提交外，不因网络错误、超时或结果未知自动重试写操作。SSE/二进制传输开始前可返回以上 JSON 错误；开始后不能切换为 JSON，HEAD 无响应体。

扩展配置不兼容保持 HTTP 400 和 `51031 EXTENSION_CONFIG_INCOMPATIBLE`，`msg` 在默认说明后附加有界、脱敏的具体原因，包括扩展 ID、目标版本、配置版本差异，或首个不匹配字段的 JSON 路径与 Schema 规则。配置值及 Schema 中的枚举、常量正文不进入诊断，例如：

```json
{
  "code": 51031,
  "data": null,
  "msg": "扩展配置不兼容：example-extension@1.0.0：配置不满足 Schema：$.endpoint：缺少必填字段（required）"
}
```

## 分类

| 区间 | 类别 |
| --- | --- |
| 50000–50099 | [通用异常](#50000) |
| 50100–50199 | [鉴权与访问安全](#50100) |
| 50200–50299 | [Gateway](#50200) |
| 50300–50399 | [Agent 与 Skill](#50300) |
| 50400–50499 | [工作目录与项目](#50400) |
| 50500–50599 | [Session](#50500) |
| 50600–50699 | [Run 与工具执行](#50600) |
| 50700–50799 | [Approval](#50700) |
| 50800–50899 | [模型与供应商](#50800) |
| 50900–50999 | [MCP](#50900) |
| 51000–51099 | [扩展](#51000) |
| 51100–51199 | [记忆与历史召回](#51100) |
| 51200–51299 | [消息渠道](#51200) |
| 51300–51399 | [附件](#51300) |
| 51400–51499 | [存储](#51400) |
| 51500–51599 | [Trace](#51500) |
| 51600–51699 | [会话计划文档](#51600) |
| 51700–51799 | [系统设置与更新检查](#51700) |
| 51800–51899 | [共享业务操作](#51800) |
| 51900–51999 | [Git 提交与推送](#51900) |
| 52000–52099 | [实例级秘密保险库](#52000) |
| 52400–52499 | [托管浏览器](#52400) |
| 52500–52599 | [工作区终端](#52500) |
| 52600–52699 | [控制面事件流](#52600) |
| 52700–52799 | [自动化](#52700) |
| 52800–52899 | [本地沙盒](#52800) |

<a id="50000"></a>

## 通用异常

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50001 | `INTERNAL_ERROR` | 500 | 服务内部异常 |
| 50002 | `INVALID_ARGUMENTS` | 400 | 请求参数不合法 |
| 50003 | `REQUEST_TOO_LARGE` | 413 | 请求内容超过允许大小 |
| 50004 | `ROUTE_NOT_FOUND` | 404 | 接口不存在 |
| 50005 | `INVALID_JSON` | 400 | 请求 JSON 格式不合法 |
| 50006 | `UNSUPPORTED_MEDIA_TYPE` | 415 | 不支持的请求内容类型 |
| 50007 | `HTTP_REQUEST_ERROR` | 400 | HTTP 请求不合法 |
| 50008 | `SETTINGS_INVALID` | 400 | 配置不合法 |
| 50009 | `RESOURCE_VERSION_CONFLICT` | 409 | 资源已被其他操作修改，请刷新后重试 |
| 50010 | `PRECONDITION_REQUIRED` | 428 | 本次写入缺少版本标识，请刷新后重试 |

<a id="50100"></a>

## 鉴权与访问安全

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50101 | `GATEWAY_AUTH_REQUIRED` | 401 | 缺少 Gateway Token |
| 50102 | `GATEWAY_AUTH_INVALID` | 401 | Gateway Token 无效 |
| 50104 | `FORBIDDEN_CORS` | 403 | Origin 不在允许范围 |
| 50105 | `GATEWAY_HOST_FORBIDDEN` | 403 | Gateway 监听地址不受允许 |

<a id="50200"></a>

## Gateway

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50201 | `GATEWAY_NOT_READY` | 503 | Gateway 尚未就绪或正在排空 |
| 50202 | `GATEWAY_PORT_IN_USE` | 409 | Gateway 端口已占用 |
| 50203 | `GATEWAY_PROTOCOL_MISMATCH` | 409 | Gateway 协议版本不兼容 |
| 50204 | `GATEWAY_CREDENTIALS_UNAVAILABLE` | 503 | Gateway 凭据不可用 |
| 50205 | `GATEWAY_SERVICE_CONFLICT` | 409 | Gateway 服务配置冲突 |
| 50206 | `GATEWAY_SERVICE_ALREADY_INSTALLED` | 409 | Gateway 服务已安装 |
| 50207 | `GATEWAY_SERVICE_NOT_INSTALLED` | 404 | Gateway 服务未安装 |
| 50208 | `GATEWAY_SERVICE_COMMAND_FAILED` | 500 | Gateway 服务命令失败 |
| 50209 | `GATEWAY_SERVICE_INVALID` | 400 | Gateway 服务定义不合法 |
| 50210 | `GATEWAY_SERVICE_UNSUPPORTED` | 400 | 不支持当前服务管理方式 |
| 50211 | `RUNTIME_STOPPED` | 503 | 执行器已停止 |
| 50212 | `RUNTIME_STOP_TIMEOUT` | 503 | 执行器停止超时 |
| 50213 | `GATEWAY_RESTART_UNAVAILABLE` | 409 | 当前服务不支持在页面重启 |
| 50214 | `GATEWAY_RESTART_BUSY` | 409 | 服务正在重启或有其他维护操作 |
| 50215 | `GATEWAY_RESTART_CHANGED` | 409 | 服务或待恢复的备份已变化，请重新确认 |

<a id="50300"></a>

## Agent 与 Skill

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50301 | `AGENT_NOT_FOUND` | 404 | Agent 不存在 |
| 50302 | `AGENT_ACCESS_MODE_MANAGED_EXTERNALLY` | 409 | Agent 访问模式由宿主管理 |
| 50303 | `SKILL_NOT_FOUND` | 404 | Skill 不存在 |
| 50304 | `SKILL_INVALID` | 400 | Skill 定义不合法 |
| 50305 | `SKILL_NAME_CONFLICT` | 409 | Skill 名称冲突 |
| 50306 | `SKILL_SOURCE_UNAVAILABLE` | 503 | Skill 来源不可用 |
| 50307 | `SKILL_SOURCE_CHANGED` | 409 | Skill 来源已变化 |
| 50308 | `SKILL_CATALOG_TOO_LARGE` | 400 | Skill 目录超过限制 |
| 50309 | `AGENT_CONFIGURATION_MANAGED_EXTERNALLY` | 409 | Agent 配置由宿主管理 |
| 50310 | `AGENT_ID_CONFLICT` | 409 | Agent ID 已存在 |
| 50311 | `AGENT_IN_USE` | 409 | Agent 仍有任务、执行器、共享资源或后台操作占用 |
| 50312 | `AGENT_IS_DEFAULT` | 409 | 不能删除默认 Agent |
| 50313 | `AGENT_DELETING` | 409 | Agent 专属数据清理尚未完成 |
| 50314 | `AGENT_DELETION_CONFIRMATION_REQUIRED` | 428 | 缺少永久删除预览确认 |
| 50315 | `AGENT_DELETION_FAILED` | 500 | 已隔离目标，清理未完成；data.job 可查询与重试 |

<a id="50400"></a>

## 工作目录与项目

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50403 | `PROJECT_NOT_FOUND` | 404 | 项目不存在或不适用于当前 Agent |
| 50405 | `PROJECT_IN_USE` | 409 | 项目仍有关联会话 |
| 50406 | `WORKING_DIRECTORY_CHANGED` | 409 | 所选工作目录在创建期间变化 |
| 50407 | `INVALID_PATH` | 400 | 路径不合法或不可读取 |
| 50408 | `PATH_ESCAPE` | 400 | 路径超出授权范围 |
| 50409 | `DIRECTORY_NOT_FOUND` | 404 | 目录不存在 |
| 50410 | `FILE_NOT_FOUND` | 404 | 文件不存在 |
| 50411 | `PARENT_DIRECTORY_NOT_FOUND` | 400 | 父目录不存在 |
| 50412 | `WORKING_DIRECTORY_REQUIRED` | 400 | 当前操作需要工作目录 |
| 50413 | `PATH_FORBIDDEN` | 403 | 路径访问被禁止 |
| 50414 | `FILE_ALREADY_EXISTS` | 409 | 目标文件或目录已存在 |
| 50415 | `FILE_TOO_LARGE` | 413 | 文件超过 512 KiB 读写限制 |
| 50416 | `FILE_NOT_TEXT` | 415 | 文件不是可编辑的 UTF-8 文本 |
| 50417 | `DIRECTORY_NOT_EMPTY` | 409 | 目录非空，请确认后递归删除 |
| 50418 | `UPLOAD_TOO_LARGE` | 413 | 上传文件超过 10 MiB 大小限制 |
| 50419 | `UPLOAD_BUSY` | 503 | 文件上传繁忙，本次未写入 |

<a id="50500"></a>

## Session

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50501 | `SESSION_NOT_FOUND` | 404 | 会话不存在 |
| 50502 | `SESSION_BUSY` | 409 | 会话正在使用，不能删除 |
| 50503 | `WORKSPACE_BUSY` | 409 | 同一会话已有未结束任务 |
| 50504 | `SESSION_EXPIRED` | 409 | 会话已过期 |
| 50505 | `SESSION_ROUTE_CHANGED` | 409 | 会话路由已变化 |
| 50506 | `SESSION_KEY_CONFLICT` | 409 | 会话键已绑定其他 Agent |
| 50507 | `SESSION_CHANNEL_MISMATCH` | 400 | 请求与会话来源不匹配 |
| 50508 | `SESSION_PROJECT_CONFLICT` | 409 | 会话项目归属冲突 |
| 50509 | `SESSION_AGENT_MISMATCH` | 409 | 会话 Agent 不匹配 |

<a id="50600"></a>

## Run 与工具执行

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50601 | `RUN_NOT_FOUND` | 404 | 任务不存在 |
| 50602 | `IDEMPOTENCY_CONFLICT` | 409 | 幂等键对应不同请求 |
| 50603 | `MISSING_IDEMPOTENCY_KEY` | 400 | 缺少 Idempotency-Key |
| 50604 | `MESSAGE_EDIT_CONFLICT` | 409 | 待编辑消息已变化或不允许编辑 |
| 50605 | `RUN_CONTINUATION_CONFLICT` | 409 | 任务不符合接续条件 |
| 50606 | `RUN_DEPENDENCY_CHANGED` | 409 | 任务执行依赖已变化 |
| 50608 | `RUN_NOT_ACTIVE` | 409 | 任务当前未处于活动状态 |
| 50609 | `RUN_TERMINAL` | 409 | 任务已进入终态 |
| 50610 | `TOOL_ARGUMENT_INVALID` | 400 | 工具参数不合法 |
| 50611 | `TOOL_NAME_INVALID` | 400 | 工具名称不合法 |
| 50612 | `TOOL_NAME_COLLISION` | 400 | 工具名称冲突 |
| 50613 | `TOOL_NOT_FOUND` | 404 | 工具不存在 |
| 50614 | `TOOL_INVOCATION_NOT_FOUND` | 404 | 工具调用记录不存在 |
| 50615 | `TOOL_CALL_CONFLICT` | 409 | 工具调用身份冲突 |
| 50616 | `TOOL_CALL_IN_PROGRESS` | 409 | 工具调用尚未退出 |
| 50617 | `TOOL_TIMEOUT` | 504 | 工具执行超时 |
| 50618 | `TOOL_OUTCOME_UNKNOWN` | 409 | 工具副作用结果无法确认 |
| 50619 | `TOOL_CANCELLED` | 409 | 工具调用已取消 |
| 50620 | `TOOL_DENIED` | 403 | 工具调用被拒绝 |
| 50621 | `TOOL_EXECUTION_FAILED` | 500 | 工具执行失败 |
| 50622 | `TOOL_POLICY_INVALID` | 400 | 工具策略不合法 |
| 50623 | `TOOL_VERSION_CHANGED` | 409 | 工具版本已变化 |
| 50624 | `TOOL_VERSION_MISSING` | 409 | 缺少工具版本 |
| 50625 | `CODEMODE_EXECUTION_FAILED` | 500 | Code Mode 执行失败 |
| 50626 | `CODEMODE_INTERRUPTED` | 409 | Code Mode 执行中断 |
| 50627 | `CODEMODE_UNAVAILABLE` | 503 | Code Mode 不可用 |
| 50628 | `EDIT_TEXT_AMBIGUOUS` | 409 | 编辑原文匹配到多处 |
| 50629 | `EDIT_TEXT_NOT_FOUND` | 409 | 未找到编辑原文 |
| 50630 | `EDIT_RANGES_OVERLAP` | 400 | 编辑区间重叠 |
| 50631 | `CODEMODE_SYNTAX_ERROR` | 400 | Code Mode 脚本语法错误，未调用工具 |
| 50632 | `QUESTION_NOT_FOUND` | 404 | 问题不存在 |
| 50633 | `QUESTION_CONFLICT` | 409 | 问题已处理、过期或任务已停止 |
| 50634 | `QUESTION_FORBIDDEN` | 403 | 该任务或调用位置不能使用 Web 提问 |

编辑匹配错误发生在文件写入前，同次调用的全部 `edits` 均未应用。`EDIT_TEXT_AMBIGUOUS` 的工具输出包含失败项序号（多项编辑时）、候选总数及前八个候选起始行号；模型应读取相关区段并修正上下文，不原样重试。

<a id="50700"></a>

## Approval

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50701 | `APPROVAL_NOT_FOUND` | 404 | 审批记录不存在 |
| 50702 | `APPROVAL_EXPIRED` | 409 | 审批已过期 |
| 50703 | `APPROVAL_CONFLICT` | 409 | 审批已处理或状态冲突 |
| 50704 | `APPROVAL_CONTEXT_CHANGED` | 409 | 审批上下文已变化 |
| 50705 | `APPROVAL_TIMEOUT` | 409 | 审批等待超时 |

<a id="50800"></a>

## 模型与供应商

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50801 | `MODEL_PROVIDER_NOT_FOUND` | 404 | 模型供应商不存在 |
| 50802 | `MODEL_NOT_FOUND` | 404 | 模型不存在或未启用 |
| 50803 | `MODEL_PROVIDER_CONFLICT` | 409 | 模型供应商标识重复 |
| 50804 | `MODEL_ID_CONFLICT` | 409 | 模型标识重复 |
| 50805 | `MODEL_IN_USE` | 409 | 模型仍被 Agent 引用 |
| 50806 | `MODEL_BINDING_MANAGED_EXTERNALLY` | 409 | Agent 模型绑定由宿主管理 |
| 50807 | `MODEL_PROVIDER_REQUEST_FAILED` | 502 | 远端模型发现失败 |
| 50808 | `MODEL_CREDENTIALS_UNAVAILABLE` | 503 | 模型凭据不可用 |
| 50809 | `MODEL_TIMEOUT` | 504 | 模型请求超时 |
| 50810 | `MODEL_IDLE_TIMEOUT` | 504 | 模型连续无有效输出超时 |
| 50811 | `MODEL_ERROR` | 502 | 模型请求失败 |
| 50812 | `MODEL_EMPTY_RESPONSE` | 502 | 模型未返回可用正文 |
| 50813 | `MODEL_INVALID_RESPONSE` | 502 | 模型响应格式不合法 |
| 50814 | `MODEL_CONTEXT_OVERFLOW` | 400 | 模型上下文超过窗口 |
| 50815 | `ORCA_AUTH_REQUIRED` | 409 | Orca 授权已失效，请在提供商管理中重新授权 |
| 50816 | `ORCA_MODEL_UNAVAILABLE` | 409 | Orca 授权已变更或套餐模型不可用，请重新选择模型 |
| 50817 | `ORCA_POINTS_UNAVAILABLE` | 402 | Orca 个人积分不足、已到期或账户不可用 |
| 50818 | `ORCA_PERMISSION_DENIED` | 403 | Orca 套餐权益或授权范围不足，请检查授权并刷新套餐 |
| 50819 | `ORCA_REQUEST_FAILED` | 502 | Orca 请求失败，请稍后重试 |
| 50820 | `ORCA_FLOW_INVALID` | 409 | 授权流程已过期、已结束或不属于当前登录 |
| 50821 | `ORCA_CALLBACK_REQUIRED` | 409 | 请在 Gateway 所在电脑授权，或配置并登记 HTTPS 对外访问地址 |
| 50822 | `ORCA_AUTH_FAILED` | 502 | Orca 换码未成功，请重新发起授权 |
| 50823 | `ORCA_RATE_LIMITED` | 429 | Orca 请求过于频繁，请稍后重试 |
| 50824 | `ORCA_REQUEST_CONFLICT` | 409 | Orca 请求内容与幂等键冲突 |
| 50825 | `ORCA_REQUEST_TOO_LARGE` | 413 | Orca 请求超过 32 MiB，请缩短对话或减少附件 |
| 50826 | `ORCA_INVALID_REQUEST` | 400 | Orca 请求参数不合法 |
| 50827 | `ORCA_CREDENTIALS_UNAVAILABLE` | 503 | Orca 私有凭据读写失败，请检查本机存储和权限 |
| 50828 | `ORCA_RESPONSE_INCOMPLETE` | 502 | Orca 响应中断，可能已计费，请核对后再试 |

<a id="50900"></a>

## MCP

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 50901 | `MCP_SERVER_NOT_FOUND` | 404 | MCP Server 不存在 |
| 50902 | `MCP_SERVER_CONFLICT` | 409 | MCP Server 标识冲突 |
| 50903 | `MCP_SERVER_IN_USE` | 409 | MCP Server 被活动任务引用 |
| 50904 | `MCP_SERVER_DISABLED` | 409 | MCP Server 已禁用 |
| 50906 | `MCP_CONFIG_INVALID` | 400 | MCP 配置不合法 |
| 50907 | `MCP_VERSION_CONFLICT` | 409 | MCP 配置或目录版本冲突 |
| 50909 | `MCP_CREDENTIALS_UNAVAILABLE` | 500 | MCP 凭据不可读写 |
| 50910 | `MCP_CONNECTION_FAILED` | 502 | MCP 连接失败 |
| 50911 | `MCP_INITIALIZE_FAILED` | 502 | MCP 初始化失败 |
| 50912 | `MCP_DISCOVERY_FAILED` | 502 | MCP 工具发现失败 |
| 50913 | `MCP_CATALOG_LIMIT_EXCEEDED` | 502 | MCP Catalog 超过限制 |
| 50914 | `MCP_CATALOG_STALE` | 409 | MCP Catalog 已过期 |
| 50915 | `MCP_TOOL_CATALOG_STALE` | 409 | MCP 工具目录已过期 |
| 50916 | `MCP_TOOL_NOT_FOUND` | 404 | MCP Tool 不存在 |
| 50917 | `MCP_TOOL_CHANGED` | 409 | MCP Tool 已变化 |
| 50918 | `MCP_SERVER_UNAVAILABLE` | 502 | MCP Server 不可用 |
| 50919 | `MCP_PROTOCOL_ERROR` | 502 | MCP 协议响应不合法 |
| 50920 | `MCP_TIMEOUT` | 504 | MCP 请求超时 |
| 50921 | `MCP_RESULT_UNSUPPORTED` | 502 | MCP 返回不支持的结果类型 |
| 50922 | `MCP_AUTH_REQUIRED` | 502 | MCP Server 需要认证或 OAuth 登录授权 |
| 50923 | `MCP_OAUTH_FAILED` | 502 | MCP OAuth 授权或令牌刷新失败 |
| 50924 | `MCP_OAUTH_FLOW_NOT_FOUND` | 404 | MCP OAuth 授权会话不存在或已过期 |
| 50925 | `MCP_OAUTH_FLOW_CONFLICT` | 409 | MCP OAuth 授权会话状态冲突 |
| 50926 | `MCP_OAUTH_CALLBACK_INVALID` | 400 | MCP OAuth 回调地址无效或与当前授权会话不匹配 |
| 50927 | `MCP_RESULT_DELIVERY_FAILED` | 500 | MCP 调用已返回，本地未保存结果文件 |

<a id="51000"></a>

## 扩展

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51001 | `EXTENSION_NOT_FOUND` | 404 | 扩展不存在 |
| 51002 | `EXTENSION_METHOD_NOT_FOUND` | 404 | 扩展贡献不存在 |
| 51003 | `CONFIG_REVISION_CONFLICT` | 409 | 配置修订冲突 |
| 51005 | `EXTENSION_ACTIVATION_STALE` | 409 | 扩展激活身份已失效 |
| 51006 | `EXTENSION_IN_USE` | 409 | 扩展仍被任务或调用引用 |
| 51007 | `EXTENSION_RESTART_REQUIRED` | 409 | 当前修改需要重启 |
| 51009 | `EXTENSION_VERSION_NOT_INSTALLED` | 400 | 扩展版本未安装 |
| 51010 | `EXTENSION_INTEGRITY_MISMATCH` | 409 | 扩展内容完整性不匹配 |
| 51013 | `EXTENSION_STARTING` | 503 | 扩展正在启动 |
| 51014 | `EXTENSION_UNAVAILABLE` | 503 | 扩展不可用 |
| 51015 | `EXTENSION_DRAINING` | 503 | 扩展正在排空 |
| 51016 | `EXTENSION_PAYLOAD_TOO_LARGE` | 413 | 扩展调用内容超过大小限制 |
| 51017 | `EXTENSION_CALL_TIMEOUT` | 504 | 扩展调用超时 |
| 51018 | `EXTENSION_CALL_OUTCOME_UNKNOWN` | 504 | 扩展写调用结果未知 |
| 51019 | `EXTENSION_CALL_FAILED` | 502 | 扩展处理器失败 |
| 51020 | `EXTENSION_CALL_RESULT_INVALID` | 502 | 扩展返回结果不合法 |
| 51021 | `EXTENSION_CALL_INPUT_INVALID` | 400 | 扩展调用参数不符合 Schema |
| 51022 | `EXTENSION_CALL_CONFLICT` | 409 | 扩展调用 ID 冲突 |
| 51023 | `EXTENSION_FEATURE_UNSUPPORTED` | 400 | 不支持当前扩展操作 |
| 51024 | `EXTENSION_SOURCE_UNSUPPORTED` | 400 | 不支持扩展来源类型 |
| 51025 | `EXTENSION_PACKAGE_INVALID` | 400 | 扩展包不合法 |
| 51026 | `EXTENSION_PACKAGE_LIMIT_EXCEEDED` | 400 | 扩展包超过资源限制 |
| 51027 | `EXTENSION_MANIFEST_INVALID` | 400 | 扩展 Manifest 不合法 |
| 51028 | `EXTENSION_MODULE_INVALID` | 400 | 扩展模块不合法 |
| 51029 | `EXTENSION_JSON_INVALID` | 400 | 扩展 JSON 不合法 |
| 51030 | `EXTENSION_SCHEMA_UNSUPPORTED` | 400 | 不支持扩展 Schema |
| 51031 | `EXTENSION_CONFIG_INCOMPATIBLE` | 400 | 扩展配置不兼容 |
| 51032 | `EXTENSION_API_INCOMPATIBLE` | 400 | 扩展 API 不兼容 |
| 51035 | `EXTENSION_REGISTRATION_INVALID` | 400 | 扩展贡献注册不合法 |
| 51040 | `EXTENSION_ACTIVATION_FAILED` | 400 | 扩展激活失败 |
| 51041 | `EXTENSION_ACTIVATION_TIMEOUT` | 400 | 扩展激活超时 |
| 51042 | `EXTENSION_DISPOSAL_FAILED` | 400 | 扩展清理失败 |
| 51043 | `EXTENSION_DISPOSAL_TIMEOUT` | 400 | 扩展清理超时 |
| 51044 | `EXTENSION_STARTUP_BUDGET_EXCEEDED` | 400 | 扩展启动超过预算 |
| 51048 | `EXTENSION_RECOVERY_FAILED` | 400 | 扩展依赖恢复失败 |
| 51054 | `EXTENSION_CONFIRMATION_REQUIRED` | 400 | 扩展操作缺少必要确认 |
| 51055 | `EXTENSION_HOST_BUSY` | 503 | 扩展宿主请求容量已满 |
| 51056 | `EXTENSION_HOST_EXITED` | 503 | 扩展宿主已退出 |
| 51057 | `EXTENSION_HOST_DISCONNECTED` | 503 | 扩展宿主通道已断开 |
| 51058 | `EXTENSION_HOST_UNRESPONSIVE` | 503 | 扩展宿主无响应 |
| 51059 | `EXTENSION_HOST_PROTOCOL_MISMATCH` | 409 | 扩展宿主协议或构建版本不匹配 |
| 51060 | `EXTENSION_HOST_OWNERSHIP_UNVERIFIED` | 409 | 扩展宿主物理所有权无法核验 |
| 51061 | `EXTENSION_HOST_CRASH_LIMIT` | 503 | 扩展宿主频繁故障，停止自动恢复 |
| 51062 | `EXTENSION_HOST_OPERATION_PENDING` | 409 | 扩展宿主操作仍在进行 |
| 51063 | `EXTENSION_INSTALL_FAILED` | 500 | 扩展安装失败 |

<a id="51100"></a>

## 记忆与历史召回

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51101 | `MEMORY_NOT_FOUND` | 404 | 记忆文件不存在 |
| 51102 | `MEMORY_VERSION_CONFLICT` | 409 | 记忆文件版本冲突 |
| 51103 | `MEMORY_CAPACITY_EXCEEDED` | 409 | 记忆容量超限 |
| 51104 | `MEMORY_TOKEN_BUDGET_EXCEEDED` | 409 | 记忆 Token 预算超限 |
| 51105 | `MEMORY_DISABLED` | 403 | 当前任务未装配记忆能力 |
| 51106 | `MEMORY_UNAVAILABLE` | 503 | 记忆存取不可用 |
| 51107 | `CONTEXT_DOCUMENT_INVALID` | 400 | 上下文源文件不合法 |
| 51108 | `CONTEXT_DOCUMENT_UNAVAILABLE` | 503 | 上下文源文件不可用 |
| 51109 | `HISTORY_CURSOR_INVALID` | 400 | 历史游标非法或失效 |
| 51110 | `HISTORY_RECALL_DISABLED` | 403 | 当前任务未装配历史召回 |
| 51111 | `HISTORY_SOURCE_UNAVAILABLE` | 404 | 历史来源无权读取或已失效 |
| 51112 | `HISTORY_VERSION_CONFLICT` | 409 | 历史来源版本冲突 |
| 51113 | `MEMORY_CURATION_NOT_FOUND` | 404 | 记忆整理任务不存在 |
| 51114 | `MEMORY_CURATION_BUSY` | 409 | 记忆整理任务正忙 |
| 51115 | `MEMORY_CURATION_STALE` | 409 | 记忆整理候选已失效 |
| 51116 | `MEMORY_CURATION_PAUSED` | 409 | 记忆整理已暂停 |
| 51117 | `MEMORY_CURATION_CAPACITY_EXCEEDED` | 409 | 记忆整理任务容量超限 |
| 51118 | `MEMORY_CURATION_UNAVAILABLE` | 503 | 记忆整理不可用 |

<a id="51200"></a>

## 消息渠道

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51201 | `CHANNEL_ACCOUNT_NOT_FOUND` | 404 | 渠道账号不存在 |
| 51202 | `CHANNEL_ACCOUNT_BUSY` | 409 | 渠道账号正忙 |
| 51203 | `CHANNEL_CONFIG_INVALID` | 400 | 渠道配置不合法 |
| 51204 | `CHANNEL_ROUTE_INVALID` | 400 | 渠道路由不合法 |
| 51206 | `CHANNEL_ACCOUNT_IDENTITY_MISMATCH` | 409 | 渠道账号身份不匹配 |
| 51207 | `CHANNEL_ACCOUNT_ID_RETIRED` | 409 | 已退役账号 ID 不能复用 |
| 51208 | `CHANNEL_ACCOUNT_DISABLED` | 409 | 渠道账号已停用 |
| 51209 | `CHANNEL_ACCOUNT_REMOVED` | 409 | 渠道账号已移除 |
| 51210 | `CHANNEL_ACCESS_REVOKED` | 403 | 渠道访问已撤销 |
| 51212 | `CHANNEL_CREDENTIALS_UNAVAILABLE` | 503 | 渠道凭据不可用 |
| 51213 | `CHANNEL_AUTH_FAILED` | 401 | 渠道认证失败 |
| 51214 | `CHANNEL_CONNECTION_FAILED` | 502 | 渠道连接失败 |
| 51215 | `CHANNEL_CONNECTION_REPLACED` | 409 | 渠道连接已替换 |
| 51216 | `CHANNEL_MESSAGE_INVALID` | 400 | 渠道消息不合法 |
| 51217 | `CHANNEL_CALLBACK_CACHE_FULL` | 503 | 渠道回调缓存已满 |
| 51218 | `CHANNEL_INGRESS_FAILED` | 500 | 渠道接收失败 |
| 51219 | `CHANNEL_MESSAGE_ID_CONFLICT` | 409 | 渠道消息身份冲突 |
| 51221 | `CHANNEL_RUN_CONTROL_FORBIDDEN` | 403 | 不允许控制其他来源任务 |
| 51222 | `CHANNEL_INPUT_EMPTY` | 400 | 渠道消息为空 |
| 51223 | `CHANNEL_INPUT_TOO_LARGE` | 413 | 渠道输入过大 |
| 51224 | `CHANNEL_QUEUE_FULL` | 409 | 渠道队列已满 |
| 51225 | `CHANNEL_INGRESS_RECORD_LIMIT` | 409 | 渠道接收记录超过限额 |
| 51226 | `CHANNEL_MESSAGE_UNSUPPORTED` | 400 | 不支持渠道消息类型 |
| 51227 | `CHANNEL_REPLY_ACK_TIMEOUT` | 504 | 渠道回复确认超时 |
| 51228 | `CHANNEL_REPLY_REJECTED` | 502 | 渠道回复被拒绝 |
| 51229 | `CHANNEL_REPLY_OUTCOME_UNKNOWN` | 502 | 渠道回复结果未知 |
| 51230 | `CHANNEL_DELIVERY_FAILED` | 502 | 渠道投递失败 |
| 51231 | `CHANNEL_ACCOUNT_RECONFIGURED` | 409 | 渠道账号的机器人配置已更换 |

<a id="51300"></a>

## 附件

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51301 | `ATTACHMENT_INVALID` | 400 | 附件 ID、格式或内容不合法 |
| 51302 | `ATTACHMENT_TOO_LARGE` | 413 | 附件超过字节限制 |
| 51303 | `ATTACHMENT_LIMIT_EXCEEDED` | 400 | 单次附件数量或大小超限 |
| 51304 | `ATTACHMENT_NOT_FOUND` | 404 | 附件不存在、尚未就绪或归属不符 |
| 51305 | `ATTACHMENT_ALREADY_BOUND` | 409 | 已发送附件不能单独删除 |
| 51306 | `MODEL_IMAGE_UNSUPPORTED` | 400 | 当前模型不支持图片输入 |
| 51307 | `ATTACHMENT_STORAGE_FULL` | 507 | 附件存储空间不足，请释放空间后重试 |
| 51308 | `ATTACHMENT_READ_UNAVAILABLE` | 400 | 当前无法读取文件附件，请选择支持工具调用的模型并检查附件工具权限 |

<a id="51400"></a>

## 存储

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51401 | `STORAGE_LOCKED` | 503 | 存储被其他实例锁定 |
| 51402 | `STORAGE_OPEN_FAILED` | 503 | 存储打开失败 |
| 51403 | `STORAGE_VERSION_UNSUPPORTED` | 503 | 存储版本不受支持 |
| 51406 | `STORAGE_ID_CONFLICT` | 409 | 存储实体 ID 冲突 |
| 51407 | `STORAGE_HOME_INVALID` | 400 | 存储根目录不合法 |
| 51408 | `STORAGE_PERMISSION_DENIED` | 403 | 存储访问被拒绝 |
| 51409 | `STORAGE_IDENTITY_MISMATCH` | 500 | 存储身份不匹配 |
| 51410 | `STORAGE_CONSISTENCY_ERROR` | 500 | 存储一致性异常 |

<a id="51500"></a>

## Trace

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51501 | `TRACE_NOT_FOUND` | 404 | 观察链路或 Span 不存在 |
| 51502 | `TELEMETRY_UNAVAILABLE` | 503 | 本地观察存储不可用 |
| 51503 | `TELEMETRY_BUSY` | 503 | 观察查询或清除通道忙 |

<a id="51600"></a>

## 会话计划文档

| 数字码 | 内部标识 | HTTP | 含义 |
| --- | --- | --- | --- |
| 51601 | `PLAN_NOT_FOUND` | 404 | 计划不存在或不属于当前会话 |
| 51602 | `PLAN_VERSION_CONFLICT` | 409 | 计划修订冲突，请重新读取 |
| 51603 | `PLAN_INVALID` | 400 | 计划文件或元数据无效 |
| 51604 | `PLAN_LIMIT_EXCEEDED` | 400 | 计划数量或正文大小超过上限 |
| 51605 | `PLAN_UNAVAILABLE` | 503 | 会话计划存取不可用 |
| 51606 | `PLAN_OUTPUT_LIMIT` | 400 | 计划全文超过工具输出上限 |
| 51607 | `PLAN_FORBIDDEN` | 403 | 当前任务不能访问会话计划 |

<a id="51700"></a>

## 系统设置与更新检查

| 数字码 | 内部标识 | HTTP | 含义 |
| --- | --- | --- | --- |
| 51701 | `SYSTEM_SETTINGS_UNAVAILABLE` | 503 | 当前 Gateway 未提供系统设置 |
| 51702 | `KEIKO_UPDATE_PREFERENCES_INVALID` | 400 | 更新偏好不可读取或格式无效 |
| 51703 | `KEIKO_UPDATE_PREFERENCES_BUSY` | 409 | 更新偏好正在保存，请稍后重试 |
| 51704 | `KEIKO_UPDATE_PREFERENCES_WRITE_FAILED` | 503 | 更新偏好保存失败，请检查文件权限 |
| 51705 | `KEIKO_UPDATE_REGISTRY_INVALID` | 400 | 更新源无效或不支持其协议 |
| 51706 | `KEIKO_REGISTRY_AUTH_INVALID` | 400 | 更新源认证配置无效 |
| 51707 | `KEIKO_REGISTRY_AUTH_REQUIRED` | 502 | 更新源拒绝访问（HTTP 401/403），请检查下载源和文件访问权限 |
| 51708 | `KEIKO_UPDATE_DOWNLOAD_FAILED` | 502 | 无法连接更新源，请稍后重试 |
| 51709 | `KEIKO_UPDATE_REGISTRY_NOT_FOUND` | 502 | 更新源中找不到包或通道，或当前账号无访问权限 |
| 51710 | `KEIKO_UPDATE_CHANNEL_NOT_FOUND` | 502 | 更新通道不可用 |
| 51711 | `KEIKO_UPDATE_INVALID_VERSION` | 502 | 无法确定有效版本，请检查当前版本和更新源 |
| 51712 | `KEIKO_UPDATE_INVALID_RESULT` | 502 | 更新源返回的版本元数据无效 |
| 51713 | `KEIKO_UPDATE_DOWNLOAD_INVALID` | 502 | 更新源返回了无效地址 |
| 51714 | `KEIKO_UPDATE_CHECK_TIMEOUT` | 504 | 检查更新超时，请稍后重试 |
| 51715 | `KEIKO_UPDATE_BUSY` | 409 | 更新进程尚未退出或 Gateway 仍有未结束任务 |
| 51716 | `KEIKO_UPDATE_UNSUPPORTED_INSTALLATION` | 409 | 安装归属、权限或系统任务环境不支持页面更新 |
| 51717 | `KEIKO_UPDATE_STATE_INVALID` | 503 | 更新记录、锁或进程身份无法确认 |
| 51718 | `KEIKO_UPDATE_COMMAND_FAILED` | 503 | 更新命令失败，请检查结果和日志 |
| 51719 | `KEIKO_UPDATE_TARGET_CHANGED` | 409 | 更新源、通道或目标版本变化，请重新检查更新 |

仓库认证失败不返回 HTTP 401，不应触发 Gateway Token 退出。检查失败保留页面已保存的通道；接口与版本比较语义见[系统设置 API](./gateway.md#7-读取系统设置)。

`51707` 表示远端下载源返回 HTTP 401 或 403，不能据此判断请求访问了 npm，也不能证明该对象存在。页面 OSS 检查（包括历史 SEA）默认匿名访问，受限源只读取显式 `KEIKO_REGISTRY_AUTH`，不读取用户 npm 认证；历史 SEA CLI 的旧归档下载另保留原认证兼容逻辑。来源选择与凭据规则见[系统更新设置](../../configuration.md#系统更新设置)。

<a id="51800"></a>

## 共享业务操作

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51801 | `JOB_NOT_FOUND` | 404 | 业务操作不存在 |
| 51802 | `JOB_CONFLICT` | 409 | 业务操作正在执行或不允许此动作 |
| 51803 | `JOB_TYPE_UNSUPPORTED` | 409 | 业务操作类型不受支持 |
| 51804 | `JOB_FACTS_CONFLICT` | 409 | 操作范围与当前事实不一致 |
| 51805 | `JOB_INTERRUPTED` | 409 | 操作中断，请核对后重试 |

<a id="51900"></a>

## Git 提交与推送

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 51901 | `GIT_UNAVAILABLE` | 503 | Git 不可用或无法读取仓库状态 |
| 51902 | `GIT_REPOSITORY_ROOT_REQUIRED` | 400 | 查看改动、提交和推送需要 Git 仓库根目录 |
| 51903 | `GIT_CONFLICTS` | 409 | 存在未解决的冲突 |
| 51904 | `GIT_NOTHING_TO_COMMIT` | 409 | 没有可提交的改动 |
| 51905 | `GIT_DETACHED_HEAD` | 409 | 当前不在分支上或尚无提交，不能推送 |
| 51906 | `GIT_REMOTE_NOT_FOUND` | 400 | 远端仓库不存在 |
| 51907 | `GIT_UPSTREAM_NOT_CONFIGURED` | 409 | 当前分支未配置上游，请选择远端 |
| 51908 | `GIT_COMMIT_FAILED` | 409 | Git 提交失败 |
| 51909 | `GIT_INDEX_SYNC_FAILED` | 500 | 提交已创建，但暂存区同步失败 |
| 51910 | `GIT_PUSH_FAILED` | 502 | Git 推送失败 |
| 51911 | `GIT_OPERATION_BUSY` | 409 | 目录仍有任务执行或 Git 操作进行中 |
| 51912 | `GIT_CHANGE_NOT_FOUND` | 404 | 该文件当前没有未提交的改动 |

`GIT_OPERATION_BUSY` 保留用于兼容旧版 Gateway。当前版本不再因目录有任务执行而拒绝提交或推送。

消息只含固定说明或按有限特征归纳的处理建议，不返回 Git 或钩子的原始输出。提交信息生成复用 `MODEL_*` 与 `TOOL_CANCELLED`，接口见 [Git 提交与推送](./git.md)。

表中登记某个领域原因，只表示该异常进入 HTTP 失败出口时有稳定编号，不新增接口或驱动入口。SSE 和已持久化 Run 不根据此表重写历史。

<a id="52000"></a>

## 实例级秘密保险库

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52001 | `VAULT_UNAVAILABLE` | 503 | 保险库配置或密文不可用 |
| 52002 | `VAULT_LOCKED` | 409 | 保险库已锁定 |
| 52003 | `VAULT_UNLOCK_FAILED` | 403 | 保险库口令不正确 |
| 52004 | `VAULT_ALREADY_INITIALIZED` | 409 | 保险库已经初始化 |
| 52005 | `VAULT_NOT_INITIALIZED` | 409 | 保险库尚未初始化 |
| 52006 | `VAULT_ITEM_NOT_FOUND` | 404 | 秘密记录不存在 |
| 52007 | `VAULT_SECRET_INPUT_REQUIRED` | 400 | 本次审批缺少必要的安全输入 |
| 52008 | `VAULT_NAME_CONFLICT` | 409 | 保险库记录名称已存在 |

保险库设置接口见[实例级密码保险库](./vault.md)，一次性审批输入见[人工审批](./approvals.md)。错误消息和诊断不得包含口令、秘密、密钥材料或密文正文。

<a id="52100"></a>

## 整机数据备份与恢复

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52101 | `BACKUP_BUSY` | 409 | 当前有其他备份或恢复操作正在进行，请稍后重试 |
| 52102 | `BACKUP_PASSPHRASE_REQUIRED` | 400 | 该备份已加密，请提供 8 到 1024 个字符的备份口令 |
| 52103 | `BACKUP_PASSPHRASE_INVALID` | 403 | 备份口令不正确或归档内容已被篡改 |
| 52104 | `BACKUP_ARCHIVE_INVALID` | 400 | 备份归档格式无效、已损坏或校验不通过 |
| 52105 | `BACKUP_VERSION_INCOMPATIBLE` | 409 | 备份由更新版本的 Keiko 或不兼容数据库结构生成，无法导入当前版本 |
| 52106 | `BACKUP_SESSION_NOT_FOUND` | 404 | 备份上传或预检会话不存在或已过期 |
| 52107 | `BACKUP_FAILED` | 500 | 备份导出或恢复准备失败 |

接口契约与目录边界见[整机数据备份与导入恢复 API](./backups.md)。错误消息与诊断日志不得包含备份口令、凭据或密钥材料。

<a id="52200"></a>

## 会话任务组

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52201 | `TASK_GROUP_NOT_FOUND` | 404 | 任务组不存在或不属于当前会话 |
| 52202 | `TASK_GROUP_CONFLICT` | 409 | 任务组状态已变化或已结束，无法继续修改 |
| 52203 | `TASK_GROUP_CURSOR_INVALID` | 409 | 任务列表已变化，请重新读取第一页 |

任务组工具与查询接口见 [Run API](./runs.md#任务-todo-规划会话任务组) 与 [Session API](./sessions.md#会话任务组只读查询)。

<a id="52300"></a>

## 认证、用户与角色权限管理

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52301 | `PERMISSION_DENIED` | 403 | 当前账号缺少执行此操作的权限 |
| 52302 | `AUTH_INVALID_CREDENTIALS` | 401 | 账号或密码不正确 |
| 52303 | `USER_DISABLED` | 403 | 当前账号已被禁用 |
| 52304 | `AUTH_RATE_LIMITED` | 429 | 登录尝试过于频繁，请稍后再试 |
| 52305 | `AUTH_ALREADY_INITIALIZED` | 409 | 用户管理已经初始化，无法重复初始化 |
| 52306 | `AUTH_NOT_INITIALIZED` | 409 | 用户管理尚未初始化，请先创建首个管理员 |
| 52307 | `USER_NOT_FOUND` | 404 | 用户不存在 |
| 52308 | `USER_ID_CONFLICT` | 409 | 用户 ID 已存在或与其他用户标识冲突 |
| 52309 | `USERNAME_CONFLICT` | 409 | 用户名已存在或与其他用户标识冲突 |
| 52310 | `ROLE_NOT_FOUND` | 404 | 角色不存在 |
| 52311 | `ROLE_NAME_CONFLICT` | 409 | 角色名称已存在 |
| 52312 | `ROLE_ADMIN_PROTECTED` | 409 | 内置管理员角色受系统保护，不可删除或修改权限 |
| 52313 | `ROLE_IN_USE` | 409 | 该角色仍有绑定用户，无法删除 |
| 52314 | `LAST_ADMIN_PROTECTED` | 409 | 至少需要保留一名启用状态的管理员账号 |
| 52315 | `PASSWORD_POLICY_VIOLATION` | 400 | 密码长度需在 8 到 128 个字符之间且不能包含控制字符 |

完整接口契约与权限点目录见 [认证、用户与角色权限管理 API](./rbac.md)。

<a id="52400"></a>

## 托管浏览器

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52401 | `BROWSER_NOT_AVAILABLE` | 503 | 托管浏览器环境不可用 |
| 52402 | `BROWSER_NOT_RUNNING` | 409 | 托管浏览器尚未运行 |
| 52403 | `BROWSER_BUSY` | 409 | 托管浏览器正在被接管或切换控制权 |
| 52404 | `BROWSER_TAKEOVER_REQUIRED` | 403 | 当前连接未持有浏览器控制权 |
| 52405 | `BROWSER_STREAM_TICKET_INVALID` | 401 | 画面连接票据无效或已过期 |
| 52406 | `BROWSER_PAGE_CHANGED` | 409 | 浏览器页面已变化，请等待最新画面 |
| 52407 | `BROWSER_PROCESS_FAILED` | 500 | 托管浏览器启动、运行或回收失败 |
| 52408 | `BROWSER_STREAM_LIMIT` | 429 | 浏览器画面连接或票据已达上限 |
| 52409 | `BROWSER_INSTALL_FAILED` | 500 | 内置浏览器下载、校验或解压失败 |

<a id="52500"></a>

## 工作区终端

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52501 | `TERMINAL_TICKET_INVALID` | 401 | 终端连接票据无效或已过期 |
| 52502 | `TERMINAL_LIMIT` | 429 | 终端会话已达上限，请关闭不用的终端 |
| 52503 | `TERMINAL_SESSION_ENDED` | 410 | 原终端会话已结束，重新连接会在当前标签打开新会话 |

<a id="52600"></a>

## 控制面事件流

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52601 | `STREAM_TICKET_INVALID` | 401 | 事件流连接票据无效或已过期 |
| 52602 | `STREAM_LIMIT` | 429 | 事件流连接或待用票据已达上限 |

<a id="52700"></a>

## 自动化

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52701 | `AUTOMATION_NOT_FOUND` | 404 | 自动化规则不存在 |
| 52702 | `AUTOMATION_LOG_NOT_FOUND` | 404 | 自动化执行日志不存在 |
| 52703 | `AUTOMATION_SCHEDULE_INVALID` | 400 | 自动化调度计划配置不合法 |
| 52704 | `AUTOMATION_TIMEZONE_INVALID` | 400 | 自动化时区不合法 |
| 52705 | `AUTOMATION_ONE_SHOT_IN_PAST` | 400 | 一次性计划触发时间必须晚于当前时间 |
| 52706 | `AUTOMATION_DST_NONEXISTENT` | 400 | 所选本地时间落在夏令时不存在时段，请重新选择 |
| 52707 | `AUTOMATION_STATE_CONFLICT` | 409 | 当前自动化规则状态不允许此操作 |
| 52708 | `AUTOMATION_BUSY` | 409 | 自动化规则仍有未结束的执行任务 |
| 52709 | `AUTOMATION_TARGET_LOCKED` | 409 | 已创建专属会话后不可修改执行智能体、项目或会话模式，请新建规则 |
| 52710 | `AUTOMATION_SESSION_UNAVAILABLE` | 409 | 自动化专属会话不可用或已被删除 |
| 52711 | `AUTOMATION_FORBIDDEN` | 403 | 无权操作该自动化规则 |
| 52712 | `AUTOMATION_REAL_USER_REQUIRED` | 403 | 自动化仅支持真实登录账号使用，不支持 Gateway Token |
| 52713 | `AUTOMATION_OPTIMIZE_BUSY` | 429 | 草稿优化正在进行中，请稍候 |
| 52714 | `AUTOMATION_OPTIMIZE_TIMEOUT` | 504 | 草稿优化超时，请稍后重试 |
| 52715 | `AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED` | 428 | 高频执行会显著增加模型与存储消耗，请确认后再启用 |

<a id="52800"></a>

## 本地沙盒

| code | 内部标识 | HTTP | 默认说明 |
| --- | --- | --- | --- |
| 52801 | `SANDBOX_PLATFORM_UNSUPPORTED` | 400 | 当前服务运行平台不支持沙盒执行模式 |
| 52802 | `SANDBOX_UNAVAILABLE` | 503 | 沙盒执行环境当前不可用 |
| 52803 | `SANDBOX_EXECUTION_MODE_MISMATCH` | 409 | 会话执行模式与智能体当前配置不一致，请新建会话 |
| 52804 | `SANDBOX_AGENT_BUSY` | 409 | 智能体仍有在途任务、渠道绑定或自动化规则，暂不可切换执行模式 |
| 52805 | `SANDBOX_CAPACITY_EXCEEDED` | 503 | 沙盒计算并发已满，请稍后重试 |
| 52806 | `SANDBOX_QUOTA_EXCEEDED` | 413 | 沙盒文件超过单次数量或大小限制 |
| 52807 | `SANDBOX_FILE_DELIVERY_FAILED` | 500 | 工具结果已返回，但沙盒文件提交失败 |
