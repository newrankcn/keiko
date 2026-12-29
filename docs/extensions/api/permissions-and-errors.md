# 权限与错误

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## 权限目录

Host 扩展复用 Keiko 统一 RBAC 权限目录，通过**显式白名单机制**只开放以下 9 项业务权限点。未列入白名单的系统控制面与高危权限（`user:manage`、`role:manage`、`extension:manage`、`vault:manage`、`system:manage`、`file_manager:read`、`file_manager:write`、`git:write`）默认不可授予扩展；与 HTTP `authenticatedOnly` 对齐的基础只读操作（如 `gateway.getStatus`、`agents.list/get`、`sessions.list/get`、`runs.get/listEvents`、`projects.list/get`、`skills.list`、`models.providers.list`、`mcp.*.list/get`、`telemetry.*` 等）不设独立权限点。

| 权限 | 覆盖范围 |
| --- | --- |
| `chat:write` | 会话创建/更新/删除、Run 启停/编辑/继续/取消/恢复、输入队列控制、回答提问、对话附件及会话文件上传、原生目录选择 |
| `chat:approve` | 提交真实用户的工具调用审批决定 |
| `chat:full_access` | 新建/更新会话启用或继承免审批 Full 模式、在 Full 会话上发起或恢复执行及以 Full 模式访问目录（高危） |
| `project:write` | 项目增删改、Git 工作树创建/预览/删除及原生目录选择 |
| `agent:manage` | Agent 增删改、模型绑定、访问模式、工作约定、Agent 删除预览/执行/重试/取消及原生目录选择 |
| `provider:manage` | 模型供应商与模型的增删改和远端发现 |
| `mcp:manage` | MCP Server 增删改、连通性测试及工具目录刷新 |
| `memory:manage` | Agent 记忆与历史读取、文档编辑/删除、召回审计及记忆整理（读写统一归此权限，与 HTTP RBAC 一致） |
| `channel:manage` | 渠道账号状态查询、企业微信配置修改及凭据保存/删除（读写统一归此权限，与 HTTP RBAC 一致） |

权限互不隐含；例如 `agent:manage` 不授予 `provider:manage`，`chat:write` 不授予 `chat:approve` 或 `chat:full_access`。`workspace.pickDirectory` 与 HTTP 路由一致，满足 `chat:write`、`project:write` 或 `agent:manage` 任一即可。

> **权限校验与旧名兼容说明**：扩展侧权限默认开启严格校验（`EXTENSION_ENFORCE_PERMISSIONS = true`）——调用需要权限点的业务 API 时，扩展必须在清单 `keiko.permissions` 声明并获批对应白名单权限，否则在子进程与父进程两侧均拦截并返回 `PERMISSION_DENIED`，`ctx.permissions.has()` 仅对已声明且获批的白名单权限返回 `true`。为保障存量安装记录平滑读取，安装与存量记录校验仍兼容旧版权限别名映射（如 `agents.write` 映射至 `agent:manage`，基础只读旧名如 `agents.read`、`gateway.read` 映射为无需权限点），白名单外的高危控制面权限始终在安装和运行两侧严格禁止。

贡献注册、自己扩展的命令/RPC 桥和 SecretStorage 不使用任意资源权限，而按本扩展归属与清单核验。系统更新、全局 Trace 清除、保险库、用户/角色和 Extension 安装管理由认证后的管理 HTTP 接口及主 CLI 承担，不能通过导入后台 API 获取。

Host 与 Client 通过 `activate(ctx)` 获得本域能力。`ctx.permissions.has` 仅在 Host 域查询已批准的白名单权限，Client 域无受管业务权限（恒返回 `false`）。当 Client 通过 `ctx.commands.execute` 调用同包 Host 命令时，HTTP 入口仅要求已登录（`authenticatedOnly`），父进程会按在途调用关联当前登录主体并**严格校验用户的 RBAC 权限**（含 `chat:full_access` 边界），缺少权限时返回 `PERMISSION_DENIED`；对当前环境未提供的能力返回 `FEATURE_UNSUPPORTED`。

模型工具回调及其异步调用链通过 `ctx.api` 发起请求时，Gateway 核验在途 `callId`、实例和代际。工具没有可核验的用户主体，仅允许不需要权限点的基础只读操作。即使扩展已获批某项管理权限、工具调用经人工批准或当前为 Full，也不能借此调用写入或受限查询。旧调用、归属不符或越权返回 `PERMISSION_DENIED`。

权限不覆盖业务检查：目录授权、当前 Session 来源、修订、占用、审批有效性及 Agent 删除范围仍由统一业务服务裁决。后台扩展与浏览器代码为受信代码，能力声明不等于操作系统沙箱。

## KeikoError

```ts
/** 跨传输保持稳定的公开错误；details 仅包含可公开核对的信息。 */
export interface KeikoErrorDetails {
  code: string;
  message: string;
  operationId?: string;
  outcome: 'not-dispatched' | 'known' | 'unknown';
  details?: JsonValue;
}
```

`KeikoError` 可用 `import type` 引入。处理 `catch` 中的未知值时，先检查对象字段，再根据 `code` 和 `outcome` 分支。宿主调用桥保留 `operationId` 和可公开的 `details`，便于追踪调用。

| code | 语义与处理 |
| --- | --- |
| EXTENSION_MODULE_INVALID | 构建产物引用了类型包的运行时入口，或入口和浏览器资源图无效。使用 `import type` 引入声明 |
| EXTENSION_NOT_READY | 该操作需要活动实例，例如命令调用、写入或流式订阅 |
| EXTENSION_ACTIVATION_FAILED / EXTENSION_ACTIVATION_TIMEOUT | 访问激活失败的候选时读取扩展诊断，确认目标配置及加载状态 |
| EXTENSION_ACTIVATION_STALE | 旧实例/页面引用已失效，停止使用，不重发原写入 |
| EXTENSION_CONTRIBUTION_INVALID | 清单与实现不匹配、未声明 ID 或重复绑定；拒绝激活并回收本次注册 |
| PERMISSION_DENIED | 未批准所需能力，不自动扩权 |
| INVALID_ARGUMENTS | 输入或 Schema 校验失败，修正后提交 |
| FEATURE_UNSUPPORTED | 当前运行环境或宿主未提供所需能力/原生交互 |
| API_VERSION_UNSUPPORTED | 宿主/API 范围不匹配，拒绝激活 |
| CALL_TIMEOUT / CALL_CANCELLED / EXTENSION_CALL_TIMEOUT | 等待超时或取消，查看 `outcome` 确认分发状态 |
| EXTENSION_CALL_FAILED | 命令或 RPC 的处理器抛出普通异常，`message` 携带可展示的错误信息 |
| OPERATION_OUTCOME_UNKNOWN | 写入分发后结果无法核实，按原键和业务引用查询事实 |
| MESSAGE_TOO_LARGE | 请求、响应、深度或二进制预算超限，不截断 |
| WORKSPACE_BUSY / SESSION_BUSY | 当前生命周期/并发冲突，先查占用 |
| IDEMPOTENCY_CONFLICT | 同一键提交了不同业务载荷（含附件换序），不能直接换键重试 |
| ATTACHMENT_INVALID / ATTACHMENT_TOO_LARGE / ATTACHMENT_LIMIT_EXCEEDED | 核对来源、内容和本次上传或整条消息限制，IPC 仍有独立预算 |
| ATTACHMENT_NOT_FOUND | 检查会话归属及受理状态，未受理的暂存副本不可下载；先核对原提交再决定是否补传 |
| ATTACHMENT_STORAGE_FULL | 释放实际存储空间后重试；不必为历史文件数新建会话 |
| ATTACHMENT_READ_UNAVAILABLE | 选用支持工具调用的模型，检查附件读取工具权限 |
| MODEL_IMAGE_UNSUPPORTED | 仅对图片和含原生图片的有效上下文检查视觉能力 |

领域错误继续采用明确的已登记名称，例如 MODEL_IN_USE、MCP_SERVER_IN_USE、QUESTION_CONFLICT、JOB_CONFLICT。不得把所有失败合并成 EXTENSION_CALL_FAILED 而丢失业务冲突信息。旧 EXTENSION 前缀的开发错误在切换时映射至本版错误；HTTP 业务数字码仍由传输适配器维护。

## 取消、重试和未知结果

`outcome` 为 `not-dispatched` 表示对应操作尚未分发。`known` 表示已收到失败结果，业务状态以错误信息或实际查询为准。`unknown` 表示目前无法确认结果。命令和 RPC 已分发但遇到超时或断连时，用 `unknown` 提示调用方核对业务状态。

模型工具不会直接交付回调抛出的异常正文。Host 命令处理器抛出的 `Error.message` 会随结构化错误交付给调用方。错误消息使用可向用户展示的业务提示。

SDK 不自动重试写入。对支持幂等的方法，作者为一次提交生成并保存稳定键；结果未知先读原实体或 Job，确认需要重试时沿用原键。不支持幂等的写方法必须先核对事实，不能通过全局 retry 开关自动重放。

Agent 删除、配置在线应用等方法的错误 details 可包含脱敏 Job 或已保存修订，方便区分“保存成功、在线应用失败”与“完全未执行”。新实例、进程存活或请求已发送都不能清除未知事实。
