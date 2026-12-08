# 项目、工作目录、模型与 MCP

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## Projects 与 Worktrees

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| projects.list(query: ProjectQuery) | ListResult<Project> | 基础只读；按 Agent 范围查询 |
| projects.get(projectId: string) | Project | 基础只读 |
| projects.create(input: CreateProjectInput) | Project | project:write；登记目录与资料 |
| projects.update(projectId: string, input: UpdateProjectInput) | Project | project:write；只合并提交字段 |
| projects.delete(projectId: string) | void | project:write；归属会话受统一占用与删除规则约束 |
| worktrees.list(projectId: string) | ProjectWorktrees | 基础只读；包含支持状态、建议路径和工作树状态 |
| worktrees.create(projectId: string, input: CreateProjectWorktreeInput) | GitWorktree | project:write；新分支和目标目录校验 |
| worktrees.previewDeletion(projectId: string, input: WorktreeTarget) | WorktreeRemovalPreview | project:write；input.path 指向目标工作树 |
| worktrees.delete(projectId: string, input: RemoveProjectWorktreeInput) | void | project:write；确认预览修订后无 force 删除 |

Project 不提供任意目录读写授权。Run 准备到提交之间项目目录或会话位置变化必须拒绝；同 Session 单活跃规则不变。删除项目不等于删除物理目录。

工作树以 Git 事实确认归属，不维护第二套工作树数据库。创建和删除按同一仓库串行；活动执行、会话、引用及本地更改由预览处理器核验。外部写入与 Git/SQLite 不构成跨系统原子事务。

## Workspace 与 Skills

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| workspace.getGitStatus(input: WorkspaceTarget) | GitStatus | 基础只读（以 full 模式浏览目录另需 chat:full_access） |
| workspace.listFileMentions(input: FileMentionQuery) | FileMentionList | 基础只读（以 full 模式浏览目录另需 chat:full_access）；有界路径候选，不读取正文 |
| workspace.previewFile(input: FilePreviewInput) | FilePreview | 基础只读（以 full 模式浏览目录另需 chat:full_access）；目录和文件授权、大小及类型限制 |
| workspace.pickDirectory(input: PickDirectoryInput) | DirectoryPickResult | chat:write \| project:write \| agent:manage；必须有明确用户交互 |
| skills.list(agentId: string, input: SkillQuery) | SkillListResponse | 基础只读（以 full 模式解析目录另需 chat:full_access）；只读摘要和诊断 |

WorkspaceTarget 包含 agentId、path 及可选 sessionId/permissionMode；已有会话的有效偏好由宿主解析，草稿才使用显式权限偏好。FileMentionQuery 另有 query，FilePreviewInput 明确 directory/filePath。类型化 API 不接受任意授权快照、相对越界路径或由扩展自行声明的 Full access。

目录选择是本机 UI 能力，宿主不支持时抛出 FEATURE_UNSUPPORTED；远程地址不意味着可以选择远端任意路径。技能只返回摘要，不触发模型调用或自动放开文件读取。

## Models

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| models.providers.list() | ListResult<ModelProviderView> | 基础只读；脱敏摘要 |
| models.providers.create(input: CreateModelProviderInput) | ModelProviderView | provider:manage |
| models.providers.update(providerId: string, input: UpdateModelProviderInput) | ModelProviderView | provider:manage；凭据只写，返回掩码/是否配置 |
| models.providers.delete(providerId: string) | void | provider:manage；受 Agent 引用约束 |
| models.providers.discover(providerId: string) | ListResult<DiscoveredModel> | provider:manage；连接远端供应商 |
| models.create(providerId: string, input: CreateModelConfigInput) | ModelConfigView | provider:manage |
| models.update(providerId: string, modelId: string, input: UpdateModelConfigInput) | ModelConfigView | provider:manage |
| models.delete(providerId: string, modelId: string) | void | provider:manage |
| models.getThinkingDefaults(providerId: string, modelId: string) | ModelThinkingDefaults | 基础只读 |

敏感凭据的只写规则属于新的公开契约，旧接口如会回显原值须在适配层补齐脱敏；不能因声明返回类型而放行原始 Key。模型能力、上下文窗口和思考等级由配置及供应商契约约束，未知用量返回 null。

模型更新不宣称具有操作幂等。取消或结果未知后先重读配置，不能以新创建方法自动修复失败。Agent 模型绑定属于 `agents.setModel`，权限为 `agent:manage`，不隐含 `provider:manage`。

## MCP

| 方法 | 返回类型 | 权限与行为 |
| --- | --- | --- |
| mcp.servers.list() | ListResult<McpServerView> | 基础只读；脱敏配置及状态 |
| mcp.servers.get(serverId: string) | McpServerDetails | 基础只读；配置与缓存工具摘要 |
| mcp.servers.create(input: CreateMcpServerInput) | McpServerView | mcp:manage |
| mcp.servers.update(serverId: string, input: UpdateMcpServerInput) | McpServerView | mcp:manage；expectedVersion、凭据只写 |
| mcp.servers.delete(serverId: string, input: DeleteMcpServerInput) | void | mcp:manage；expectedVersion 及活动引用保护 |
| mcp.servers.test(serverId: string) | McpConnectionResult | mcp:manage；有界连接测试 |
| mcp.tools.list(serverId: string) | McpToolCatalog | 基础只读；缓存目录与目录状态 |
| mcp.tools.refresh(serverId: string) | McpDiscoveryResult | mcp:manage；远端发现、结果及警告 |

管理端口不提供跳过模型工具链的 `mcp.tools.execute`。模型调用 MCP 工具继续在原 Run 上经过策略、审批、意图、执行和结果记录。配置更新与活动 Run 引用保护必须由统一服务处理，不能在扩展宿主中自行替换连接。
