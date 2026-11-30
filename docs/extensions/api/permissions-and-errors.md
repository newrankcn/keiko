# 权限与错误

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## 权限目录

| 权限 | 覆盖范围 |
| --- | --- |
| agents.read / agents.write | Agent 摘要、配置、工作约定及相关 Agent 删除 Job；写能力包含创建、配置、删除 |
| sessions.read / sessions.write | 会话、历史、计划与输入队列读取；会话创建、编辑、删除、主会话控制 |
| runs.read / runs.write | Run 与事件读取；创建、编辑、继续、取消、恢复及输入队列控制 |
| approvals.resolve | 提交真实用户的审批决定 |
| questions.answer | 提交真实用户的答案或明确跳过 |
| projects.read / projects.write | 项目资料读取及管理 |
| workspace.read / workspace.write | 受授权目录的 Git 状态、路径候选、文本预览；工作树创建与删除 |
| workspace.select | 用户发起的原生目录选择 |
| skills.read | Agent 有效技能摘要及诊断 |
| models.read / models.write | 模型供应商与模型的脱敏读取、管理和远端发现 |
| mcp.read / mcp.write | MCP Server、缓存工具读取；配置、测试和发现 |
| memory.read / memory.write | Agent 记忆及历史管理读取；Markdown、整理任务和来源控制 |
| channels.read / channels.write | 渠道账号状态及普通配置读取；普通配置和在线应用 |
| channels.credentials.write | 渠道凭据保存和删除，只写不回显 |
| attachments.read / attachments.write | 图片限制及 Session 图片读取；受控上传 |
| telemetry.read | 指定 Run 关联的观察数据，受原归属裁剪 |

权限互不隐含；例如 runs.write 不授予 runs.read，models.write 不授予 agents.write，channels.write 不授予凭据写权限。安装器应明确展示缺少依赖读能力的功能约束，而不是静默补权限。

贡献注册、自己扩展的命令/RPC 桥和 SecretStorage 不使用任意资源权限，而按本扩展归属与清单核验。系统更新、全局 Trace 清除和 Extension 安装管理由认证后的管理 HTTP 接口及主 CLI 承担，不能通过导入后台 API 获取。

Host 与 Client 通过 `activate(ctx)` 获得本域能力。`ctx.permissions.has` 查询已批准的受管权限。宿主对缺少的权限返回 `PERMISSION_DENIED`，对当前环境未提供的能力返回 `FEATURE_UNSUPPORTED`。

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
| IDEMPOTENCY_CONFLICT | 同一键提交了不同业务载荷，不能直接换键重试 |

领域错误继续采用明确的已登记名称，例如 MODEL_IN_USE、MCP_SERVER_IN_USE、QUESTION_CONFLICT、JOB_CONFLICT。不得把所有失败合并成 EXTENSION_CALL_FAILED 而丢失业务冲突信息。旧 EXTENSION 前缀的开发错误在切换时映射至本版错误；HTTP 业务数字码仍由传输适配器维护。

## 取消、重试和未知结果

`outcome` 为 `not-dispatched` 表示对应操作尚未分发。`known` 表示已收到失败结果，业务状态以错误信息或实际查询为准。`unknown` 表示目前无法确认结果。命令和 RPC 已分发但遇到超时或断连时，用 `unknown` 提示调用方核对业务状态。

Host 处理器抛出的 `Error.message` 会随结构化错误交付给调用方。错误消息使用可向用户展示的业务提示。

SDK 不自动重试写入。对支持幂等的方法，作者为一次提交生成并保存稳定键；结果未知先读原实体或 Job，确认需要重试时沿用原键。不支持幂等的写方法必须先核对事实，不能通过全局 retry 开关自动重放。

Agent 删除、配置在线应用等方法的错误 details 可包含脱敏 Job 或已保存修订，方便区分“保存成功、在线应用失败”与“完全未执行”。新实例、进程存活或请求已发送都不能清除未知事实。
