# API 公共对象字段

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文按 Protocol 当前源码整理 HTTP 请求和响应中的共享对象。普通 JSON 外层固定为 `{ code, data, msg }`，下列对象均位于 `data` 内，或作为请求 body。字段“必有”表示不省略，类型中的 `null` 表示显式空值；可选字段可能不返回，不能把缺失计量补成 0。各接口的默认值、状态条件和约束以对应模块的请求表与行为说明为准。

[返回 API 总览](./README.md) · [数字错误码](./errors.md)

## 对象索引

- [TelemetryTracePage](#telemetrytracepage) · [TelemetrySpanPage](#telemetryspanpage) · [TelemetryEventPage](#telemetryeventpage)
- [AgentSummary](#agentsummary) · [AgentConfigurationView](#agentconfigurationview) · [AgentInstructionsDocument](#agentinstructionsdocument) · [UpdateAgentInstructionsInput](#updateagentinstructionsinput) · [UpdateAgentConfigurationInput](#updateagentconfigurationinput) · [CreateAgentInput](#createagentinput) · [AgentListResponse](#agentlistresponse) · [SkillSummary](#skillsummary) · [SkillDiagnostic](#skilldiagnostic) · [SkillListResponse](#skilllistresponse) · [GatewayStatusResponse](#gatewaystatusresponse) · [GatewayErrorData](#gatewayerrordata) · [GitStatus](#gitstatus)
- [DirectoryAccessContext](#directoryaccesscontext) · [FileMentionList](#filementionlist) · [FileMentionEntry](#filementionentry) · [FilePreview](#filepreview) · [Project](#project) · [CreateProjectInput](#createprojectinput)
- [UpdateProjectInput](#updateprojectinput) · [CreateSessionOptions](#createsessionoptions) · [UpdateSessionInput](#updatesessioninput) · [StartRunRequest](#startrunrequest) · [EditRunRequest](#editrunrequest) · [ContentReference](#contentreference) · [Session](#session) · [SessionListItem](#sessionlistitem)
- [SessionSummary](#sessionsummary) · [SessionCapabilities](#sessioncapabilities) · [SessionRouteResponse](#sessionrouteresponse) · [SessionMessageView](#sessionmessageview) · [Message](#message) · [Run](#run) · [RunHandle](#runhandle) · [RunAccessPolicy](#runaccesspolicy)
- [ConversationSnapshot](#conversationsnapshot) · [ConversationRunView](#conversationrunview) · [ConversationBlock](#conversationblock) · [ConversationToolView](#conversationtoolview) · [ConversationContextUsage](#conversationcontextusage) · [Approval](#approval) · [AuthorizationRequest](#authorizationrequest)
- [AuthorizationDecision](#authorizationdecision) · [ChatAttachment](#chatattachment) · [FileAttachment](#fileattachment) · [ImageAttachment](#imageattachment) · [ToolCall](#toolcall) · [ToolResult](#toolresult) · [ToolFileChange](#toolfilechange) · [ModelProviderView](#modelproviderview) · [ModelConfigView](#modelconfigview) · [ModelThinkingDefaults](#modelthinkingdefaults)
- [DiscoveredModel](#discoveredmodel) · [CreateModelProviderInput](#createmodelproviderinput) · [UpdateModelProviderInput](#updatemodelproviderinput) · [CreateModelConfigInput](#createmodelconfiginput) · [UpdateModelConfigInput](#updatemodelconfiginput) · [McpServerView](#mcpserverview) · [McpToolDescriptor](#mcptooldescriptor) · [McpTransportConfig](#mcptransportconfig)
- [CreateMcpServerInput](#createmcpserverinput) · [UpdateMcpServerInput](#updatemcpserverinput) · [ChannelAccountSummary](#channelaccountsummary) · [MemoryInfo](#memoryinfo) · [MemoryDocument](#memorydocument) · [MemoryDocumentSummary](#memorydocumentsummary)
- [MemoryMutationResult](#memorymutationresult) · [MemoryFragment](#memoryfragment) · [WriteMemoryDocumentInput](#writememorydocumentinput) · [RecallSearchInput](#recallsearchinput) · [RecallSearchResult](#recallsearchresult) · [HistorySearchInput](#historysearchinput) · [HistorySearchResult](#historysearchresult) · [RecallGetInput](#recallgetinput)
- [HistoryGetInput](#historygetinput) · [HistoryFragment](#historyfragment) · [MemoryExplainInput](#memoryexplaininput) · [MemoryExplanation](#memoryexplanation) · [MemoryEvidence](#memoryevidence) · [MemoryRecallAudit](#memoryrecallaudit) · [CreateCurationInput](#createcurationinput) · [ApplyCurationInput](#applycurationinput)
- [CurationJob](#curationjob) · [CurationJobSummary](#curationjobsummary) · [CurationCandidate](#curationcandidate) · [CurationPreview](#curationpreview) · [CurationControlSummary](#curationcontrolsummary) · [TelemetryTrace](#telemetrytrace) · [TelemetrySpan](#telemetryspan) · [TelemetryStatus](#telemetrystatus)
- [SessionPerformance](#sessionperformance) · [ExtensionListResponse](#extensionlistresponse) · [ExtensionView](#extensionview) · [ExtensionSetting](#extensionsetting) · [ExtensionManifest](#extensionmanifest) · [ExtensionInstallRequest](#extensioninstallrequest) · [ExtensionInstallPreview](#extensioninstallpreview)
- [ExtensionSettingsPatch](#extensionsettingspatch) · [ExtensionSettingsPatchResponse](#extensionsettingspatchresponse) · [ExtensionHostRestartRequest](#extensionhostrestartrequest) · [ExtensionHostOperationResponse](#extensionhostoperationresponse) · [ExtensionHostOperation](#extensionhostoperation) · [ExtensionHostStatus](#extensionhoststatus) · [ExtensionRemoveRequest](#extensionremoverequest) · [ExtensionClientCallRequest](#extensionclientcallrequest)
- [ExtensionClientCallResponse](#extensionclientcallresponse) · [ExtensionClientCatalog](#extensionclientcatalog) · [ExtensionClientCatalogEntry](#extensionclientcatalogentry) · [ExtensionClientModuleResource](#extensionclientmoduleresource) · [ExtensionConfiguration](#extensionconfiguration) · [ExtensionArtifact](#extensionartifact) · [ExtensionDiagnostic](#extensiondiagnostic)
- [JsonValue](#jsonvalue) · [SkillSource](#skillsource) · [GatewayRuntimeMetadata](#gatewayruntimemetadata) · [GatewayState](#gatewaystate) · [GatewayCapability](#gatewaycapability) · [ToolPolicyAction](#toolpolicyaction) · [SessionKey](#sessionkey)
- [ThinkingLevel](#thinkinglevel) · [SessionStatus](#sessionstatus) · [RunStatus](#runstatus) · [DmScope](#dmscope) · [RunExecutionSnapshot](#runexecutionsnapshot) · [ChannelPeer](#channelpeer) · [PeerKind](#peerkind)
- [MessageRole](#messagerole) · [AccessMode](#accessmode) · [AgentContextSnapshot](#agentcontextsnapshot) · [ContextDocument](#contextdocument) · [ContextDocumentKind](#contextdocumentkind) · [WorkingDirectorySnapshot](#workingdirectorysnapshot) · [ResourceAccessSnapshot](#resourceaccesssnapshot) · [McpRunSnapshot](#mcprunsnapshot)
- [SkillCatalogSnapshot](#skillcatalogsnapshot) · [SkillSnapshotEntry](#skillsnapshotentry) · [AgentLimits](#agentlimits) · [ModelRetryEventData](#modelretryeventdata) · [ToolInvocationStatus](#toolinvocationstatus) · [ApprovalStatus](#approvalstatus) · [ApprovalDecision](#approvaldecision) · [ModelProviderApi](#modelproviderapi)
- [ModelCapability](#modelcapability) · [ThinkingMode](#thinkingmode) · [McpServer](#mcpserver) · [ChannelAccountStatus](#channelaccountstatus) · [ChannelIdentityStatus](#channelidentitystatus) · [SearchMemoryInput](#searchmemoryinput) · [MemorySearchResult](#memorysearchresult) · [HistoryMatch](#historymatch)
- [GetMemoryInput](#getmemoryinput) · [CurationStatus](#curationstatus) · [CurationSource](#curationsource) · [CandidateStatus](#candidatestatus) · [ExtensionStatus](#extensionstatus)
- [JsonSchema](#jsonschema) · [ExtensionCommandDeclaration](#extensioncommanddeclaration) · [HostToolDescriptor](#hosttooldescriptor) · [ExtensionHostPhase](#extensionhostphase)

## AgentSummary

客户端可见的 Agent 摘要，不包含提示词或模型凭据。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 否 | 显示名称或资源名称 |
| `modelId` | `string` | 是 | Agent 默认模型的 providerId/modelId 复合 ID；空字符串表示尚未绑定 |
| `workspace` | `string` | 否 | Agent 默认目录，含 Gateway 自动创建的目录；每次执行按 Session 目录路径与默认值解析实际路径并装配资源授权。 |
| `accessMode` | `"auto" \| "full"` | 是 | Agent 当前访问模式 auto/full |

关联类型：[Run](#run)。

源码：[AgentSummary](../../../packages/protocol/src/gateway/index.ts)。

## AgentConfigurationView

返回 [AgentSummary](#agentsummary) 的有效字段。用于 Agent 管理详情、创建和更新响应，档案正文通过独立接口管理。

源码：[AgentConfigurationView](../../../packages/protocol/src/gateway/index.ts)。

## AgentInstructionsDocument

Agent 专属 `AGENTS.md` 的完整正文与版本，由 [默认工作约定接口](./agents.md#10-读取和编辑默认工作约定)返回。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `content` | string | 是 | 完整 UTF-8 Markdown，可为空，最多 64 KiB |
| `revision` | string | 是 | 原始文件字节的 64 位小写十六进制 SHA-256 |

源码：[AgentInstructionsDocument](../../../packages/protocol/src/gateway/index.ts)。

## UpdateAgentInstructionsInput

完整替换既有 Agent 的默认工作约定，不接受 null 或额外字段。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `content` | string | 是 | 完整正文；空字符串清空文件，首尾空白原样保留 |
| `expectedRevision` | string | 是 | 最近读取的文件版本，版本变化或文件缺失时拒绝覆盖 |

源码：[UpdateAgentInstructionsInput](../../../packages/protocol/src/gateway/index.ts)。

## UpdateAgentConfigurationInput

部分更新既有 Agent，至少提供一项，省略保持，不接受 null 或额外字段。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | string | 否 | 非空，保存时去除首尾空白 |
| `modelId` | string | 否 | 已启用模型的 providerId/modelId 复合 ID |
| `workspace` | string | 否 | 绝对路径或 ~/，新 Run 校验存在性与授权 |
| `accessMode` | `"auto" \| "full"` | 否 | 同一 Agent 共享的访问模式 |

源码：[UpdateAgentConfigurationInput](../../../packages/protocol/src/gateway/index.ts)。

## CreateAgentInput

新增 Agent 的 JSON 正文；只接受下表字段，不接受 null。成功返回 [AgentConfigurationView](#agentconfigurationview)，完整行为见 [Agent 新增接口](./agents.md#8-新增智能体)。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | ASCII 字母或数字开头，后续可含字母、数字、`_`、`-`；大小写不敏感且唯一 |
| `name` | string | 否 | 非空显示名称，去除首尾空白；省略显示 ID |
| `modelId` | string | 否 | 已启用模型的复合 ID；省略时默认未分配（已有 `agents[]` 且手工配置顶层 `defaultModelId` 时继承该默认值） |
| `workspace` | string | 否 | 显式路径沿用更新格式；省略创建或复用 Agent 专属工作目录 |
| `accessMode` | `"auto" \| "full"` | 否 | 默认 auto |

源码：[CreateAgentInput](../../../packages/protocol/src/gateway/index.ts)。

## AgentListResponse

GET /v1/agents 的响应；defaultAgentId 必须属于 agents。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `defaultAgentId` | `string` | 是 | 未显式选择时使用的默认 Agent ID |
| `agents` | `AgentSummary[]` | 是 | 当前已装配的 Agent 摘要列表 |

关联类型：[AgentSummary](#agentsummary)。

源码：[AgentListResponse](../../../packages/protocol/src/gateway/index.ts)。

## SkillSummary

Skill 查询接口的公开摘要，不包含正文或绝对路径。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `description` | `string` | 是 | 说明文字 |
| `source` | `SkillSource` | 是 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `explicitOnly` | `boolean` | 是 | 是否仅允许显式指定该 Skill |

关联类型：[SkillSource](#skillsource)。

源码：[SkillSummary](../../../packages/protocol/src/domain/skill.ts)。

## SkillDiagnostic

目录发现、校验或固化过程中的脱敏诊断。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `code` | `string` | 是 | 业务数据中的可读诊断标识，区别于外层数字 code |
| `source` | `SkillSource` | 否 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `name` | `string` | 否 | 显示名称或资源名称 |
| `message` | `string` | 是 | 脱敏说明文字 |

关联类型：[SkillSource](#skillsource)。

源码：[SkillDiagnostic](../../../packages/protocol/src/domain/skill.ts)。

## SkillListResponse

Agent Skill 查询预览；current 表示显式指定本次工作目录（包括不使用目录）。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| `directorySelection` | `"agent" \| "current"` | 是 | agent 使用默认目录，current 使用显式传入目录 |
| `skills` | `readonly SkillSummary[]` | 是 | 当前目录可见的 Skill 摘要 |
| `diagnostics` | `readonly SkillDiagnostic[]` | 是 | 可展示的脱敏诊断列表 |

关联类型：[SkillSummary](#skillsummary)、[SkillDiagnostic](#skilldiagnostic)。

源码：[SkillListResponse](../../../packages/protocol/src/domain/skill.ts)。

## GatewayStatusResponse

`/v1/gateway/status` 返回的 Gateway 状态。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `state` | `GatewayState` | 是 | 当前生命周期状态。 |
| `dataRoot` | `string` | 是 | Gateway 使用的数据根目录。 |
| `capabilities` | `readonly GatewayCapability[]` | 是 | 当前服务支持的能力。 |
| `instanceId` | `string` | 是 | 数据目录的持久实例 ID；首次启动生成 16 个 URL 安全随机字符，重启和迁移保持不变。 |
| `pid` | `number` | 是 | Gateway 进程 ID。 |
| `version` | `string` | 是 | Gateway 版本。 |
| `protocolVersion` | `number` | 是 | HTTP/SSE 协议版本。 |
| `host` | `string` | 是 | 实际绑定的主机。 |
| `port` | `number` | 是 | 实际监听端口。 |
| `basePath` | `string` | 新源码返回 | 实际 HTTP 挂载路径；历史省略按 `/` 处理。 |
| `startedAt` | `string` | 是 | 进程启动时间（ISO 8601）。 |
| `executable` | `string` | 是 | 启动入口路径。 |

关联类型：[GatewayState](#gatewaystate)、[GatewayCapability](#gatewaycapability)。

源码：[GatewayStatusResponse](../../../packages/protocol/src/gateway/index.ts)。

新源码的运行时归属还包含 `runtimeMode: service | desktop`；桌面另有 `desktopOwner`（version=1、launchId、appVersion、host/guardian 的 PID 与启动指纹），不含 Token。旧记录省略模式仍按 service 处理。模式由入口注入，不根据端口或 Node 进程名推断；桌面原生宿主已接源码，尚未运行验收。

## GatewayErrorData

普通 HTTP JSON 失败包含请求定位标识，并按需补充公开诊断和最新修订；旧服务或其他传输可能没有定位标识。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `requestId` | `string` | 否 | 与响应头 X-Keiko-Request-Id、Gateway 失败日志一致的请求 UUID |
| `operationId` | `string` | 否 | 已建立的宿主操作 UUID，预检拒绝时仍可查询结果 |
| `diagnostics` | `readonly SkillDiagnostic[]` | 否 | 可展示的脱敏诊断列表 |
| `settingsRevision` | `string` | 否 | 整文件配置修订；冲突后重新读取并合并 |
| `job` | `JobSummary` | 否 | 永久删除已受理后的脱敏操作结果，失败或断线可据 id 核对 |

关联类型：[SkillDiagnostic](#skilldiagnostic)。

源码：[GatewayErrorData](../../../packages/protocol/src/gateway/response.ts)。

## JobSummary

共享业务操作的查询投影，内部不可变 args 不对外返回。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| id / type | string | 是 | 操作身份 / 受信类型 |
| status | queued/running/retry_wait/blocked/succeeded/failed/cancelled | 是 | 整体生命周期 |
| result | JSON 或 null | 是 | 由业务定义并投影的成功、失败或部分结果 |
| executeAt | string | 是 | 计划执行时间，ISO UTC 毫秒精度 |
| createdAt / updatedAt | string | 是 | 创建 / 最近状态更新时间 |

`AgentDeletionPreview` 返回 agentId、canDelete、blockers、remove、preserve、accounts、projectIds 和 impactRevision；DELETE 需原修订和幂等身份，完整成功才返回 `{ job }`。字段语义及重试/取消限制见 [Job API](./jobs.md)和 [Agent 删除](./agents.md#9-预览并永久删除智能体)。源码：[jobs.ts](../../../packages/protocol/src/gateway/jobs.ts)。

## GitStatus

当前目录的只读 Git 状态；未安装 Git、命令超时或读取失败均为 unavailable。

```ts
| { status: 'branch'; branch: string } | { status: 'detached'; commit: string } | { status: 'not_repository' | 'unavailable' }
```

源码：[GitStatus](../../../packages/protocol/src/gateway/index.ts)。

## FileMentionList

空 query 列出直属条目，非空 query 在目录下有界搜索；truncated 表示可缩小范围继续查找。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `directory` | `string` | 是 | 宿主真实绝对目录 |
| `entries` | `FileMentionEntry[]` | 是 | 已发现的目录项或 Skill 条目 |
| `truncated` | `boolean` | 是 | 是否达到返回预算而截断 |

关联类型：[FileMentionEntry](#filementionentry)。

源码：[FileMentionList](../../../packages/protocol/src/gateway/index.ts)。

## DirectoryAccessContext

目录预览的权限上下文；sessionId 存在时以所属会话的持久偏好为准，否则使用草稿偏好或 Agent 默认值。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `sessionId` | `string` | 否 | 已有会话 ID，须属于所选 Agent 且未进入清退 |
| `permissionMode` | `"auto" \| "full" \| null` | 否 | 无会话草稿的权限偏好；null 继承 Agent |

源码：[DirectoryAccessContext](../../../packages/protocol/src/gateway/index.ts)。

## FileMentionEntry

文件引用候选只包含路径元数据，选中不会读取正文或扩大工具授权。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `relativePath` | `string` | 是 | 使用 / 分隔的相对路径 |
| `kind` | `"file" \| "directory"` | 是 | 资源或操作类别，取值见类型列 |

源码：[FileMentionEntry](../../../packages/protocol/src/gateway/index.ts)。

## FilePreview

已授权目录内文件的当前 UTF-8 正文；仅供只读预览，不代表历史操作时的内容。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `content` | `string` | 是 | 完整正文 |
| `format` | `"markdown" \| "text"` | 是 | markdown 为 Markdown 排版，text 为普通文本 |

源码：[FilePreview](../../../packages/protocol/src/gateway/index.ts)。

## DirectoryListing

文件管理器单层目录懒加载列举结果；超出有界扫描或返回上限时 `truncated` 为 true。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `root` | `string` | 是 | 根目录真实绝对路径 |
| `relativePath` | `string` | 是 | 当前目录相对 `root` 的 POSIX 路径，根目录为 `""` |
| `directory` | `string` | 是 | 当前目录的宿主机绝对路径 |
| `entries` | `FileEntry[]` | 是 | 目录在前、文件居中、只读符号链接占位在后的有序条目列表 |
| `truncated` | `boolean` | 是 | 是否触发扫描/返回数量上限 |

## FileDocument

文件管理器单文件 UTF-8 正文与单文件乐观锁修订令牌，供在线编辑与预览使用。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `root` | `string` | 是 | 所属根目录真实绝对路径 |
| `relativePath` | `string` | 是 | 相对 `root` 的 POSIX 路径 |
| `path` | `string` | 是 | 文件真实绝对路径 |
| `content` | `string` | 是 | 完整 UTF-8 正文（上限 512 KiB） |
| `format` | `"markdown" \| "text"` | 是 | Markdown 或普通代码/文本 |
| `bytes` | `number` | 是 | 原始字节数 |
| `mtimeMs` | `number` | 是 | 最近修改时间戳（毫秒） |
| `revision` | `string` | 是 | 原始字节 SHA-256 十六进制修订令牌，同步输出在 `ETag` 响应头 |

关联与写操作契约（`FileSearchInput`、`FileSearchResult`、`FileWriteInput`、`FileWriteResult`、`CreateDirectoryInput`、`RenameFileEntryInput`、`DeleteFileEntryInput`）见源码：[file-manager.ts](../../../packages/protocol/src/gateway/file-manager.ts)。

## FileUploadInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `root` | `string` | 是 | 宿主机绝对根路径或 `~` 路径 |
| `directory` | `string` | 否 | 必须已存在的根下相对目录，空字符串或省略表示根 |
| `path` | `string` | 是 | 所选目录内的相对文件路径，使用 `/` 分隔 |
| `expectedRevision` | `string \| null` | 是 | 客户端条件头输入：`null` 发送 `If-None-Match: *`；否则发送上传冲突版本作为 `If-Match` |

路径字段在 URL 查询中编码，文件字节作为独立二进制正文传输。`expectedRevision` 不发送在路径或正文中。

## FileUploadResult

成功包络的 `data`。未确认提交时不返回此对象。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | `string` | 文件名 |
| `relativePath` | `string` | 相对 `root` 的 POSIX 路径 |
| `path` | `string` | 文件的宿主机绝对路径 |
| `kind` | `"file"` | 普通文件 |
| `size` | `number` | 文件的原始字节数 |
| `mtimeMs` | `number` | 最近修改时间戳（毫秒） |
| `overwritten` | `boolean` | 是否按上传冲突版本替换了已有普通文件 |

源码：[file-manager.ts](../../../packages/protocol/src/gateway/file-manager.ts)。

## Project

项目资料与会话归组入口；主要文件夹用于默认执行，附加文件夹沿用既有工具策略。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `description` | `string` | 否 | 说明文字 |
| `directory` | `string` | 是 | 主要文件夹的真实绝对目录 |
| `additionalDirectories` | `readonly string[]` | 否 | 附加文件夹，缺省为空；真实路径去重，排除主要目录 |
| `agentId` | `string` | 否 | 缺失表示共享，存在时只允许该 Agent 创建关联会话或选择项目目录。 |
| `createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC |
| `updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC |

源码：[Project](../../../packages/protocol/src/domain/workspace.ts)。

## CreateProjectInput

创建项目时全部文件夹必须已存在且通过当前资源校验。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `description` | `string` | 否 | 说明文字 |
| `directory` | `string` | 是 | 主要文件夹的真实绝对目录 |
| `additionalDirectories` | `readonly string[]` | 否 | 附加文件夹，省略为 [] |
| `agentId` | `string` | 否 | 所属或目标 Agent ID，规范小写 |

源码：[CreateProjectInput](../../../packages/protocol/src/domain/workspace.ts)。

## UpdateProjectInput

仅修改明确提交的字段；null 清除简介或改为共享项目。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 否 | 显示名称或资源名称 |
| `description` | `string \| null` | 否 | 说明文字 |
| `directory` | `string` | 否 | 主要文件夹的真实绝对目录 |
| `additionalDirectories` | `readonly string[]` | 否 | 替换完整附加列表；[] 清空，省略保留 |
| `agentId` | `string \| null` | 否 | 所属或目标 Agent ID，规范小写 |

源码：[UpdateProjectInput](../../../packages/protocol/src/domain/workspace.ts)。

## CreateSessionOptions

创建会话的可选路由；agentId 与 SessionKey 前缀同时提供时必须一致。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `modelId` | `string \| null` | 否 | 会话模型覆盖；null 或缺失时继承当前 Agent 默认模型 |
| `thinkingLevel` | `ThinkingLevel \| null` | 否 | 会话思考等级；null 或缺失时继承当前模型默认值 |
| `agentId` | `string` | 否 | 所属或目标 Agent ID，规范小写 |
| `sessionKey` | `string` | 否 | 稳定路由键；HTTP 创建仅接受本地 canonical key |
| `projectId` | `string \| null` | 否 | 仅普通本地会话可关联项目，创建后不可改绑；省略时新建未归组会话。 |
| `workDirectory` | `string \| null` | 否 | 会话显式选择的真实工作目录；普通文件夹或 Git 工作树路径，null 依次继承所属项目、Agent 默认目录 |
| `mode` | `"normal" \| "plan"` | 否 | 初始工作模式；默认 normal，复用已有会话不覆盖当前模式 |
| `permissionMode` | `"auto" \| "full" \| null` | 否 | 会话权限偏好；null 继承 Agent，省略保留现有偏好 |
| `title` | `string \| null` | 否 | 可选初始会话标题；省略时为未命名会话，在首次发起任务时自动从输入生成。 |

源码：[CreateSessionOptions](../../../packages/protocol/src/gateway/index.ts)。

## UpdateSessionInput

只更新提交字段，至少提交一个可变字段；权限支持运行中切换，模型、等级、目录与工作模式仍要求空闲，混合更新遵守整次请求的限制。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `modelId` | `string \| null` | 否 | 会话模型覆盖；null 继承当前 Agent；省略保留现值，模型变化未提交等级时清除旧等级 |
| `thinkingLevel` | `ThinkingLevel \| null` | 否 | 会话思考等级；null 继承当前模型默认值，省略保留现值 |
| `mode` | `"normal" \| "plan"` | 否 | 持续的工作模式；普通本地、当前主会话和渠道会话支持切换 |
| `permissionMode` | `"auto" \| "full" \| null` | 否 | 会话权限偏好；null 继承 Agent，省略保留现有偏好 |
| `title` | `string \| null` | 否 | 可选展示标题；null 清空，不提交则保留原标题 |
| `workDirectory` | `string \| null` | 否 | 会话工作目录真实路径；普通本地及当前主会话可修改，null 依次继承所属项目、Agent 默认目录 |

源码：[UpdateSessionInput](../../../packages/protocol/src/domain/session.ts)。

## StartRunRequest

HTTP 创建 Run 的公开输入；来源与执行身份由宿主派生，不允许客户端注入。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `input` | `string` | 是 | 用户原始文字；正文、附件、引用至少一项非空 |
| `attachmentIds` | `string[]` | 否 | 同会话有序附件 ID，最多 8 件、其中图片最多 4 张，不重复；不接受附件描述或文件路径 |
| `references` | `readonly ContentReference[]` | 否 | 有序纯文本引用快照；缺省为空，最多 10 段 |
| `commandSpans` | `readonly CommandSpan[]` | 否 | 已确认的命令范围，最多 128 枚；不改写原文 |

模型、思考等级、目录与权限由当前 Session 提供，不属于创建 Run 的请求字段。

源码：[StartRunRequest](../../../packages/protocol/src/gateway/index.ts)。

## EditRunRequest

结构与 [StartRunRequest](#startrunrequest) 相同，用于编辑最后一轮用户消息。`input` 必填；省略 `attachmentIds` 保留原清单，显式数组按新顺序替换，`[]` 清空。`references` 省略时保留原引用，但改写含位置的正文须同时提交完整的新引用位置或显式 `[]` 清除，不能换成无位置的非空列表。`commandSpans` 同样在改写带标签的正文时必传，`[]` 清除标签。正文、附件、引用至少一项非空。附件顺序、引用 ID、原文、批注、位置、顺序和命令范围均参与操作幂等判断。

源码：[EditRunRequest](../../../packages/protocol/src/gateway/index.ts)。

## CommandSpan

用户确认的命令在原始文字中的 UTF-16 代码单元半开区间 `{ start: number, end: number }`。必须严格按起点排序，不重叠、不越界或切断代理对；切片必须是 `/plan`、`/new`、`/compact`、`/skill:名称` 或 `/mcp:服务ID`。仅允许 `start` 与 `end`；未标注的同名文字仍按既有规则处理。源码：[command.ts](../../../packages/protocol/src/domain/command.ts)。

## ContentReference

用户选中后随消息提交的纯文本快照，不依赖来源消息、DOM 偏移或原文仍存在。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 消息内唯一，匹配 `[a-zA-Z0-9_-]{1,128}` |
| `content` | `string` | 是 | 非空白原文，保留空格、换行和缩进 |
| `comment` | `string` | 否 | 用户针对这段原文的非空白批注，省略时为普通引用 |
| `offset` | `number` | 否 | 相对于本条原始 `input`（消息的 `content`）的 UTF-16 插入点，安全整数，含两端 `0..input.length` |

提交位置需要 `inline-references` 能力。列表必须全部提供 `offset` 或全部省略。位置非递减，同位置保留数组顺序；不允许切开代理对或落在 [CommandSpan](#commandspan) 内部，允许与标签两端重合。首尾空白和换行属于原文；引用、图标、批注、冒号及显示间距均不占正文字符。旧列表按原顺序显示在正文前。位置只用于展示，不随资料发送给模型，方案标题也不是协议字段。

每条消息最多 10 段，原文和批注共用单段 32 KiB、合计 64 KiB 的 UTF-8 字节限额，由 `CONTENT_REFERENCE_LIMITS` 定义。未知字段、非法或重复 ID、空白原文或批注与超限返回 `INVALID_ARGUMENTS`；不截断内容。未提供引用时按空列表读取，非空引用仍受完整 HTTP / IPC JSON 预算限制。原文作为资料、批注作为用户对原文的反馈附加到模型输入，不提高为系统消息，也不能代替用户授权修改记忆或档案。

源码：[ContentReference](../../../packages/protocol/src/domain/content-reference.ts)。

## Session

Session 实体契约。另返回可选的 `workDirectory: string | null`，为会话显式选择的真实工作目录；null 或缺失时依次继承所属项目、Agent 默认目录。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `modelId` | `string \| null` | 否 | 会话模型覆盖；null 或缺失时继承当前 Agent 默认模型 |
| `workDirectory` | `string \| null` | 否 | 会话目录绝对路径；null 依次继承所属项目、Agent 默认目录 |
| `thinkingLevel` | `ThinkingLevel \| null` | 否 | 会话思考等级；null 或缺失时继承当前模型默认值 |
| `mode` | `"normal" \| "plan"` | 是 | 持续的工作模式，由创建入口明确初始化 |
| `id` | `string` | 是 | Session 唯一标识 |
| `sessionKey` | `string` | 是 | 逻辑路由的稳定键；同一路由的当前与历史会话实体共享此值。 |
| `agentId` | `string` | 是 | 绑定的 Agent 标识（不可变） |
| `projectId` | `string \| null` | 是 | 普通本地会话的固定项目归属；主会话和渠道会话为 null。 |
| `title` | `string \| null` | 否 | 会话显示标题；未命名或未设置时为 null。 |
| `createdAt` | `string` | 是 | 创建时间（ISO 8601） |
| `status` | `SessionStatus` | 是 | 生命周期：active / archived，由服务端管理 |
| `permissionMode` | `"auto" \| "full" \| null` | 否 | 会话权限偏好；null 或缺失时继承 Agent |
| `expiresAt` | `string \| null` | 否 | 按生命周期及保留策略动态计算；active 为 null，不作为持久化输入。 |


源码：[Session](../../../packages/protocol/src/domain/session.ts)。

## SessionListItem

Session 列表条目；继承 Session 的可空 `workDirectory` 与 `mode`。能力仅是服务端计算的入口视图，不写入 Session 实体。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `modelId` | `string \| null` | 否 | 会话模型覆盖；null 或缺失时继承当前 Agent 默认模型 |
| `workDirectory` | `string \| null` | 否 | 会话目录绝对路径；null 依次继承所属项目、Agent 默认目录 |
| `thinkingLevel` | `ThinkingLevel \| null` | 否 | 会话思考等级；null 或缺失时继承当前模型默认值 |
| `id` | `string` | 是 | Session 唯一标识 |
| `sessionKey` | `string` | 是 | 逻辑路由的稳定键；同一路由的当前与历史会话实体共享此值。 |
| `agentId` | `string` | 是 | 绑定的 Agent 标识（不可变） |
| `projectId` | `string \| null` | 是 | 普通本地会话的固定项目归属；主会话和渠道会话为 null。 |
| `title` | `string \| null` | 否 | 会话显示标题；未命名或未设置时为 null。 |
| `createdAt` | `string` | 是 | 创建时间（ISO 8601） |
| `status` | `SessionStatus` | 是 | 生命周期：active / archived，由服务端管理 |
| `permissionMode` | `"auto" \| "full" \| null` | 否 | 会话权限偏好；null 或缺失时继承 Agent |
| `expiresAt` | `string \| null` | 否 | 按生命周期及保留策略动态计算；active 为 null，不作为持久化输入。 |
| `capabilities` | `SessionCapabilities` | 是 | 能力或入口权限，具体值见类型列 |
| `activeRunStatus` | `RunStatus \| null` | 是 | 当前未结束 Run 的状态；无活跃 Run 为 null。 |

关联类型：[Session](#session)、[SessionCapabilities](#sessioncapabilities)、[Run](#run)、[RunStatus](#runstatus)。

源码：[SessionListItem](../../../packages/protocol/src/gateway/index.ts)。

## SessionSummary

Session 列表的只读活动摘要；继承 Session 的可空 `workDirectory`，历史实体仍按 ID 唯一定位。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `expiresAt` | `string \| null` | 是 | 按生命周期及保留策略动态计算；active 为 null，不作为持久化输入。 |
| `channel` | `string \| null` | 是 | 来源渠道；混合为 mixed，无可信来源为 null |
| `dmScope` | `DmScope \| null` | 是 | 渠道私聊归并范围，普通本地为 null |
| `modelId` | `string \| null` | 是 | 继承 Session 的模型覆盖；null 时继承当前 Agent 默认值 |
| `messageCount` | `number` | 是 | 正式 user、assistant、tool 消息总数 |
| `updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC |
| `activeRunStatus` | `RunStatus \| null` | 是 | 当前未结束 Run 的状态，无活跃任务时为 null |
| `isCurrent` | `boolean` | 是 | 是否为逻辑路由当前会话实体 |
| `id` | `string` | 是 | Session 唯一标识 |
| `sessionKey` | `string` | 是 | 逻辑路由的稳定键；同一路由的当前与历史会话实体共享此值。 |
| `agentId` | `string` | 是 | 绑定的 Agent 标识（不可变） |
| `projectId` | `string \| null` | 是 | 普通本地会话的固定项目归属；主会话和渠道会话为 null。 |
| `title` | `string \| null` | 否 | 会话显示标题；未命名或未设置时为 null。 |
| `createdAt` | `string` | 是 | 创建时间（ISO 8601） |
| `status` | `SessionStatus` | 是 | 生命周期：active / archived，由服务端管理 |
| `permissionMode` | `"auto" \| "full" \| null` | 否 | 会话权限偏好；null 或缺失时继承 Agent |

关联类型：[Session](#session)、[RunStatus](#runstatus)、[DmScope](#dmscope)。

源码：[SessionSummary](../../../packages/protocol/src/domain/session.ts)。

## SessionCapabilities

Session 入口能力；由 Gateway 根据来源、生命周期及当前操作者计算。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `canStartRun` | `boolean` | 是 | 是否开放普通本地直发；自动化会话固定为 `false` |
| `canQueueWebInput` | `boolean` | 否 | 是否允许 Web 在渠道会话通过 `/inputs` 排队续聊 |
| `isAutomation` | `boolean` | 否 | 是否为自动化专属会话 |
| `automationId` | `string` | 否 | 关联自动化规则 ID |
| `automationFollowup` | `ready \| not_ready \| needs_review` | 否 | 有资格操作者的独立输出续聊能力；`ready` 仍需通过并发准入 |

源码：[SessionCapabilities](../../../packages/protocol/src/gateway/index.ts)。

## SessionRouteResponse

主会话获取/reset 与普通 Session 详情共用的响应。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `session` | `Session` | 是 | Session 实体 |
| `activeRunId` | `string \| null` | 是 | 当前未结束 Run 的 ID，无活动任务为 null |
| `capabilities` | `SessionCapabilities` | 是 | 能力或入口权限，具体值见类型列 |

关联类型：[Session](#session)、[SessionCapabilities](#sessioncapabilities)。

源码：[SessionRouteResponse](../../../packages/protocol/src/gateway/index.ts)。

## SessionMessageView

历史消息的只读来源视图；由所属 Run 从 Session 与入站关联派生的 execution 投影。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 消息唯一标识 |
| `sessionId` | `string` | 是 | 所属 Session 标识 |
| `runId` | `string` | 是 | 产生的 Run 标识 |
| `recordId` | `string` | 是 | 正式消息提交行的精确十进制 ID，用于排序与分页 |
| `role` | `MessageRole` | 是 | 角色 |
| `content` | `string` | 是 | 消息文本正文 |
| `attachments` | `readonly ChatAttachment[]` | 否 | 用户的同一份有序附件清单，缺省为空；正文不内联文件字节。 |
| `toolCalls` | `readonly ToolCall[]` | 否 | assistant 角色发起的工具调用清单（若有） |
| `toolCallId` | `string` | 否 | tool 角色对应的 toolCallId |
| `createdAt` | `string` | 是 | 创建时间（ISO 8601） |
| `origin` | `RunExecutionSnapshot['origin'] \| null` | 否 | 本地或渠道来源；乐观消息可省略，无法验证时为 null。 |
| `references` | `readonly ContentReference[]` | 否 | 用户显式提交的有序引用资料，独立于正文；缺省为空。 |

关联类型：[Session](#session)、[Run](#run)、[ChatAttachment](#chatattachment)、[ToolCall](#toolcall)、[ChannelPeer](#channelpeer)、[MessageRole](#messagerole)。

源码：[SessionMessageView](../../../packages/protocol/src/gateway/index.ts)。

## Message

规范化持久化消息

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 消息唯一标识 |
| `sessionId` | `string` | 是 | 所属 Session 标识 |
| `runId` | `string` | 是 | 产生的 Run 标识 |
| `recordId` | `string` | 是 | 正式消息提交行的精确十进制 ID，用于排序与分页 |
| `role` | `MessageRole` | 是 | 角色 |
| `content` | `string` | 是 | 消息文本正文 |
| `attachments` | `readonly ChatAttachment[]` | 否 | 用户的同一份有序附件清单，缺省为空；正文不内联文件字节。 |
| `toolCalls` | `readonly ToolCall[]` | 否 | assistant 角色发起的工具调用清单（若有） |
| `toolCallId` | `string` | 否 | tool 角色对应的 toolCallId |
| `createdAt` | `string` | 是 | 创建时间（ISO 8601） |
| `references` | `readonly ContentReference[]` | 否 | 用户显式提交的有序引用资料，与正文独立；缺省为空。 |
| `commandSpans` | `readonly CommandSpan[]` | 否 | 用户消息中相对 `content` 的命令范围；缺省为空。 |

关联类型：[Session](#session)、[Run](#run)、[ChatAttachment](#chatattachment)、[ContentReference](#contentreference)、[ToolCall](#toolcall)、[MessageRole](#messagerole)。

源码：[Message](../../../packages/protocol/src/domain/session.ts)。

`Message.references?: readonly ContentReference[]` 保存用户提交的有序引用资料，与 `content` 独立；缺省按空列表处理。引用随正式消息提交读取，不包含在正文中，前端摘要与折叠不改变完整原文。

## Run

Run 实体只包含业务事实；不返回提示词、资源授权或依赖配置。编辑与继续复用同一 ID，语义见 [Run API](./runs.md#编辑最后一条用户消息并重新生成)。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | Run 唯一标识 |
| `sessionId` | `string` | 是 | 所属 Session 标识 |
| `status` | `RunStatus` | 是 | 当前状态；取消中的 Run 为 `cancelling`，它仍占用会话活跃位 |
| `input` | `string` | 是 | 按 run.created.data.inputSourceRef 从同库 Pi Entry 投影的原始提交，不对应 runs 表字段；实施 Run 为空串 |
| `planImplementation` | `{ planId: string; revision: string }` | 否 | [方案实施](./plans.md#实施指定修订)固定目标，不是聊天正文，不能编辑 |
| `attachments` | `readonly ChatAttachment[]` | 否 | 与初始用户消息共用有序清单；不合并引导附件，不对应 runs 表列，无附件时可省略。 |
| `references` | `readonly ContentReference[]` | 否 | 与原始输入同记录保存的有序引用快照；不对应 runs 表列，缺省为空。 |
| `commandSpans` | `readonly CommandSpan[]` | 否 | 从初始用户原文记录一同投影，与 `input` 对齐。 |
| `agentId` | `string` | 是 | 从所属 Session 投影的固定 Agent 归属 |
| `execution` | `RunExecutionSnapshot` | 是 | 从 Session 与入站关联派生的可信来源和 runtimeKey；不对应 runs 表字段，恢复不得改成其他来源 |
| `effectiveAccessPolicy` | `RunAccessPolicy` | 否 | 最近一次接管或会话实时切换记录的生效策略；已准入调用保留当次授权，恢复重新计算。 |
| `modelTurns` | `number` | 是 | 从本 Run model.request_started 事件的最大 turn 派生，无登记时为 0；包含登记后失败和中断，压缩及登记前失败不计；继续累计，编辑清除事件后归零，独立于 Trace，不对应 runs 表字段 |
| `createdAt` | `string` | 是 | 创建时间（ISO 8601） |
| `updatedAt` | `string` | 是 | 更新时间（ISO 8601） |
| `result` | `string \| null` | 是 | 从 run.completed 事件投影的最终回答；仅 completed 状态可见，不对应 runs 表字段 |
| `errorReason` | `string \| null` | 是 | 失败或异常终止的原因码与描述（如 MODEL_TIMEOUT、TOOL_OUTCOME_UNKNOWN） |
| `errorDetails` | `string` | 否 | 失败事件中的错误详情；凭据脱敏并由持久化事件投影，未取得详情时省略。 |

关联类型：[Session](#session)、[RunAccessPolicy](#runaccesspolicy)、[RunExecutionSnapshot](#runexecutionsnapshot)、[WorkingDirectorySnapshot](#workingdirectorysnapshot)、[ChatAttachment](#chatattachment)、[RunStatus](#runstatus)。

源码：[Run](../../../packages/protocol/src/domain/session.ts)。

## RunHandle

Run 操作的即时状态快照，不等待后台执行结束。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `runId` | `string` | 是 | 关联 Run ID |
| `sessionId` | `string` | 是 | 所属会话 ID |
| `status` | `RunStatus` | 是 | 当前状态，枚举见类型列 |

关联类型：[RunStatus](#runstatus)。

源码：[RunHandle](../../../packages/protocol/src/domain/session.ts)。

## RunAccessPolicy

当前生效的访问策略；接管及会话实时切换记录变更事件，不改写已准入调用的授权事实。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `version` | `1` | 是 | 资源或协议版本 |
| `mode` | `AccessMode` | 是 | 操作或权限模式，取值见类型列 |
| `rulesVersion` | `string` | 是 | 权限或发现规则版本 |

关联类型：[AccessMode](#accessmode)。

源码：[RunAccessPolicy](../../../packages/protocol/src/domain/session.ts)。

## SessionInputSnapshot

会话输入流与对话快照的服务端事实；内部幂等摘要不对客户端公开。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `sessionId` | string | 是 | 所属会话 |
| `revision` | number | 是 | 独立单调队列水位，无控制记录为 0 |
| `pausedReason` | null / USER_CANCELLED / RUN_FAILED / INPUT_FAILED | 是 | 暂停原因 |
| `activeRunId` | string / null | 是 | 当前未结束 Run |
| `inputs` | SessionInputView[] | 是 | 按整数 inputRef 排序，最多 20 项，仅未送达项 |

## SessionInputView

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 规范十进制 inputRef，禁止转换为 Number |
| `revision` | number | 是 | 编辑/取消/引导的预期版本 |
| `state` | queued / dispatching / delivered / cancelled / failed | 是 | 快照只包含 queued/dispatching/failed |
| `delivery` | queue / steer | 是 | 后续独立 Run 或当前 Run 引导 |
| `input` | string | 是 | 尚未送达的原始正文 |
| `references` | ContentReference[] | 是 | 有序资料快照 |
| `commandSpans` | CommandSpan[] | 否 | 队列原文中的标签位置 |
| `attachments` | ChatAttachment[] | 是 | 按当前队列项的 `attachmentIds` 原序返回 |
| `errorCode` | string / null | 是 | 准备失败原因 |

提交 `SubmitSessionInput` 为 `{ input, attachmentIds?, references?, commandSpans? }`；队列编辑额外携带 revision，省略 `attachmentIds` 表示清空，引导为 `{ revision, runId }`。完整行为与各方法响应见[会话输入 API](./session-inputs.md)。源码：[session-input.ts](../../../packages/protocol/src/domain/session-input.ts)。

## ConversationSnapshot

同一 Agent 库读事务捕获的对话页；runs 按创建顺序排列。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `mode` | `"normal" \| "plan"` | 是 | 当前会话模式；刷新输入区使用 |
| `sessionId` | `string` | 是 | 所属会话 ID |
| `runs` | `readonly ConversationRunView[]` | 是 | 本页 Run 及对话投影视图 |
| `activeRunId` | `string \| null` | 是 | 当前未结束 Run 的 ID，无活动任务为 null |
| `nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页 |
| `capabilities` | `SessionCapabilities` | 是 | 能力或入口权限，具体值见类型列 |
| `contextUsage` | `ConversationContextUsage` | 是 | 会话保留期内可用模型观察的上下文与用量统计，不随历史分页变化，允许缺失及随清理减少 |
| `performance` | `SessionPerformance` | 是 | 会话保留期内成功普通请求的平均首段延迟与生成速度，无有效样本为 null |
| `inputQueue` | `SessionInputSnapshot` | 是 | 同一读事务捕获的当前队列 |

关联类型：[SessionCapabilities](#sessioncapabilities)、[Run](#run)、[ConversationRunView](#conversationrunview)、[ConversationContextUsage](#conversationcontextusage)、[SessionPerformance](#sessionperformance)。

HTTP 的 `ConversationSnapshotResponse` 在显式跳过聚合时附带 `statisticsIncluded: false`；保留配置窗口及原字段结构，空值不能覆盖客户端已有统计。Extension 的 `ConversationSnapshot` 不变。

源码：[ConversationSnapshot](../../../packages/protocol/src/gateway/conversation.ts)。

## ConversationRunView

一次 Run 的正式消息、可见过程和事件水位；不作为模型执行输入。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `run` | `Run` | 是 | Run 实体 |
| `messages` | `readonly Message[]` | 是 | 本轮正式消息 |
| `origin` | `RunExecutionSnapshot['origin'] \| null` | 是 | 本地或渠道来源，无法验证时为 null |
| `blocks` | `readonly ConversationBlock[]` | 是 | 按事件顺序组织的正文、可见思考、工具和 Skill 展示块 |
| `tools` | `readonly ConversationToolView[]` | 是 | 用于对话展示的工具执行事实 |
| `questions` | `readonly RunQuestion[]` | 是 | 当前 Run 持久化问题及答案 |
| `pendingQuestion` | `RunQuestion \| null` | 是 | 当前待答问题，无待答问题为 null |
| `pendingApproval` | `Approval \| null` | 是 | 待决审批，无待决审批为 null |
| `compactionAttemptId` | `string \| null` | 是 | 当前压缩尝试 ID，未压缩为 null |
| `interruptedText` | `string` | 否 | 最后一次失败响应的可见正文；与正式消息分开，成功响应提交后清除。 |
| `retry` | `ModelRetryEventData \| null` | 否 | Pi 当前自动重试的只读状态；不改变 Run 生命周期。 |
| `lastEventSeq` | `number` | 是 | 已捕获的 Run 事件水位；SSE 从其之后续读 |

关联类型：[Message](#message)、[Run](#run)、[ConversationBlock](#conversationblock)、[ConversationToolView](#conversationtoolview)、[Approval](#approval)、[ChannelPeer](#channelpeer)、[ModelRetryEventData](#modelretryeventdata)。

源码：[ConversationRunView](../../../packages/protocol/src/gateway/conversation.ts)。

## RunQuestion

Web 提问及答复事实，来自原 Run 的完整工具调用；不会改写 Run.input。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` / `runId` / `toolCallId` | `string` | 是 | 问题组及其原始任务/调用身份 |
| `questions` | `readonly QuestionItem[]` | 是 | 1–4 题；每题包含 id、prompt、single/multiple/text 类型及可选 options |
| `status` | `pending/answered/skipped/cancelled/expired` | 是 | 当前事实状态；expired 仅供历史读取 |
| `answers` | `readonly QuestionAnswer[] \| null` | 是 | 每题 questionId、selectedOptionIds、原样保存的 text |
| `createdAt` | `string` | 是 | 创建时间（ISO 8601）；人工答复不设置期限 |
| `resolvedAt` | `string \| null` | 是 | 回答、跳过、取消或过期的时间 |

题目与答案类型源码：[question.ts](../../../packages/protocol/src/domain/question.ts)。

## ConversationBlock

对话内容的稳定展示单元；provisional 只表示尚未提交的模型输出。

```ts
| { id: string; type: 'text' | 'reasoning'; text: string; messageId?: string; provisional: boolean } | { id: string; type: 'tool'; toolCallId: string } | { id: string; type: 'skill'; name: string; bundleId: string; toolCallId?: string } | { id: string; type: 'user'; messageId: string }
```

技能块的可选 `toolCallId` 取自原始 `skill.loaded` 事件，用于关联已提交的读取调用。显式调用或没有关联记录的旧事件可以缺省。

源码：[ConversationBlock](../../../packages/protocol/src/gateway/conversation.ts)。

## ConversationToolView

工具执行的只读展示数据，不携带 MCP 凭据或扩展运行身份。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `toolCallId` | `string` | 是 | 本次工具调用唯一标识 |
| `parentToolCallId` | `string \| null` | 否 | Code Mode 父调用 ID，顶层为 null 或省略 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `arguments` | `unknown` | 是 | 已提交的工具参数，只供展示 |
| `status` | `ToolInvocationStatus` | 是 | 当前状态，枚举见类型列 |
| `result` | `ToolResult` | 否 | 操作结果或任务最终正文，按类型与状态判断 |
| `errorCode` | `string` | 否 | 内部可读错误标识；属于业务数据，不是外层数字 code |
| `finishedEventSeq` | `number` | 否 | 完成事件在 Run 内的序号；精确排列顶层及 Code Mode 子调用的规划更新 |
| `createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC |
| `updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC |

关联类型：[ToolResult](#toolresult)、[ToolInvocationStatus](#toolinvocationstatus)。

源码：[ConversationToolView](../../../packages/protocol/src/gateway/conversation.ts)。

## ConversationContextUsage

会话保留期内跨模型的上下文统计；新请求缺少计量时沿用最近有效样本，没有可用样本时保持 null。缓存率按同一批输入和缓存计量完整的已结束请求累计，允许随 Trace 清理减少，不受历史分页影响。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `contextTokens` | `number \| null` | 是 | 最近成功操作的有效上下文 Token，压缩取压缩后估算，无有效样本时为 null |
| `contextWindow` | `number \| null` | 是 | 本地配置的上下文上限；未设置或模型不可用时为 null，不回退默认窗口 |
| `measurement` | `"usage" \| "estimate" \| null` | 是 | usage 为模型计量，estimate 为压缩估算，无数据为 null |
| `inputTokens` | `number \| null` | 是 | 最近一次输入与缓存计量完整的成功普通请求的全部输入 Token（含缓存），无可用样本时为 null |
| `cacheReadTokens` | `number \| null` | 是 | 与 `inputTokens` 同一次请求的缓存读取 Token，无可用样本时为 null |
| `cacheWriteTokens` | `number \| null` | 是 | 与 `inputTokens` 同一次请求的缓存写入 Token，无可用样本时为 null |
| `totalInputTokens` | `number \| null` | 是 | 已采集且输入、缓存计量完整的请求输入总和（含缓存）；无有效样本时为 null。 |
| `totalCacheReadTokens` | `number \| null` | 是 | 与 totalInputTokens 使用同一批请求样本；无有效样本时为 null。 |
| `modelCalls` | `number` | 是 | 实际采集且仍保留的已结束请求数，含失败、重试和压缩，不含无需压缩的操作，不代表执行轮数 |

源码：[ConversationContextUsage](../../../packages/protocol/src/domain/session.ts)。

## Approval

审批实体契约。`runId`、`toolCallId`、`toolName` 由关联的通用工具调用记录投影，`toolVersion` 从该调用的内部 definition 上下文投影；数据库审批表只保存调用关联与审批事实。`authorizationRequest` 从独立的 action、mode、targets 列组装，审批路由不变。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 审批唯一标识 |
| `runId` | `string` | 是 | 所属 Run 标识 |
| `toolCallId` | `string` | 是 | 关联的具体工具调用标识 |
| `toolName` | `string` | 是 | 工具名称 |
| `toolVersion` | `string` | 是 | 工具版本 |
| `argumentsSummary` | `string` | 是 | 用于客户端展示；Vault 写调用包含完整业务参数，秘密绑定调用包含完整脱敏参数和引用，格式见 [Approval 接口](./approvals.md)，其余调用使用限长摘要 |
| `status` | `ApprovalStatus` | 是 | 当前审批状态 |
| `createdAt` | `string` | 是 | 申请时间（ISO 8601） |
| `expiresAt` | `string` | 是 | 过期时间（ISO 8601） |
| `resolvedAt` | `string \| null` | 否 | 处理完成时间（若已决） |
| `decision` | `ApprovalDecision \| null` | 否 | 决断结果（approve / reject） |
| `authorizationRequest` | `AuthorizationRequest` | 是 | 审批申请时的访问模式，以及适用的操作与目标。 |

关联类型：[Run](#run)、[AuthorizationRequest](#authorizationrequest)、[ApprovalStatus](#approvalstatus)、[ApprovalDecision](#approvaldecision)。

源码：[Approval](../../../packages/protocol/src/domain/approval.ts)。

## AuthorizationRequest

单次审批请求的访问模式、操作与目标；调用身份由关联的工具调用保证。审批事件与查询均采用以下字段，缺失访问模式的记录会被拒绝。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `mode` | `"auto" \| "full"` | 是 | 申请时的访问模式，不随当前配置变化 |
| `action` | `"read" \| "write" \| "list" \| "search" \| "traverse" \| "execute"` | 否 | 本次审批涉及的操作 |
| `targets` | `readonly string[]` | 否 | 授权目标路径或资源 |

源码：[AuthorizationRequest](../../../packages/protocol/src/domain/approval.ts)。

## AuthorizationDecision

工具调用最终授权事实；用于恢复和审计，不替代真实工具结果。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `requestHash` | `string` | 是 | 授权请求身份摘要，不能作为认证凭据 |
| `mode` | `"auto" \| "full"` | 是 | 操作或权限模式，取值见类型列 |
| `action` | `"allow" \| "ask" \| "deny"` | 是 | 操作类别，按所在对象的类型枚举解释 |
| `source` | `"auto_mode" \| "full_mode" \| "tool_policy" \| "human_approval" \| "hard_constraint"` | 是 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `reasons` | `readonly string[]` | 是 | 授权或拒绝原因列表 |
| `rulesVersion` | `string` | 否 | 权限或发现规则版本 |
| `approvalId` | `string` | 否 | 关联人工审批 ID |

源码：[AuthorizationDecision](../../../packages/protocol/src/domain/approval.ts)。

## Attachment

Session 内不可变文件描述：id、kind、fileName、mimeType、byteSize、sha256。`kind` 为 `image` 或 `file`；不包含宿主路径、Run/队列绑定或二进制。上传图片的尺寸和 MIME 子集由 ImageAttachment 扩展。工具结果中的图片描述可不带宽高，不受用户上传入口限额直接约束。

源码：[Attachment](../../../packages/protocol/src/domain/attachment.ts)。

## ChatAttachment

唯一消息清单的元素为 `ImageAttachment | ChatFileAttachment`。共同字段为 `id`（`img_` 或 `fil_` 加 UUID）、`kind`、`fileName`、`mimeType`、`byteSize`（原始字节数）、`sha256`（64 位小写十六进制）。`kind: "image"` 的额外字段见 [ImageAttachment](#imageattachment)。`ChatFileAttachment` 固定 `kind: "file"`；仅经过宿主验证的 PDF/Excel 会另带 `documentFormat: "pdf" | "xlsx" | "xls"`。文本和历史未标记文件没有该字段。公开清单不包含路径、来源、幂等摘要、文件宽高或二进制；同名项以 ID 区分。

`attachmentIds` 用于请求，`attachments` 用于响应。直发、队列、历史、正式消息和 SSE 均不拆分图片与文件。每条最多 8 件、其中最多 4 张图，单件最多 10 MiB、合计最多 20 MiB。见[对话附件 API](./attachments.md)。

## FileAttachment

[独立会话文件](./attachments.md#会话文件)在 `kind: "file"` 的共同字段外提供 `category`（upload、mcp_data、script、report）、`source`、`virtualPath` 和可选的 `summary`、`committedAt`、`idempotencyKeyHash`。它不是消息的文件描述。`SessionFileQuery` 接受可选 `cursor`、`limit`（1–100）。`SessionFilePage` 返回 `items` 与 `nextCursor: string | null`；HTTP 将 `items` 命名为 `files`。

## ImageAttachment

已上传的不可变图片元数据；不暴露宿主路径或图片正文。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `kind` | `"image"` | 是 | 资源或操作类别，取值见类型列 |
| `fileName` | `string` | 是 | 清理后的附件显示名，不用作磁盘文件名 |
| `mimeType` | `"image/png" \| "image/jpeg" \| "image/webp"` | 是 | 宿主验证后的图片 MIME |
| `byteSize` | `number` | 是 | 图片原始字节数 |
| `width` | `number` | 是 | 图片宽度，像素 |
| `height` | `number` | 是 | 图片高度，像素 |
| `sha256` | `string` | 是 | 内容 SHA-256 |

源码：[ImageAttachment](../../../packages/protocol/src/domain/attachment.ts)。

## ToolCall

模型完整提交后的工具调用指令。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `toolCallId` | `string` | 是 | 唯一调用标识。 |
| `name` | `string` | 是 | Keiko 内部稳定工具名；模型返回的名称须先经精确映射。 |
| `arguments` | `string` | 是 | JSON 格式的参数字符串。 |

源码：[ToolCall](../../../packages/protocol/src/domain/tool.ts)。

## ToolResult

工具执行结果。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `toolCallId` | `string` | 是 | 调用的 toolCallId。 |
| `status` | `"failed" \| "succeeded"` | 是 | 执行成功与否。 |
| `output` | `string` | 是 | 规范化文本或序列化输出。 |
| `errorCode` | `string` | 否 | 规范化错误码（若失败）。 |
| `isTruncated` | `boolean` | 是 | 输出是否发生截断。 |
| `durationMs` | `number` | 是 | 执行耗时（毫秒）。 |
| `fileChange` | `ToolFileChange \| null` | 否 | 原生 edit/write 的历史差异；null 表示确认无内容变化，省略表示未采集。 |
| `attachments` | `readonly Attachment[]` | 否 | 归档的工具图片及文件描述；仅图片还原为原生图片槽位，不自动授予用户附件读取权限。 |
| `fileRef` | [`FileRef`](../../../packages/protocol/src/domain/session-file.ts) | 否 | 只在受管原件和来源调用同事务提交后存在，含 `kind: "file"`、`version: 1`、`path`、`byteSize` 和可选结构摘要；仅当前有权的 `read` 可读，不是下载 URL。 |

关联类型：[ToolFileChange](#toolfilechange)、[MCP 大结果文件契约](./mcp.md#大结构化结果与-read)。

源码：[ToolResult](../../../packages/protocol/src/domain/tool.ts)。

## ToolFileChange

一次原生文件操作的实际差异；大文件或无法读取旧内容时不补造行数与补丁。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 是 | 规范化绝对路径，用于同一 Run 内合并文件。 |
| `kind` | `"added" \| "modified"` | 是 | 资源或操作类别，取值见类型列 |
| `additions` | `number \| null` | 是 | 新增行数，未采集为 null |
| `deletions` | `number \| null` | 是 | 删除行数，未采集为 null |
| `patch` | `string \| null` | 是 | 历史统一差异文本，不可获得为 null |
| `patchTruncated` | `boolean` | 是 | 差异是否因 64 KiB 返回限制截断 |

关联类型：[Run](#run)。

源码：[ToolFileChange](../../../packages/protocol/src/domain/tool.ts)。

## ModelProviderView

客户端可见的模型供应商配置；支持回显已配置的 API Key。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `api` | `ModelProviderApi` | 是 | 模型协议，取值见类型列 |
| `baseUrl` | `string` | 是 | 模型服务 API 根地址 |
| `enabled` | `boolean` | 是 | 是否启用 |
| `hasApiKey` | `boolean` | 是 | 是否已保存 API Key |
| `apiKey` | `string` | 否 | 已配置的 API Key（回显） |
| `models` | `ModelConfigView[]` | 是 | 供应商下的模型配置或发现结果 |

关联类型：[ModelConfigView](#modelconfigview)、[ModelProviderApi](#modelproviderapi)。

源码：[ModelProviderView](../../../packages/protocol/src/gateway/index.ts)。

## ModelConfigView

单个可被 Agent 通过 `providerId/modelId` 选择的模型配置。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | Provider 内唯一且发送给供应商的实际模型 ID。 |
| `name` | `string` | 是 | 控制台显示名称。 |
| `enabled` | `boolean` | 是 | 是否启用 |
| `capabilities` | `ModelCapability[]` | 是 | 能力或入口权限，具体值见类型列 |
| `contextWindow` | `number` | 否 | 本地上下文上限；省略时不限制，也不按窗口自动压缩。 |
| `maxOutputTokens` | `number` | 是 | 单次模型响应的最大输出 Token 上限；存量配置缺失时按兼容默认值 `128000` 补齐。 |
| `thinkingLevels` | `("off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max")[]` | 否 | 可选择的 Pi 思考等级；空数组禁用思考控制。 |
| `thinkingMode` | `ThinkingMode` | 否 | 仅 Claude 原生协议支持；省略时尝试读取内置目录。 |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | 否 | 新任务未显式选择时使用的等级。 |
| `reasoningSummary` | `"off" \| "auto"` | 否 | 仅 openai-responses 协议支持；省略时按关闭处理，请求不携带 reasoning.summary。 |
| `strictTools` | `boolean` | 否 | 仅 google-generative-ai / openai-responses / openai-chat-completions 支持；省略沿用 Pi 默认。 |
| `promptCacheKeyMode` | `"auto" \| "enabled" \| "disabled"` | 否 | 仅 openai-responses / openai-chat-completions 支持；省略沿用 Pi 默认。 |

关联类型：[ModelCapability](#modelcapability)、[ThinkingMode](#thinkingmode)。

源码：[ModelConfigView](../../../packages/protocol/src/gateway/index.ts)。

## ModelThinkingDefaults

从 Pi 内置目录读取的模型思考与输出上限默认值；未知模型保持空等级并允许手工配置。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `recognized` | `boolean` | 是 | Pi 内置目录是否识别该模型 |
| `thinkingLevels` | `("off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max")[]` | 是 | 允许选择的思考等级；空数组关闭思考 |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | 是 | 默认思考等级，必须属于有效 thinkingLevels |
| `thinkingMode` | `ThinkingMode` | 否 | Anthropic 原生思考模式 adaptive/budget |
| `maxOutputTokens` | `number` | 否 | Pi 内置目录声明的最大输出 Token；未知模型省略 |

关联类型：[ThinkingMode](#thinkingmode)。

源码：[ModelThinkingDefaults](../../../packages/protocol/src/gateway/index.ts)。

## DiscoveredModel

模型供应商远端发现接口返回的最小模型信息。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 否 | 显示名称或资源名称 |
| `maxOutputTokens` | `number` | 否 | 远端发现接口或 Pi 内置目录可识别的建议最大输出 Token；未知时省略 |

源码：[DiscoveredModel](../../../packages/protocol/src/gateway/index.ts)。

## CreateModelProviderInput

创建模型供应商时可同时提交凭据；凭据由 Gateway 单独安全保存。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `api` | `ModelProviderApi` | 是 | 模型协议，取值见类型列 |
| `baseUrl` | `string` | 是 | 模型服务 API 根地址 |
| `enabled` | `boolean` | 否 | 是否启用 |
| `apiKey` | `string` | 否 | 供应商 API Key，仅允许写入，响应不返回正文 |

关联类型：[ModelProviderApi](#modelproviderapi)。

源码：[CreateModelProviderInput](../../../packages/protocol/src/gateway/index.ts)。

## UpdateModelProviderInput

更新模型供应商；`apiKey: null` 表示删除已保存的凭据。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 否 | 显示名称或资源名称 |
| `api` | `ModelProviderApi` | 否 | 模型协议，取值见类型列 |
| `baseUrl` | `string` | 否 | 模型服务 API 根地址 |
| `enabled` | `boolean` | 否 | 是否启用 |
| `apiKey` | `string \| null` | 否 | 供应商 API Key，仅允许写入，响应不返回正文 |

关联类型：[ModelProviderApi](#modelproviderapi)。

源码：[UpdateModelProviderInput](../../../packages/protocol/src/gateway/index.ts)。

## CreateModelConfigInput

新增模型配置；`id` 是 Provider 内唯一且发送给供应商的实际模型 ID。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `enabled` | `boolean` | 否 | 是否启用 |
| `capabilities` | `ModelCapability[]` | 否 | 能力或入口权限，具体值见类型列 |
| `contextWindow` | `number` | 否 | 本地上下文上限；省略时不限制，也不按窗口自动压缩 |
| `maxOutputTokens` | `number` | 是 | 单次模型响应的最大输出 Token 上限，必须为正整数 |
| `thinkingLevels` | `("off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max")[]` | 否 | 可选择的 Pi 思考等级；空数组禁用思考控制。 |
| `thinkingMode` | `ThinkingMode` | 否 | 仅 Claude 原生协议支持；省略时尝试读取内置目录。 |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | 否 | 新任务未显式选择时使用的等级。 |
| `reasoningSummary` | `"off" \| "auto"` | 否 | 仅 openai-responses 协议支持；省略时按关闭处理，请求不携带 reasoning.summary。 |
| `strictTools` | `boolean` | 否 | 仅 google-generative-ai / openai-responses / openai-chat-completions 支持；省略沿用 Pi 默认。 |
| `promptCacheKeyMode` | `"auto" \| "enabled" \| "disabled"` | 否 | 仅 openai-responses / openai-chat-completions 支持；省略沿用 Pi 默认。 |

关联类型：[ModelCapability](#modelcapability)、[ThinkingMode](#thinkingmode)。

源码：[CreateModelConfigInput](../../../packages/protocol/src/gateway/index.ts)。

## UpdateModelConfigInput

模型 ID 不可原地修改；`contextWindow: null` 清除上限，省略保持原值；`maxOutputTokens` 必填字段不允许清空。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 否 | 显示名称或资源名称 |
| `enabled` | `boolean` | 否 | 是否启用 |
| `capabilities` | `ModelCapability[]` | 否 | 能力或入口权限，具体值见类型列 |
| `contextWindow` | `number \| null` | 否 | 正整数设置上下文上限；null 清除上限并关闭自动压缩，省略保持原值 |
| `maxOutputTokens` | `number` | 否 | 正整数更新单次响应最大输出 Token；省略保持原值 |
| `thinkingLevels` | `("off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max")[]` | 否 | 允许选择的思考等级；空数组关闭思考 |
| `thinkingMode` | `ThinkingMode \| null` | 否 | Anthropic 原生思考模式 adaptive/budget |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| null` | 否 | null 清除默认等级。 |
| `reasoningSummary` | `"off" \| "auto" \| null` | 否 | 仅 openai-responses 协议支持；null 清除显式值并回到默认关闭。 |
| `strictTools` | `boolean \| null` | 否 | 仅 google-generative-ai / openai-responses / openai-chat-completions 支持；null 清除显式覆盖。 |
| `promptCacheKeyMode` | `"auto" \| "enabled" \| "disabled" \| null` | 否 | 仅 openai-responses / openai-chat-completions 支持；null 清除显式覆盖。 |

关联类型：[ModelCapability](#modelcapability)、[ThinkingMode](#thinkingmode)。

源码：[UpdateModelConfigInput](../../../packages/protocol/src/gateway/index.ts)。

## McpServerView

MCP Server 管理 API 的非敏感视图与请求 DTO。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `hasCredentials` | `boolean` | 是 | 是否已保存凭据 |
| `connectionStatus` | `"disconnected" \| "connected"` | 是 | 当前物理连接状态 |
| `environmentKeys` | `readonly string[]` | 否 | stdio 所需环境变量名称，不含值 |
| `headerKeys` | `readonly string[]` | 否 | HTTP 所需请求头名称，不含值 |
| `oauth` | `McpOAuthStateSummary` | 否 | 仅 `streamable-http` 返回的非敏感 OAuth 授权状态摘要，不含密钥与 Token |
| `publicOAuthRedirectUrl` | `string` | 否 | 使用 Gateway HTTPS 自动回调时提供的完整 `redirect_uri`，可用于第三方预注册 |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `enabled` | `boolean` | 是 | 是否启用 |
| `transport` | `McpTransportConfig` | 是 | MCP 传输配置；凭据仅通过 credentials 单独更新 |
| `configFingerprint` | `string` | 是 | 实际连接配置与凭据的稳定摘要，不含明文 |
| `credentialVersion` | `number` | 是 | 凭据内容摘要的数值编码；仅比较相等性，不保证递增 |
| `catalogStatus` | `"missing" \| "fresh" \| "stale"` | 是 | missing 无目录，fresh 有效，stale 已过期 |
| `catalogConfigFingerprint` | `string` | 否 | Catalog 对应连接配置指纹 |
| `catalogHash` | `string` | 否 | 完整 Catalog 摘要 |
| `version` | `number` | 是 | 配置内容摘要的数值编码；用于 expectedVersion，不保证递增 |
| `createdAt` | `string` | 是 | 本次进程装配或登记时间，ISO 8601 UTC |
| `updatedAt` | `string` | 是 | 本次进程内最近状态变化时间，ISO 8601 UTC |

关联类型：[McpTransportConfig](#mcptransportconfig)。

源码：[McpServerView](../../../packages/protocol/src/gateway/index.ts)。

## McpToolDescriptor

最近一次成功发现并通过宿主校验的 MCP Tool 定义。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `serverId` | `string` | 是 | 所属 MCP Server ID |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `canonicalName` | `string` | 是 | 内部规范工具名，用于依赖固化和审计 |
| `title` | `string` | 否 | 可选展示标题 |
| `description` | `string` | 是 | 说明文字 |
| `inputSchema` | `Record<string, unknown>` | 是 | 输入 JSON Schema |
| `schemaHash` | `string` | 是 | Schema 内容摘要 |
| `annotations` | `Record<string, unknown>` | 否 | 远端工具注解 |
| `discoveredAt` | `string` | 是 | 成功发现时间 |

源码：[McpToolDescriptor](../../../packages/protocol/src/domain/mcp.ts)。

## McpTransportConfig

MCP Server 支持的传输配置；凭据值只存在于凭据存储，不进入此类型。

```ts
| { type: 'stdio'; command: string; args: readonly string[]; environmentKeys: readonly string[]; protocol?: 'auto' | '2026-07-28' } | { type: 'streamable-http'; url: string; headerKeys: readonly string[]; protocol?: 'auto' | '2026-07-28'; oauth?: McpOAuthTransportConfig }
```

其中 `McpOAuthTransportConfig` 仅包含非敏感 OAuth 参数：`clientId?`、`callbackPort?`、`callbackUrl?`、`scope?`、`clientName?`、`authServerMetadataUrl?`、`authorizationEndpoint?`、`tokenEndpoint?`、`issuer?`。

源码：[McpTransportConfig](../../../packages/protocol/src/domain/mcp.ts)。

## CreateMcpServerInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `transport` | `McpTransportConfig` | 是 | MCP 传输配置；凭据仅通过 credentials 单独更新 |

关联类型：[McpTransportConfig](#mcptransportconfig)。

源码：[CreateMcpServerInput](../../../packages/protocol/src/gateway/index.ts)。

## UpdateMcpServerInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `expectedVersion` | `number` | 是 | 期望资源版本；必须使用最新读取值 |
| `name` | `string` | 否 | 显示名称或资源名称 |
| `enabled` | `boolean` | 否 | 是否启用 |
| `transport` | `McpTransportConfig` | 否 | MCP 传输配置；凭据仅通过 credentials 单独更新 |
| `credentials` | `Readonly<Record<string, string>> \| null` | 否 | 凭据名称/版本摘要或请求中的凭据映射，具体见模块说明 |
| `oauthClientSecret` | `string \| null` | 否 | 单独写入或清除预注册 OAuth `clientSecret`；不得与 `name`/`enabled`/`transport` 混合提交 |

关联类型：[McpTransportConfig](#mcptransportconfig)。

源码：[UpdateMcpServerInput](../../../packages/protocol/src/gateway/index.ts)。

## McpOAuthStateSummary

Streamable HTTP MCP Server 的非敏感 OAuth 状态摘要。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `supported` | `boolean` | 是 | 是否允许使用 OAuth（无静态 Authorization Header 时为 true） |
| `configured` | `boolean` | 是 | 是否在 `mcp.json` 显式配置了 `oauth` |
| `status` | `"not_configured" \| "authorization_required" \| "authorizing" \| "authorized"` | 是 | 当前 OAuth 授权状态 |
| `hasClientSecret` | `boolean` | 是 | 是否已保存预注册 `clientSecret` |
| `hasTokens` | `boolean` | 是 | 本地是否持有访问令牌 |
| `hasRefreshToken` | `boolean` | 是 | 本地是否持有可自动续期的 `refresh_token` |
| `expiresAt` | `string` | 否 | 访问令牌过期时间（ISO-8601） |
| `scope` | `string` | 否 | 已授予 Scope（空格分隔） |
| `issuer` | `string` | 否 | 授权服务器 Issuer 标识 |
| `lastError` | `string` | 否 | 最近一次 401/403 质询或授权失败的脱敏说明 |

源码：[McpOAuthStateSummary](../../../packages/protocol/src/domain/mcp.ts)。

## McpOAuthFlowView

内存中的 MCP OAuth 授权会话视图（不含 `codeVerifier`、独立 `state` 字段或 Token）。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `flowId` | `string` | 是 | 授权会话 ID |
| `serverId` | `string` | 是 | 目标 MCP Server ID |
| `status` | `"pending" \| "completed" \| "failed" \| "cancelled" \| "expired"` | 是 | 当前会话状态 |
| `authorizationUrl` | `string` | 否 | 待打开的授权页 URL（仅 `pending` 返回） |
| `redirectUrl` | `string` | 否 | 本次使用的 Gateway HTTPS 或本机回环回调 URI，不含响应参数 |
| `scope` | `string` | 否 | 本次请求的 Scope |
| `expiresAt` | `string` | 是 | 会话过期时间（ISO-8601） |
| `error` | `string` | 否 | 失败或超时时的脱敏原因 |
| `errorCode` | `string` | 否 | 失败或超时时的稳定错误码 |
| `authorized` | `boolean` | 否 | 授权完成后为 `true` |

## StartMcpOAuthResult

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `kind` | `"authorized" \| "redirect"` | 是 | `authorized` 表示通过 `refresh_token` 直接续签成功；`redirect` 表示需在浏览器完成授权 |
| `server` | `McpServerView` | 是 | 最新 Server 脱敏视图 |
| `flow` | `McpOAuthFlowView` | 否 | `kind === "redirect"` 时返回授权会话详情 |

源码：[StartMcpOAuthResult](../../../packages/protocol/src/gateway/index.ts)。

## ChannelAccountSummary

GET /v1/channels 返回的单账号非敏感状态。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `channelType` | `string` | 是 | 渠道类型 |
| `accountId` | `string` | 是 | 稳定接入账号 ID |
| `configured` | `boolean` | 是 | 账号是否仍在当前配置中 |
| `enabled` | `boolean` | 是 | 是否启用 |
| `defaultAgentId` | `string \| null` | 是 | 未显式选择时使用的默认 Agent ID |
| `agentIds` | `string[]` | 是 | 当前关联 Agent ID 列表 |
| `peerBindingCount` | `number` | 是 | 对话对象绑定数量 |
| `status` | `ChannelAccountStatus` | 是 | 当前状态，枚举见类型列 |
| `identityStatus` | `ChannelIdentityStatus` | 是 | unbound 当前配置身份尚未认证、verified 当前进程已认证当前配置身份；重启或更换机器人后重新认证 |
| `hasCredentials` | `boolean` | 是 | 是否已保存凭据 |
| `ingressBlockedCode` | `string \| null` | 是 | 当前接收阻断原因，无阻断为 null |
| `queueBlockedCode` | `string \| null` | 是 | 当前队列阻断原因，无阻断为 null |
| `deliveryBlockedCode` | `string \| null` | 是 | 当前投递阻断原因，无阻断为 null |
| `queuedCount` | `number` | 是 | 排队中的消息数 |
| `startingCount` | `number` | 是 | 已认领、正在创建任务的消息数 |
| `activeRunCount` | `number` | 是 | 活动 Run 数 |
| `noRunTerminalCount` | `number` | 是 | 未创建 Run 即收口的记录数 |
| `ingressRecordLimitReached` | `boolean` | 是 | 接收记录是否已达到容量限制 |
| `pendingDeliveryCount` | `number` | 是 | 待投递记录数 |
| `failedDeliveryCount` | `number` | 是 | 失败投递记录数 |
| `abandonedDeliveryCount` | `number` | 是 | 已放弃投递数 |
| `interruptedRunCount` | `number` | 是 | 已中断任务数 |
| `waitingApprovalRunCount` | `number` | 是 | 待审批任务数 |
| `lastConnectedAt` | `string \| null` | 是 | 最后连接时间，未知为 null |
| `lastErrorCode` | `string \| null` | 是 | 最近稳定错误标识，无错误为 null |
| `lastErrorMessage` | `string \| null` | 是 | 脱敏后的最近错误摘要，无错误或无摘要为 null |
| `lastErrorAt` | `string \| null` | 是 | 最近错误时间，无错误为 null |

关联类型：[ChannelAccountStatus](#channelaccountstatus)、[ChannelIdentityStatus](#channelidentitystatus)。

源码：[ChannelAccountSummary](../../../packages/protocol/src/gateway/index.ts)。

## MemoryInfo

内置常开记忆的只读信息，不提供开关或配置修订。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| `timeZone` | `string` | 是 | 有效日记时区，派生自应用 timeZone。 |
| `limits` | `{ readonly summaryBytes: number; readonly indexBytes: number; readonly residentBytes: number; readonly detailBytes: number; readonly profileFileBytes: number; readonly profileTotalBytes: number; readonly searchFiles: 1000; readonly searchBytes: number; readonly searchHits: 10; readonly searchOutputBytes: number; readonly tokenTarget: 4096; readonly getLines: 200; readonly getOutputBytes: number; }` | 是 | 宿主集中定义的容量和读取限额 |

源码：[MemoryInfo](../../../packages/protocol/src/domain/memory.ts)。

## MemoryDocument

管理界面读取的完整 Markdown 源文件。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `content` | `string` | 是 | 完整正文 |
| `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `bytes` | `number` | 是 | UTF-8 字节数 |
| `resident` | `boolean` | 是 | 是否属于新 Run 固定加载的文件 |

源码：[MemoryDocument](../../../packages/protocol/src/domain/memory.ts)。

## MemoryDocumentSummary

记忆文件摘要；agentId 由宿主目录归属派生，不能通过正文或路径指定。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `bytes` | `number` | 是 | UTF-8 字节数 |
| `resident` | `boolean` | 是 | 是否属于新 Run 固定加载的文件 |

源码：[MemoryDocumentSummary](../../../packages/protocol/src/domain/memory.ts)。

## MemoryMutationResult

文件成功提交后的最小结果；不维护记忆条目或历史正文回执。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `revision` | `string \| null` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `result` | `"created" \| "updated" \| "unchanged" \| "deleted"` | 是 | 操作结果或任务最终正文，按类型与状态判断 |

源码：[MemoryMutationResult](../../../packages/protocol/src/domain/memory.ts)。

## MemoryFragment

工具读取片段；游标不能跨文件或跨 revision 使用。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `content` | `string` | 是 | 完整正文 |
| `startLine` | `number` | 是 | 起始行，从 1 开始 |
| `complete` | `boolean` | 是 | 本次是否已完整读取 |
| `nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页 |

源码：[MemoryFragment](../../../packages/protocol/src/domain/memory.ts)。

## WriteMemoryDocumentInput

文件更新必须基于读取到的 revision；null 只允许新建。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `expectedRevision` | `string \| null` | 是 | 期望修订；与服务端当前版本不符时拒绝更新 |
| `content` | `string` | 是 | 完整正文 |

源码：[WriteMemoryDocumentInput](../../../packages/protocol/src/domain/memory.ts)。

## RecallSearchInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `sources` | `("files" \| "history")[]` | 否 | 搜索来源选择；解释结果中表示引用可读性 |
| `sessionId` | `string` | 否 | 所属会话 ID |
| `from` | `string` | 否 | 包含的时间下界，ISO 时间或日期 |
| `to` | `string` | 否 | 不包含的时间上界，ISO 时间或日期 |
| `currentWorkspaceOnly` | `boolean` | 否 | 是否只查当前工作目录；HTTP 管理入口没有工作目录，启用后历史不会命中 |
| `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |
| `query` | `string` | 是 | 字面搜索词，1～512 字符；整理 forget 必须提供明确关键词 |
| `scope` | `"daily" \| "people" \| "groups" \| "archive"` | 否 | 文件类别过滤，只用于文件来源 |
| `type` | `"fact" \| "preference" \| "decision" \| "commitment"` | 否 | 类型枚举 |
| `entity` | `string` | 否 | 按字面匹配的实体词，不推断身份或同义关系 |

源码：[RecallSearchInput](../../../packages/protocol/src/domain/history.ts)。

## RecallSearchResult

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `matches` | `(({ path: string; line: number; excerpt: string; revision: string; evidence?: "current" \| "historical" \| "expired" \| "uncertain"; type?: string \| null; eventTime?: string \| null; confirmedAt?: string \| null; } & { source: "file"; }) \| HistoryMatch)[]` | 是 | 有界命中片段；命中后仍须读取原文核对 |
| `history` | `{ sessions: number; messages: number; bytes: number; excluded: number; oversized: number; }` | 否 | 历史来源的扫描覆盖统计 |
| `nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页 |
| `scanned` | `{ files: number; bytes: number; scope: string; lastPath: string \| null; }` | 是 | 本次实际扫描覆盖统计 |
| `incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围 |
| `truncated` | `boolean` | 是 | 是否达到返回预算而截断 |

关联类型：[HistoryMatch](#historymatch)。

源码：[RecallSearchResult](../../../packages/protocol/src/domain/history.ts)。

## HistorySearchInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `query` | `string` | 是 | 字面搜索词，1～512 字符；整理 forget 必须提供明确关键词 |
| `sessionId` | `string` | 否 | 所属会话 ID |
| `from` | `string` | 否 | 包含的时间下界，ISO 时间或日期 |
| `to` | `string` | 否 | 不包含的时间上界，ISO 时间或日期 |
| `currentWorkspaceOnly` | `boolean` | 否 | 是否只查当前工作目录；HTTP 管理入口没有工作目录，启用后历史不会命中 |
| `type` | `"fact" \| "preference" \| "decision" \| "commitment"` | 否 | 类型枚举 |
| `entity` | `string` | 否 | 按字面匹配的实体词，不推断身份或同义关系 |
| `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |

源码：[HistorySearchInput](../../../packages/protocol/src/domain/history.ts)。

## HistorySearchResult

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `matches` | `HistoryMatch[]` | 是 | 有界命中片段；命中后仍须读取原文核对 |
| `scanned` | `{ sessions: number; messages: number; bytes: number; excluded: number; oversized: number; }` | 是 | 本次实际扫描覆盖统计 |
| `incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围 |
| `truncated` | `boolean` | 是 | 是否达到返回预算而截断 |
| `nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页 |

关联类型：[HistoryMatch](#historymatch)。

源码：[HistorySearchResult](../../../packages/protocol/src/domain/history.ts)。

## RecallGetInput

```ts
GetMemoryInput | HistoryGetInput
```

关联类型：[HistoryGetInput](#historygetinput)、[GetMemoryInput](#getmemoryinput)。

源码：[RecallGetInput](../../../packages/protocol/src/domain/history.ts)。

## HistoryGetInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `sourceRef` | `string` | 是 | 服务端返回的有权来源引用，不能作为授权凭据 |
| `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |
| `startLine` | `number` | 否 | 起始行，从 1 开始 |
| `lines` | `number` | 否 | 读取行数，1～200 |
| `expectedRevision` | `string` | 否 | 期望修订；与服务端当前版本不符时拒绝更新 |

源码：[HistoryGetInput](../../../packages/protocol/src/domain/history.ts)。

## HistoryFragment

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `source` | `"history"` | 是 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `sourceRef` | `string` | 是 | 服务端返回的有权来源引用，不能作为授权凭据 |
| `sessionId` | `string` | 是 | 所属会话 ID |
| `runId` | `string` | 是 | 关联 Run ID |
| `messageId` | `string` | 是 | 正式消息 ID |
| `role` | `"user" \| "assistant"` | 是 | 正式消息角色 user/assistant/tool，按接口限制返回 |
| `createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC |
| `runStatus` | `RunStatus` | 是 | 来源 Run 的实际状态 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `content` | `string` | 是 | 完整正文 |
| `startLine` | `number` | 是 | 起始行，从 1 开始 |
| `complete` | `boolean` | 是 | 本次是否已完整读取 |
| `nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页 |

关联类型：[RunStatus](#runstatus)。

源码：[HistoryFragment](../../../packages/protocol/src/domain/history.ts)。

## MemoryExplainInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 否 | 合法相对路径或资源路径，具体范围见模块约束 |
| `sourceRef` | `string` | 否 | 服务端返回的有权来源引用，不能作为授权凭据 |
| `expectedRevision` | `string` | 否 | 期望修订；与服务端当前版本不符时拒绝更新 |
| `startLine` | `number` | 否 | 起始行，从 1 开始 |
| `lines` | `number` | 否 | 读取行数，1～200 |

源码：[MemoryExplainInput](../../../packages/protocol/src/domain/history.ts)。

## MemoryExplanation

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 否 | 合法相对路径或资源路径，具体范围见模块约束 |
| `sourceRef` | `string` | 否 | 服务端返回的有权来源引用，不能作为授权凭据 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `retrievedAt` | `string` | 是 | 本次读取或解释的时间 |
| `evidence` | `MemoryEvidence[]` | 是 | 段落证据解释列表或来源当前性标记 |
| `sources` | `{ reference: string; available: boolean; reason?: string; fragment?: HistoryFragment; }[]` | 是 | 搜索来源选择；解释结果中表示引用可读性 |
| `incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围 |

关联类型：[HistoryFragment](#historyfragment)、[MemoryEvidence](#memoryevidence)。

源码：[MemoryExplanation](../../../packages/protocol/src/domain/history.ts)。

## MemoryEvidence

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `startLine` | `number` | 是 | 起始行，从 1 开始 |
| `title` | `string` | 是 | 可选展示标题 |
| `content` | `string` | 是 | 完整正文 |
| `type` | `"fact" \| "preference" \| "decision" \| "commitment" \| null` | 是 | 类型枚举 |
| `eventTime` | `string \| null` | 是 | 明确记载的事件时间，缺失为 null |
| `confirmedAt` | `string \| null` | 是 | 明确记载的确认时间，缺失为 null |
| `validUntil` | `string \| null` | 是 | 明确有效期限，缺失为 null |
| `applicability` | `string \| null` | 是 | 明确适用范围，缺失为 null |
| `status` | `"current" \| "expired" \| "historical" \| "uncertain"` | 是 | 当前状态，枚举见类型列 |
| `references` | `string[]` | 是 | 对应来源引用列表 |

源码：[MemoryEvidence](../../../packages/protocol/src/domain/history.ts)。

## MemoryRecallAudit

管理诊断仅投影现有执行事实；读取/回答引用不证明正确或因果贡献。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `runId` | `string` | 是 | 关联 Run ID |
| `calls` | `{ toolCallId: string; name: string; status: string; query?: string; range: string; hits: string[]; reads: string[]; coverage?: unknown; errorCode?: string; }[]` | 是 | 既有召回工具调用的审计投影 |
| `answerReferences` | `{ reference: string; read: boolean; }[]` | 是 | 回答中来源引用及是否存在对应读取的核对结果 |
| `incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围 |

源码：[MemoryRecallAudit](../../../packages/protocol/src/domain/history.ts)。

## CreateCurationInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `requestId` | `string` | 是 | 调用方生成的稳定请求 ID；重提同一输入复用任务 |
| `mode` | `"record" \| "refine" \| "forget"` | 是 | 操作或权限模式，取值见类型列 |
| `sessionId` | `string` | 否 | 所属会话 ID |
| `from` | `string` | 否 | 包含的时间下界，ISO 时间或日期 |
| `to` | `string` | 否 | 不包含的时间上界，ISO 时间或日期 |
| `query` | `string` | 否 | 字面搜索词，1～512 字符；整理 forget 必须提供明确关键词 |
| `paths` | `string[]` | 否 | 合法记忆相对路径数组，用于限定整理目标 |

源码：[CreateCurationInput](../../../packages/protocol/src/domain/memory-curation.ts)。

## ApplyCurationInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `expectedRevision` | `string` | 是 | 期望修订；与服务端当前版本不符时拒绝更新 |
| `indices` | `number[]` | 是 | 要接受的候选 index 数组，非空、不重复，最多 5 项 |

源码：[ApplyCurationInput](../../../packages/protocol/src/domain/memory-curation.ts)。

## CurationJob

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `version` | `1` | 是 | 资源或协议版本 |
| `id` | `string` | 是 | 稳定唯一标识 |
| `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| `requestId` | `string` | 是 | 调用方生成的稳定请求 ID；重提同一输入复用任务 |
| `requestDigest` | `string` | 是 | 规范化请求摘要，用于请求幂等核对 |
| `input` | `CreateCurationInput` | 是 | 本次任务输入或按声明 Schema 校验的 JSON 值 |
| `automatic` | `boolean` | 是 | 是否由后台自动生成的草稿 |
| `createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC |
| `updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC |
| `expiresAt` | `string` | 是 | 过期时间，ISO 8601 UTC |
| `timeZone` | `string` | 是 | 固化或有效 IANA 时区 |
| `status` | `CurationStatus` | 是 | 当前状态，枚举见类型列 |
| `baselineFingerprint` | `string` | 是 | 任务固化的来源起点指纹 |
| `modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID |
| `modelConfigFingerprint` | `string` | 是 | 固化的模型配置指纹，不含凭据 |
| `inputDocuments` | `{ path: string; revision: string \| null; }[]` | 是 | 整理输入文件的 path/revision，不持久化来源聊天全文 |
| `sources` | `CurationSource[]` | 是 | 搜索来源选择；解释结果中表示引用可读性 |
| `coverage` | `{ messages: number; bytes: number; incomplete: boolean; excluded: number; }` | 是 | 已选择消息、字节、排除数与不完整标记 |
| `candidates` | `CurationCandidate[]` | 是 | 候选摘要或带 before/after 的候选预览，具体见类型 |
| `usage` | `{ input: number; output: number; } \| null` | 是 | 计量不可得时为 null，不伪造零用量。 |
| `errorCode` | `string` | 否 | 内部可读错误标识；属于业务数据，不是外层数字 code |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `automaticThrough` | `Record<string, number>` | 否 | 自动批次可消费的各会话消息水位 |

关联类型：[CreateCurationInput](#createcurationinput)、[CurationCandidate](#curationcandidate)、[CurationStatus](#curationstatus)、[CurationSource](#curationsource)。

源码：[CurationJob](../../../packages/protocol/src/domain/memory-curation.ts)。

## CurationJobSummary

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `usage` | `{ input: number; output: number; } \| null` | 是 | 计量不可得时为 null，不伪造零用量。 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `version` | `1` | 是 | 资源或协议版本 |
| `id` | `string` | 是 | 稳定唯一标识 |
| `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| `requestId` | `string` | 是 | 调用方生成的稳定请求 ID；重提同一输入复用任务 |
| `requestDigest` | `string` | 是 | 规范化请求摘要，用于请求幂等核对 |
| `automatic` | `boolean` | 是 | 是否由后台自动生成的草稿 |
| `createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC |
| `updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC |
| `expiresAt` | `string` | 是 | 过期时间，ISO 8601 UTC |
| `timeZone` | `string` | 是 | 固化或有效 IANA 时区 |
| `status` | `CurationStatus` | 是 | 当前状态，枚举见类型列 |
| `baselineFingerprint` | `string` | 是 | 任务固化的来源起点指纹 |
| `modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID |
| `modelConfigFingerprint` | `string` | 是 | 固化的模型配置指纹，不含凭据 |
| `coverage` | `{ messages: number; bytes: number; incomplete: boolean; excluded: number; }` | 是 | 已选择消息、字节、排除数与不完整标记 |
| `candidates` | `CurationCandidate[]` | 是 | 候选摘要或带 before/after 的候选预览，具体见类型 |
| `errorCode` | `string` | 否 | 内部可读错误标识；属于业务数据，不是外层数字 code |
| `automaticThrough` | `Record<string, number>` | 否 | 自动批次可消费的各会话消息水位 |

关联类型：[CurationCandidate](#curationcandidate)、[CurationStatus](#curationstatus)。

源码：[CurationJobSummary](../../../packages/protocol/src/domain/memory-curation.ts)。

## CurationCandidate

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `index` | `number` | 是 | 候选在任务中的稳定序号，用于 indices 选择 |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `action` | `"write" \| "delete"` | 是 | 操作类别，按所在对象的类型枚举解释 |
| `expectedRevision` | `string \| null` | 是 | 期望修订；与服务端当前版本不符时拒绝更新 |
| `revision` | `string \| null` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `reason` | `string` | 是 | 可读原因或稳定原因标识 |
| `references` | `string[]` | 是 | 对应来源引用列表 |
| `status` | `CandidateStatus` | 是 | 当前状态，枚举见类型列 |
| `errorCode` | `string` | 否 | 内部可读错误标识；属于业务数据，不是外层数字 code |

关联类型：[CandidateStatus](#candidatestatus)。

源码：[CurationCandidate](../../../packages/protocol/src/domain/memory-curation.ts)。

## CurationPreview

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `job` | `CurationJob` | 是 | 完整整理任务 |
| `candidates` | `{ candidate: CurationCandidate; before: string; after: string; }[]` | 是 | 候选摘要或带 before/after 的候选预览，具体见类型 |

关联类型：[CurationJob](#curationjob)、[CurationCandidate](#curationcandidate)。

源码：[CurationPreview](../../../packages/protocol/src/domain/memory-curation.ts)。

## CurationControlSummary

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `initialized` | `boolean` | 是 | 是否已建立后台来源起点 |
| `state` | `"ready" \| "needs_rebaseline" \| "paused" \| "uninitialized"` | 是 | 宿主或后台控制当前状态 |
| `reason` | `string` | 否 | 可读原因或稳定原因标识 |
| `dailyCalls` | `number` | 是 | 当前任务时区日期内已使用的自动模型次数 |
| `lastAutomaticAt` | `string \| null` | 是 | 最近自动整理时间，无记录为 null |
| `lastSkippedMessages` | `number` | 否 | 最近批次明确跳过的来源消息数 |

源码：[CurationControlSummary](../../../packages/protocol/src/domain/memory-curation.ts)。

## TelemetryTrace

Trace 为可重建观察摘要，不代表 Run 的业务状态。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `traceId` | `string` | SDK 随机生成的非零 32 位十六进制标识 |
| `rootSpanId` | `string / null` | 已观察根；可能缺失 |
| `startTime`、`endTime` | `number`、`number / null` | Unix 毫秒；活动数据结束时间为 null |
| `spanCount`、`errorCount` | `number` | 已观察且去重的数量 |
| `active` | `boolean` | 是否观察到活动 Span |
| `integrity` | `"unknown"` | 不承诺完整，不能据此推断业务结果 |

## TelemetrySpan

版本化只读快照，完整契约见 [trace.ts](../../../packages/protocol/src/domain/trace.ts)。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `version` | `1` | 本地快照格式 |
| `context`、`parentContext` | `TelemetryContext`、`TelemetryContext / null` | traceId、spanId、traceFlags、可选 traceState/isRemote |
| `name`、`kind` | `string`、`INTERNAL / SERVER / CLIENT / PRODUCER / CONSUMER` | 稳定区间名称与 OTel 类型 |
| `statusCode`、`statusDescription` | `UNSET / OK / ERROR`、可选字符串 | 描述仅保留稳定错误码 |
| `startTime`、`endTime`、`duration` | `[seconds, nanoseconds]`、可空结束时间 | SDK 原精度时间与持续时间 |
| `resource` | `TelemetryResource` | 服务名称、版本、实例、可选 schema URL 与裁剪计数 |
| `scope` | `TelemetryScope` | 代码模块名称、版本、可选 schema URL、属性与裁剪计数 |
| `attributes` | `TelemetryAttributes` | 白名单有限标量及同类型有界数组，未知值省略 |
| `events` | `TelemetryEvent[]` | eventIndex、name、原精度 time、attributes、丢弃/裁剪计数，最多 128 |
| `links` | `TelemetryLink[]` | context、attributes 与丢弃/裁剪计数，最多 128 |
| `dropped`、`localDropped` | `{ attributes, events, links }` | 分别表示 SDK 丢弃与本地裁剪数量 |

单 Span 快照最多 64 KiB；字符串最多 1024 UTF-8 字节，属性最多 64，不复制正文、参数、结果、路径或凭据。`eventIndex` 与业务事件 `seq` 无关。Run 范围祖先骨架的 `name` 为 `keiko.ancestor`，只保留上下文与时间。

## TelemetryTracePage

`{ traces: TelemetryTrace[], nextCursor: string | null }`。列表倒序，游标绑定筛选条件；详见 [Trace API](./traces.md)。

## TelemetrySpanPage

`{ trace: TelemetryTrace, spans: TelemetrySpan[], nextCursor: string | null }`。Span 按开始时间及 ID 升序。

## TelemetryEventPage

`{ events: TelemetryEvent[], nextCursor: number | null }`。按原始 eventIndex 续读，首条下标为 0。

## TelemetryStatus

`enabled` 表示配置开关；`storage` 为 `starting / available / unavailable / absent`。`queueSpans`、`queueBytes` 包含待提交与唯一在途批次；`droppedSpans`、`droppedActiveSpans` 为进程内累计丢弃数量；`reasonCode` 是受限降级码或 null。不暴露数据库路径、异常对象或凭据。

## SessionPerformance

保留期内已采集的**最近 20 次**有效成功普通模型请求（`keiko.model.request`，按开始时间倒序）性能；两项在窗口内分别筛选有效样本，无样本时为 null。观察丢失、清除或过期可减少统计。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `averageFirstTokenMs` | `number \| null` | 是 | 最近 20 次有效样本中从实际模型流调用到首段有效输出的平均毫秒数，不要求具有 token 用量；无有效样本为 null |
| `tokensPerSecond` | `number \| null` | 是 | 最近 20 次有效样本中有效成功普通调用的累计输出 token / 同一批调用的累计请求秒数（端到端请求耗时）；缺少用量或有效请求耗时的调用跳过，无有效样本为 null |

源码：[SessionPerformance](../../../packages/protocol/src/domain/trace.ts)。

## SessionModelStatisticsResponse

独立的会话模型观察聚合，不含消息、工具历史或配置窗口。无样本与不可用的响应语义见[会话模型统计](./sessions.md#会话模型统计)。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `sessionId` | `string` | 是 | 所属会话 ID |
| `contextUsage` | `Omit<ConversationContextUsage, 'contextWindow'>` | 是 | 复用[上下文统计字段](#conversationcontextusage)，不含配置窗口 |
| `performance` | `SessionPerformance` | 是 | 复用[会话性能](#sessionperformance) |

源码：[SessionModelStatisticsResponse](../../../packages/protocol/src/gateway/conversation.ts)。

## ExtensionListResponse

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `settingsRevision` | `string` | 是 | 整文件配置修订；冲突后重新读取并合并 |
| `extensions` | `ExtensionView[]` | 是 | 扩展安装和分域状态 |
| `trustNotice` | `string` | 是 | 扩展受信运行的权限说明 |

关联类型：[ExtensionView](#extensionview)。

源码：[ExtensionListResponse](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionView

管理目录区分磁盘期望状态和本次激活快照；不返回凭据正文。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `extensionId` | `string` | 是 | 完整 npm 包名 |
| `version` | `string \| null` | 是 | 最近一次成功安装的版本，包含主动降级；未安装产物时为 null，与配置目标及运行版本独立 |
| `settings` | `ExtensionSetting` | 否 | 完整扩展配置，选择已安装精确 version |
| `activeSettings` | `ExtensionSetting` | 否 | 当前已应用的 Host 配置 |
| `package` | `ExtensionPackage` | 否 | 已核验的标准包字段；清单位于 package.keiko |
| `status` | `ExtensionStatus` | 是 | 当前状态，枚举见类型列 |
| `diagnostic` | `ExtensionDiagnostic` | 否 | 聚合诊断 |
| `hostStatus` | `ExtensionStatus` | 是 | Host 实际状态，`registered` 表示待触发 |
| `hostDiagnostic` | `ExtensionDiagnostic` | 否 | Host 诊断 |
| `hostTools` | `HostToolDescriptor[]` | 否 | 已应用 Host 的工具描述，待触发时来自静态清单 |
| `clientStatus` | `"disabled" \| "active" \| "blocked"` | 是 | Client 目录发布状态 |
| `clientDiagnostic` | `ExtensionDiagnostic` | 否 | Client 目录诊断 |
| `activationId` | `string` | 否 | 本次扩展激活 UUID |
| `generation` | `number` | 否 | 进程内激活代际 |
| `installed` | `readonly { version: string; digest: string; packageName: string; package: ExtensionPackage; }[]` | 是 | 每版本最后一次确认安装的摘要、包名及对应配置 Schema |
| `pendingChanges` | `boolean` | 是 | 期望设置或安装内容尚未生效，需重启扩展 |

关联类型：[ExtensionSetting](#extensionsetting)、[ExtensionPackage](#extensionpackage)、[ExtensionDiagnostic](#extensiondiagnostic)、[ExtensionStatus](#extensionstatus)。

源码：[ExtensionView](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionSetting

只选择已安装的精确版本，不接受 development 或 automationBindings。

```ts
{
  version: string
  enabled?: boolean
  host?: { enabled?: boolean }
  client?: { enabled?: boolean; artifactDigest?: string }
  configVersion?: number
  config?: Record<string, JsonValue>
  configurationRevision?: string
}
```

源码：[ExtensionSetting](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionManifest

唯一作者清单，保存于 `package.json.keiko`。包名、版本和 exports 不在此重复声明；不接受 capabilities 或独立 publisher/id。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `manifestVersion` | `1` | 是 | 当前清单格式 |
| `api` | `string` | 是 | 所需公开 API SemVer 范围，开启 includePrerelease，允许只写 `>` 或 `>=` 下限 |
| `permissions` | `ExtensionPermission[]` | 否 | 申请权限，缺省空；实际调用还须核验安装批准权限 |
| `activationEvents` | `ExtensionActivationEvents` | 否 | 各域的激活事件，省略某域时使用 `onStartupFinished` |
| `services` | `ExtensionServicesDeclaration` | 否 | 按 Host 与 Client 声明服务依赖与提供项 |
| `contributes` | `ExtensionManifest['contributes']` | 否 | 配置声明、Host 命令及 [工具声明](#extensiontooldeclaration) |

源码：[ExtensionManifest](../../../packages/protocol/src/extension/manifest.ts)。贡献字段见下方对应声明。

## ExtensionPackage

宿主读取的标准 npm 包字段。未知 npm 元数据可以存在于原包，但不会自动进入管理响应、IPC 或公开目录；宿主交付认可字段，依赖完整性另存安装记录。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 是 | 完整 npm 包名，亦为 extensionId；不增加另一份身份 |
| `version` | `string` | 是 | 精确 SemVer 软件版本 |
| `description` | `string` | 否 | 展示优先采用此字段，缺省显示 name |
| `type` | `"module"` | 是 | 扩展入口固定 ESM |
| `engines` | `{ keiko: string; node?: string }` | 是 | 宿主兼容范围及可选 Node 范围；keiko 范围开启 includePrerelease，允许只写 `>` 或 `>=` 下限 |
| `exports` | `ExtensionPackageExport` | 是 | `.` 为 Host，`./client` 为 Client。按运行域选择条件导出 |
| `keiko` | `ExtensionManifest` | 是 | 唯一能力清单 |
| `dependencies` | `Record<string, string>` | 否 | 标准生产依赖声明；对外字段投影可省略依赖来源 |

源码：[ExtensionPackage](../../../packages/protocol/src/extension/manifest.ts)。宿主不维护另一份展平 Manifest 或 Resolved 包装类型。

## ExtensionInstallRequest

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `extensionId` | `string` | 否 | 更新时固定目标完整包名；省略时从包读取 |
| `source` | `{ kind: "local"; path: string } 或 { kind: "registry"; spec: string }` | 是 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `dryRun` | `boolean` | 否 | true 仅预检，false 提交安装 |
| `expectedDigest` | `string` | 提交必填 | 本次预检所得摘要；dryRun: true 时可省略 |
| `expectedRevision` | `string` | 否 | 手动更新固定预检时的整份配置修订；冲突不登记内容 |

源码：[ExtensionInstallRequest](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionInstallPreview

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `extensionId` | `string` | 是 | 完整 npm 包名 |
| `candidate` | `{ packageName: string; digest: string; package: ExtensionPackage; }` | 是 | 预检候选或整理候选摘要 |
| `installed` | `boolean` | 是 | 此扩展 ID 是否至少有一个已安装产物 |
| `installation` | `ExtensionInstallation` | 是 | 来源、根包 SRI、完整生产依赖和批准权限 |

关联类型：[ExtensionPackage](#extensionpackage)。

源码：[ExtensionInstallPreview](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionSettingsPatch

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `expectedRevision` | `string` | 是 | 期望修订；与服务端当前版本不符时拒绝更新 |
| `settings` | `ExtensionSetting` | 是 | 完整扩展配置，选择已安装精确 version |
| `inputs` | `Record<string, JsonValue>` | 否 | 一次性只写输入，仅交付 configure；缺省保留原凭据，不进入普通配置或响应 |

关联类型：[ExtensionSetting](#extensionsetting)。

源码：[ExtensionSettingsPatch](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionSettingsPatchResponse

仅保存期望配置后的生效提示，不表示活动实例已经替换。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `settingsRevision` | `string` | 是 | 保存后的整文件配置修订 |
| `pendingChanges` | `boolean` | 是 | 配置或安装内容尚待重启扩展生效 |

源码：[ExtensionSettingsPatchResponse](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionHostRestartRequest

重启共享宿主并按最新配置重新激活全部 Host 扩展；同时核对整文件修订和完整目标指纹，防止安装同版本新摘要后旧请求仍然生效。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `expectedRevision` | `string` | 是 | 期望修订；与服务端当前版本不符时拒绝更新 |
| `expectedTargetFingerprint` | `string` | 是 | 使用 `ExtensionHostStatus.targetFingerprint` |

关联类型：[ExtensionHostStatus](#extensionhoststatus)。

源码：[ExtensionHostRestartRequest](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionHostOperationResponse

HTTP 202 只表示受理，调用方须查询 committed／blocked／failed 终态。操作保留在当前 Gateway 内存中，重启后不恢复。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `operation` | `ExtensionHostOperation` | 是 | 最近一次共享宿主操作 |

关联类型：[ExtensionHostOperation](#extensionhostoperation)。

源码：[ExtensionHostOperationResponse](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionHostOperation

记录统一操作的固定目标、当前阶段和实际部分结果；不会自动重放原调用或 Run。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `operationId` | `string` | 是 | 当前进程内操作 UUID |
| `kind` | `"restart" \| "recover"` | 是 | 重启共享宿主或后台自动故障恢复 |
| `targetFingerprint` | `string` | 是 | 本次固定目标摘要 |
| `phase` | `ExtensionHostPhase` | 是 | 当前阶段 |
| `failedPhase` | `ExtensionHostPhase` | 否 | 失败或阻塞前的执行阶段 |
| `extensions` | `string[]` | 是 | 受影响扩展 ID |
| `results` | `{ extensionId: string; status: ExtensionStatus; reason?: string; }[]` | 是 | 扩展实际结果，允许部分失败 |
| `reason` | `string` | 否 | 稳定原因标识 |

关联类型：[ExtensionHostPhase](#extensionhostphase)、[ExtensionStatus](#extensionstatus)。

源码：[ExtensionHostOperation](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionHostStatus

目标与活动状态分别展示；手动重启按当前最新配置重建，自动故障恢复沿用最后接受快照。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `state` | `"idle" \| "starting" \| "running" \| "stopping" \| "recovering" \| "failed" \| "blocked"` | 是 | 共享后台宿主状态；纯客户端扩展不要求进程运行 |
| `hostId` | `string` | 否 | 当前专用子进程身份 |
| `settingsRevision` | `string` | 是 | 整文件配置修订 |
| `targetFingerprint` | `string` | 是 | 当前最新配置的目标指纹 |
| `pendingChanges` | `boolean` | 是 | 存在尚未重启生效的目标差异 |
| `recoveryCount` | `number` | 是 | 最近 5 分钟的宿主故障次数 |
| `blockers` | `{ extensionId?: string; runId?: string; reason: string; }[]` | 是 | 无法继续操作的具体原因 |
| `operation` | `ExtensionHostOperation` | 否 | 当前 Gateway 最近一次操作 |

关联类型：[ExtensionHostOperation](#extensionhostoperation)。

源码：[ExtensionHostStatus](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionRemoveRequest

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `expectedRevision` | `string` | 是 | 期望修订；与服务端当前版本不符时拒绝更新 |

源码：[ExtensionRemoveRequest](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionClientCallRequest

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `expectedActivationId` | `string` | 是 | 预期本次扩展激活 UUID |
| `callId` | `string` | 是 | 调用方生成的 UUID，本次调用身份 |
| `input` | `JsonValue` | 是 | 本次调用的有界纯 JSON 输入 |

关联类型：[JsonValue](#jsonvalue)。

源码：[ExtensionClientCallRequest](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionClientCallResponse

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `callId` | `string` | 是 | 调用方生成的 UUID，本次调用身份 |
| `output` | `JsonValue` | 是 | 扩展返回的有界纯 JSON 结果 |

关联类型：[JsonValue](#jsonvalue)。

源码：[ExtensionClientCallResponse](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionClientCatalog

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `keikoVersion` | `string` | 是 | 当前主程序构建版本；独立 API 包版本另行核验 |
| `viewProtocolVersion` | `"extension-client/3"` | 是 | Client 装配协议 |
| `settingsRevision` | `string` | 是 | 当前设置修订 |
| `extensions` | `ExtensionClientCatalogEntry[]` | 是 | 已启用且通过目录核验的 Client 模块 |

关联类型：[ExtensionClientCatalogEntry](#extensionclientcatalogentry)。

源码：[ExtensionClientCatalog](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionClientCatalogEntry

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `package` | `ExtensionPackage` | 是 | 已核验的标准包字段；不透传任意 npm 元数据 |
| `configuration` | `ExtensionConfiguration` | 是 | 客户端可见的非敏感配置快照 |
| `resource` | `ExtensionClientModuleResource` | 是 | Client 公开资源身份 |
| `hostActive` | `boolean` | 是 | 同摘要 Host 是否活动 |
| `hostActivationId` | `string` | 否 | 同摘要已应用 Host 的 UUID，用于调用桥，也可指向待触发候选 |

关联类型：[ExtensionPackage](#extensionpackage)、[ExtensionClientModuleResource](#extensionclientmoduleresource)、[ExtensionConfiguration](#extensionconfiguration)。

源码：[ExtensionClientCatalogEntry](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionClientModuleResource

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `access` | `"public-static-v1"` | 是 | 资源协议，固定 public-static-v1 |
| `extensionId` | `string` | 是 | 完整 npm 包名 |
| `activationId` | `string` | 是 | 摘要与普通配置派生的 Client 目录激活键 |
| `generation` | `number` | 是 | Client 目录保留字段，当前为 0 |
| `artifact` | `ExtensionArtifact` | 是 | 已安装精确产物摘要 |
| `resourceBasePath` | `string` | 是 | v1/extension-assets/<编码包名>/<digest>/<activationId>/ 相对基址 |
| `entryPath` | `string` | 是 | 相对安装树的公开入口路径，位于 node_modules/<完整包名>/ 下 |
| `publicFiles` | `readonly string[]` | 是 | 本次允许访问的逐文件公开清单 |

关联类型：[ExtensionArtifact](#extensionartifact)。

源码：[ExtensionClientModuleResource](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionConfiguration

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `number \| null` | 是 | 当前配置 Schema 版本，未声明为 null |
| `values` | `Readonly<Record<string, JsonValue>>` | 是 | 按 Schema 校验后的非敏感配置值 |

关联类型：[JsonValue](#jsonvalue)。

源码：[ExtensionConfiguration](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionArtifact

```ts
{ kind: 'installed'; digest: string }
```

源码：[ExtensionArtifact](../../../packages/protocol/src/extension/runtime.ts)。

## ExtensionDiagnostic

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `code` | `string` | 是 | 业务数据中的可读诊断标识，区别于外层数字 code |
| `message` | `string` | 是 | 脱敏说明文字 |

源码：[ExtensionDiagnostic](../../../packages/protocol/src/extension/runtime.ts)。

## JsonValue

扩展公共协议仅传递 JSON；调用、配置和存储不接受运行时对象。

```ts
null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
```

源码：[JsonValue](../../../packages/protocol/src/extension/common.ts)。

## SkillSource

Skill 固定发现来源；workspace 指当前 Run 的实际工作目录，builtin 为安装包资源。

```ts
'agent' | 'workspace' | 'user' | 'builtin'
```

源码：[SkillSource](../../../packages/protocol/src/domain/skill.ts)。

## GatewayRuntimeMetadata

Gateway 运行时文件中保存的非敏感进程元数据。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `instanceId` | `string` | 是 | 数据目录的持久实例 ID；首次启动生成 16 个 URL 安全随机字符，重启和迁移保持不变。 |
| `pid` | `number` | 是 | Gateway 进程 ID。 |
| `version` | `string` | 是 | Gateway 版本。 |
| `protocolVersion` | `number` | 是 | HTTP/SSE 协议版本。 |
| `host` | `string` | 是 | 实际绑定的主机。 |
| `port` | `number` | 是 | 实际监听端口。 |
| `basePath` | `string` | 新源码返回 | 实际 HTTP 挂载路径；历史省略按 `/` 处理。 |
| `startedAt` | `string` | 是 | 进程启动时间（ISO 8601）。 |
| `executable` | `string` | 是 | 启动入口路径。 |

源码：[GatewayRuntimeMetadata](../../../packages/protocol/src/gateway/index.ts)。

## GatewayState

Gateway 进程生命周期状态。 `ready` 之前不接受业务写请求，`draining` 只允许查询和必要的取消操作。

```ts
'starting' | 'ready' | 'draining' | 'stopped' | 'failed'
```

源码：[GatewayState](../../../packages/protocol/src/gateway/index.ts)。

## GatewayCapability

Gateway 对客户端公开的能力标识。

```ts
| 'runs' | 'sse' | 'event-stream-ws' | 'notifications-stream' | 'approvals' | 'recovery' | 'agents' | 'agent-management' | 'agent-permanent-deletion' | 'jobs' | 'global-sessions' | 'run-working-directory' | 'projects' | 'project-worktrees' | 'file-manager' | 'managed-browser' | 'workspace-terminal' | 'git-commits' | 'model-providers' | 'mcp-management' | 'mcp-direct-catalog' | 'message-channels' | 'agent-access-modes' | 'agent-skills' | 'skill-management' | 'agent-memory' | 'conversation-history' | 'system-traces' | 'chat-images' | 'chat-attachments' | 'sandbox-chat-attachments' | 'session-input-queue' | 'session-plans' | 'plan-implementation' | 'inline-commands' | 'inline-references' | 'questions' | 'system-settings' | 'system-update' | 'system-backup' | 'secret-vault' | 'user-auth' | 'automations' | 'sandbox-execution'
```

源码：[GatewayCapability](../../../packages/protocol/src/gateway/index.ts)。

## SystemSettings

当前连接的 Gateway 更新设置，读取不会访问发布源。源码：[update.ts](../../../packages/protocol/src/gateway/update.ts)。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `channel` | string | 是 | 默认 stable；兼容 CLI 保存的其他 dist-tag |
| `currentVersion` | string | 是 | 当前 Gateway 版本，元数据不可读时为 unknown |
| `registry` | string | 是 | 实际检查源，不含凭据 |
| `source` | `"github" \| "newrankcn"` | 否 | 命中官方预置源时返回对应标识；自定义镜像或普通 npm 安装省略 |
| `sourceType` | oss-distribution / legacy-oss / npm | 新源码返回 | 完整包、历史 SEA 或用户手动安装 |
| `product` / `target` | service / desktop；目标字符串 | 按来源 | 完整包及历史 SEA 的 OSS 检查提供明确目标 |

## UpdateSystemSettingsInput

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `channel` | `"stable" \| "beta" \| "alpha"` | 否（与 `source` 至少提供一项） | OSS 使用同名渠道指针 |
| `source` | `"github" \| "newrankcn"` | 否（与 `channel` 至少提供一项） | 受控官方预置更新源；普通 npm/源码模式拒绝提交 |

## KeikoUpdateCheckResult

自动或手动检查的结果，继承 [SystemSettings](#systemsettings) 的全部字段，并新增：

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `latestVersion` | string | 是 | 本目标在所查 OSS 通道的版本；历史 SEA 同样返回真实版本，普通 npm 未查询远端时等于 currentVersion |
| `status` | update_available / up_to_date / current_ahead / manual_update | 是 | 目标更高、相同、当前更高或显式手动管理 |
| `candidate` | KeikoSelectedDistribution | 新 OSS 包返回 | 固定的完整发行身份，提交时原样回传 |
| `reason` | string | 否 | 手动管理等说明 |
| `checkedAt` | string | 是 | 检查完成时间，ISO 8601 UTC |
| `publishedAt` | string | 否 | registry 中目标版本的实际发布时间，ISO 8601 UTC |
| `releaseNotes` | KeikoRelease | 否 | 精确目标版本的发布说明；未提供或格式无效时省略 |

源码：[update.ts](../../../packages/protocol/src/gateway/update.ts)。接口见[系统设置与检查更新](./gateway.md#7-读取系统设置)。

## KeikoRelease

主包 `package.json.keikoRelease` 与更新检查返回的冻结快照，源码：[release.ts](../../../packages/protocol/src/gateway/release.ts)。内容由维护者手写的 Git 附注标签解析生成，步骤见[标签发布说明](../../release/README.md)，不再维护仓库内的变更目录或发布清单文件。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | 1 | 是 | 说明格式版本，未知版本不展示 |
| `version` / `channel` | string | 是 | 必须匹配所查精确版本与通道，stable 对应 npm latest |
| `baseVersion` | string 或 null | 是 | 本说明的可选比较基线，低于目标版本；null 表示未指定，不能据此判断首次发布 |
| `summary` | string | 是 | 用户可读的非空摘要，最多 1000 字符 |
| `changes` | KeikoReleaseChange[] | 是 | 1–100 条，ID 不重复；摘要与条目 ID/文案合计最多 32768 字符 |

KeikoReleaseChange 包含 `id`（1–128 位小写字母、数字、连字符，首位不得为连字符）、`kind`（added / changed / fixed / breaking / known_issue）、`text`（非空纯文本，最多 1000 字符）。ID 由标签解析器生成，仅在本版说明内去重；页面按分类展示，不执行 HTML，不根据其他通道推导包含关系。

## KeikoSelectedDistribution

源码：[distribution.ts](../../../packages/protocol/src/gateway/distribution.ts)。服务端从可信静态源产生，页面只保留和回传，不提供执行路径。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `source` / `channel` | string | 无凭据 HTTPS 静态根与本次渠道 |
| `manifestPath` / `manifestSha256` | string | 产品/完整版本/目标下的固定清单路径与 SHA-256 |
| `manifest` | KeikoDistributionManifest | 格式 1；kind、serviceVersion、可选 appVersion、target、源码/业务/依赖摘要、协议范围、Node/rg 身份、桌面 hostSourceSha256/hostRuntime、artifacts、signing 与 licenses |

artifacts 固定完整归档的 path、size、sha256、purpose（install/update）；不提供组件补装。kind=desktop 的应用版本、服务版本、宿主源码与宿主运行环境分别表达；Windows 另要求 hostFilesSha256 绑定随附宿主/.NET 文件清单。正式签名桌面发行的 signing 同时要求身份参数摘要 identitySha256 与实际叶证书 DER 摘要 certificateSha256，unsigned 不携带证书字段。原生宿主、打包、完整候选校验与独立更新事务均已接源码，尚未运行验收。格式、命名空间、目标或控制协议不符时拒绝。

## ApplyKeikoUpdateInput

Gateway 接收 `targetVersion`、`channel`、`registry` 三个必需字符串字段，并要求提交同次检查的 `candidate` 完整对象。历史 SEA 和普通 npm 不支持提交页面更新；完整包请求缺少候选时拒绝执行。其他字段、部分快照或空请求均拒绝。快照只用于核对，不能覆盖服务端的源和通道。响应未知时必须连同幂等键一起复用。详见[提交页面更新](./gateway.md#11-提交页面更新)。

## KeikoUpdateStatus

页面更新支持情况及最近操作，源码：[update.ts](../../../packages/protocol/src/gateway/update.ts)。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `supported` | boolean | 是 | 当前安装来源、权限和系统任务环境是否支持页面更新 |
| `reason` | string | 否 | 不支持原因；业务读取不要求安装支持更新 |
| `active` | boolean | 是 | 包括命令已完成但执行进程仍在收尾的状态 |
| `operation` | KeikoUpdateOperation 或 null | 是 | 最近一次操作，无历史列表 |
| `activeWork` | KeikoUpdateActiveWorkSummary | 否 | 更新确认前展示的活跃会话与阻断性任务摘要 |

### KeikoUpdateActiveWorkSummary

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `resumableRuns` | number | 是 | 当前进行中且重启后可自动恢复的 Run 数量（`pending`/`running`/`interrupted`） |
| `waitingApprovalRuns` | number | 是 | 当前保持 `waiting_approval` 的 Run 数量 |
| `waitingInputRuns` | number | 是 | 当前保持 `waiting_input` 的 Run 数量 |
| `inFlightSideEffectTools` | number | 是 | 当前正在物理执行中的有副作用工具调用数 |
| `queuedInputs` | number | 是 | 尚未送达的待处理会话排队输入条数 |
| `blockingJobs` | number | 是 | 阻断在线更新的破坏性后台任务数（`agent.delete` / `session.delete`） |

## KeikoUpdateOperation

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `version` | 1 | 是 | 记录格式版本 |
| `id` / `idempotencyKey` | string | 是 | 服务端操作 UUID 与最近提交幂等键 |
| `channel` / `registry` | string | 是 | 本次通道及不含凭据的源 |
| `previousGatewayVersion` | string | 是 | 提交时的 Gateway 版本 |
| `targetVersion` | string | 是 | 已接受并固定的完整安装版本 |
| `candidate` | KeikoSelectedDistribution | 新完整包操作有 | 与检查、下载及恢复贯通的完整候选身份，不重新解析渠道 |
| `startedAt` / `finishedAt` | string | 前者是 | ISO 8601 UTC；结束时间仅在有收尾事实时写入 |
| `state` | running / succeeded / failed / interrupted | 是 | 与进程退出状态分开判断 |
| `processes` | `{ pid: number, fingerprint: string }[]` | 是 | 同时绑定 PID 与启动事实，避免 PID 复用 |
| `pendingSpawns` | string[] | 是 | 尚未完成身份登记的启动标记；未知状态阻止新更新 |
| `progress` | `{ stage: KeikoUpdateStage, startedAt: string }[]` | 是 | 实际进入的阶段及 ISO 8601 UTC 开始时间，按执行顺序追加 |
| `result` | KeikoUpdateResult | 否 | 沿用 CLI 结构化结果，区分 CLI、服务定义和运行版本 |
| `error` | `{ code: string, message: string }` | 否 | 脱敏字符串原因，不改写为 HTTP 外层数字码 |

KeikoUpdateStage 依次为 `preparing`（准备）、`checking`（检查版本）、`installing`（下载并安装）、`staging`（校验更新文件）、`restarting`（切换并重启服务）、`verifying`（确认结果）。未执行的阶段不记录；下一条阶段的 `startedAt` 或操作 `finishedAt` 确定阶段耗时，阶段数不代表字节进度或整体完成百分比。断连期间仅保留最后已知进度，不能据此确认后台仍处于该阶段。

来源记录 KeikoUpdateLauncher 为 version=1 的 direct（installDir）或 npm（packageRoot、node、prefix）联合类型，只由安装入口登记，不作为 HTTP 提交参数。浏览器跳过和检测间隔属于本地偏好，不写入上述服务端操作记录。

## ToolPolicyAction

会话工作目录路径与资源访问策略契约。

```ts
'allow' | 'ask' | 'deny'
```

源码：[ToolPolicyAction](../../../packages/protocol/src/domain/workspace.ts)。

## SessionKey

Session 路由键；实体 ID 与逻辑路由键保持独立。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `length` | `number` | 是 | Returns the length of a String object. |

源码：[SessionKey](../../../packages/protocol/src/domain/session-key.ts)。

## ThinkingLevel

```ts
(typeof THINKING_LEVELS)[number]
```

源码：[ThinkingLevel](../../../packages/protocol/src/domain/model.ts)。

## SessionStatus

会话生命周期，与 Run 执行状态及删除任务进度分开。active 为当前可用会话；archived 为已被新会话替换的历史。只有 archived 按 createdAt + retentionDays 计算到期，active 不参与自动清理。清退由全局 session.delete Job 管理，先持久化意图再执行本地取消和实体删除，恢复以实体与目录事实为准，Session 在实体删除前保持 archived；已登记任务时 expiresAt 投影不晚于请求时间，关闭策略或延长保留期不撤销清退。

```ts
'active' | 'archived'
```

源码：[SessionStatus](../../../packages/protocol/src/domain/session.ts)。

## RunStatus

Run 生命周期状态

```ts
| 'pending' | 'running' | 'waiting_approval' | 'waiting_input' | 'interrupted' | 'cancelling' | 'completed' | 'failed' | 'cancelled'
```

源码：[RunStatus](../../../packages/protocol/src/domain/session.ts)。

## DmScope

外部私聊历史的归并范围，始终按 Agent 隔离，不限制会话控制指令。 - main：Agent 全局共享，同一 Agent 采用此模式的私聊与本地主会话共用历史。 - per-peer：按用户共享，只按用户 ID 区分，跨渠道、机器人账号归并。 - per-channel-peer：按渠道和用户共享，同渠道的机器人账号之间归并。 - per-account-channel-peer：按机器人和用户隔离，包含渠道类型和账号维度。 用户按渠道提供的 ID 比较，不自动关联跨平台身份；群组和频道不受此配置影响。

```ts
| 'main' | 'per-peer' | 'per-channel-peer' | 'per-account-channel-peer'
```

源码：[DmScope](../../../packages/protocol/src/domain/channel.ts)。

## RunExecutionSnapshot

执行来源包括 `local`、`channel` 和 `web`。本地来源从 Session 派生，渠道来源从原收件关联派生，外部会话的 Web 续聊来源从正式送达的输入恢复，包含 `operatorId` 和可选 `targetInboxId`。后者的 `runtimeKey` 使用 `baseSessionKey`。

源码：[RunExecutionSnapshot](../../../packages/protocol/src/domain/session.ts)。

## ChannelPeer

对话目标身份：私聊为用户、群聊为群；与本条消息的发送者独立，展示名称不得用于寻址。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `kind` | `PeerKind` | 是 | 资源或操作类别，取值见类型列 |
| `id` | `string` | 是 | 稳定唯一标识 |

关联类型：[PeerKind](#peerkind)。

源码：[ChannelPeer](../../../packages/protocol/src/domain/channel.ts)。

## PeerKind

外部消息渠道支持的稳定对端形态。

```ts
'direct' | 'group' | 'channel'
```

源码：[PeerKind](../../../packages/protocol/src/domain/channel.ts)。

## MessageRole

消息角色

```ts
'user' | 'assistant' | 'tool'
```

源码：[MessageRole](../../../packages/protocol/src/domain/session.ts)。

## AccessMode

Agent 的本地工具访问模式；配置缺省时由宿主解析为 auto。

```ts
'auto' | 'full'
```

源码：[AccessMode](../../../packages/protocol/src/domain/agent.ts)。

## AgentContextSnapshot

本次执行的内存常驻档案；恢复重新读取当前源文件，不写入 Run。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `version` | `1` | 是 | 资源或协议版本 |
| `memoryEnabled` | `boolean` | 是 | 是否已装配记忆能力；普通执行按当前装配为 true，无宿主装配时不可用。 |
| `tokenEstimate` | `number` | 否 | 宿主估算的上下文 Token |
| `tokenMeasurement` | `"estimate"` | 否 | 固定 estimate，表示估算 |
| `memoryTimeNotes` | `readonly string[]` | 否 | 与正文分别固化的时效解释，不修改文件内容或其 revision。 |
| `documents` | `readonly ContextDocument[]` | 是 | 源文档快照或记忆文件列表 |
| `diagnostics` | `readonly string[]` | 是 | 未自动读取工作区规则的策略原因，不包含正文。 |

关联类型：[Run](#run)、[ContextDocument](#contextdocument)。

源码：[AgentContextSnapshot](../../../packages/protocol/src/domain/memory.ts)。

## ContextDocument

本次新建或恢复执行时读取的完整源正文；revision 是原始文件字节的 SHA-256，执行期间保持本次内容。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `kind` | `ContextDocumentKind` | 是 | 资源或操作类别，取值见类型列 |
| `source` | `"agent" \| "workspace"` | 是 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `content` | `string` | 是 | 完整正文 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |

关联类型：[ContextDocumentKind](#contextdocumentkind)。

源码：[ContextDocument](../../../packages/protocol/src/domain/memory.ts)。

## ContextDocumentKind

上下文职责与内容来源分别记录，排列顺序不代表授权优先级。

```ts
| 'identity' | 'soul' | 'user' | 'agent-instructions' | 'workspace-instructions' | 'memory' | 'people-index' | 'groups-index'
```

源码：[ContextDocumentKind](../../../packages/protocol/src/domain/memory.ts)。

## WorkingDirectorySnapshot

本次执行的内存目录配置，不持久化或作为 Run 字段返回；恢复重新解析，当前执行不受 UI 选择变化影响。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string \| null` | 是 | 本次接管解析的真实绝对目录；无默认目录时为 null |
| `workDirectory` | `string \| null` | 是 | 准备时的会话路径偏好；用于最终准入复核，渠道固定 null |

源码：[WorkingDirectorySnapshot](../../../packages/protocol/src/domain/workspace.ts)。

## ResourceAccessSnapshot

Gateway 为本次执行在内存中装配的资源访问策略，不持久化为 Run 配置；恢复重新解析当前目录和权限。所选工作目录及项目附加文件夹提供自动访问范围，目录外访问沿用工具审批；不设置宿主目录白名单。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `version` | `2` | 是 | 当前资源策略结构版本。 |
| `allowedRoots` | `readonly string[]` | 是 | 本次装配的资源目录，用于目录引用和生命周期检查。 |
| `autoAllowedRoots` | `readonly string[]` | 是 | Auto access 下的自动授权根；空列表表示没有自动文件根。 |
| `excludedRootExceptions` | `readonly string[]` | 否 | 仅由宿主生成的内置工作区排除例外。 |
| `excludedRoots` | `readonly string[]` | 否 | 即使位于 allowedRoots 内也必须拒绝的宿主敏感目录。 |
| `enabledTools` | `readonly string[]` | 是 | 本资源允许使用的工具名称 |
| `toolPolicy` | `Readonly<Record<string, ToolPolicyAction>>` | 是 | 工具名到 allow/ask/deny 的映射 |
| `environmentRef` | `string` | 否 | 环境配置引用，不包含凭据正文 |

关联类型：[ToolPolicyAction](#toolpolicyaction)。

源码：[ResourceAccessSnapshot](../../../packages/protocol/src/domain/workspace.ts)。

## McpRunSnapshot

本次执行的内存 MCP 依赖，不含凭据值；恢复重新装配。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `version` | `1` | 是 | 资源或协议版本 |
| `servers` | `readonly { serverId: string; configFingerprint: string; tools: readonly { name: string; canonicalName: string; schemaHash: string; }[]; }[]` | 是 | 本次执行固定的 MCP Server 和工具身份列表 |

源码：[McpRunSnapshot](../../../packages/protocol/src/domain/mcp.ts)。

## SkillCatalogSnapshot

本次执行装配的 Skill 目录及规则版本；恢复重新发现。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `version` | `1` | 是 | 资源或协议版本 |
| `rulesVersion` | `string` | 是 | 权限或发现规则版本 |
| `catalogDigest` | `string` | 是 | Skill 目录摘要 |
| `entries` | `readonly SkillSnapshotEntry[]` | 是 | 已发现的目录项或 Skill 条目 |
| `diagnostics` | `readonly SkillDiagnostic[]` | 是 | 可展示的脱敏诊断列表 |
| `requestedSkills` | `readonly string[]` | 否 | 按首次出现顺序去重的显式技能名称 |

关联类型：[SkillDiagnostic](#skilldiagnostic)、[SkillSnapshotEntry](#skillsnapshotentry)。

源码：[SkillCatalogSnapshot](../../../packages/protocol/src/domain/skill.ts)。

## SkillSnapshotEntry

本次执行在内存中固定的单个 Skill 依赖；恢复重新发现并装配当前目录。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `description` | `string` | 是 | 说明文字 |
| `source` | `SkillSource` | 是 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `bundleId` | `string` | 是 | 内容固定的 Skill Bundle ID |
| `entry` | `"SKILL.md"` | 是 | Skill 入口，固定 SKILL.md |
| `explicitOnly` | `boolean` | 是 | 是否仅允许显式指定该 Skill |

关联类型：[SkillSource](#skillsource)。

源码：[SkillSnapshotEntry](../../../packages/protocol/src/domain/skill.ts)。

## AgentLimits

Agent 运行时与限制配置契约

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `maxModelTurns` | `number` | 是 | 单次 Run 的模型轮次上限，须为非负安全整数；0 表示不限轮数（默认 0）。 |
| `modelTimeoutMs` | `number` | 是 | 单次模型请求整轮上限（毫秒，默认 900,000）；流式输出不会延长此上限。 |
| `modelIdleTimeoutMs` | `number` | 否 | 模型连续无正文、推理或工具参数增量的时限（毫秒，默认 300,000）；每次接管读取当前值。 |
| `toolTimeoutMs` | `number` | 是 | 单次工具执行时限（毫秒，默认及硬上限 1,800,000）；显式配置和 Shell 秒级 timeout 参数可进一步缩短，不含审批及 question 人工答复等待。 |
| `approvalTimeoutMs` | `number` | 是 | 单次工具审批的独立等待上限（毫秒，默认 600,000） |
| `maxToolOutputBytes` | `number` | 是 | 单次工具输出截断阈值（字节，默认 65,536） |

关联类型：[Run](#run)。

源码：[AgentLimits](../../../packages/protocol/src/domain/agent.ts)。

## ModelRetryEventData

Pi 重试过程的白名单观察，不携带供应商错误原文。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `phase` | `"auto_retry_start" \| "auto_retry_end" \| "summarization_retry_scheduled" \| "summarization_retry_attempt_start" \| "summarization_retry_finished"` | 是 | 热重载或重试当前阶段 |
| `attempt` | `number` | 否 | 当前重试序号 |
| `maxAttempts` | `number` | 否 | 可获得的最大重试次数 |
| `delayMs` | `number` | 否 | 本次重试等待毫秒数 |
| `success` | `boolean` | 否 | 重试或调用观察是否成功 |

源码：[ModelRetryEventData](../../../packages/protocol/src/domain/event.ts)。

## ToolInvocationStatus

工具持久化调用记录状态。

```ts
| 'pending' | 'waiting_approval' | 'waiting_input' | 'running' | 'succeeded' | 'failed' | 'unknown'
```

源码：[ToolInvocationStatus](../../../packages/protocol/src/domain/tool.ts)。

## ApprovalStatus

审批记录状态；superseded 表示 Full 取代未决 Auto 审批，不代表人工批准。

```ts
'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled' | 'superseded'
```

源码：[ApprovalStatus](../../../packages/protocol/src/domain/approval.ts)。

## ApprovalDecision

审批决定动作

```ts
'approve' | 'reject'
```

源码：[ApprovalDecision](../../../packages/protocol/src/domain/approval.ts)。

## ModelProviderApi

Gateway 支持的模型调用协议；Claude 和 Gemini 使用各自原生 API。

```ts
'openai-responses' | 'openai-chat-completions' | 'anthropic-messages' | 'google-generative-ai'
```

源码：[ModelProviderApi](../../../packages/protocol/src/gateway/index.ts)。

## ModelCapability

模型能力标签不替代工具权限校验；reasoning 为从思考等级派生的展示标签。

```ts
'vision' | 'reasoning' | 'tools'
```

源码：[ModelCapability](../../../packages/protocol/src/gateway/index.ts)。

## ThinkingMode

Claude 思考请求的原生协议模式。

```ts
'adaptive' | 'budget'
```

源码：[ThinkingMode](../../../packages/protocol/src/domain/model.ts)。

## McpServer

MCP Server 的非敏感管理状态。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `name` | `string` | 是 | 显示名称或资源名称 |
| `enabled` | `boolean` | 是 | 是否启用 |
| `transport` | `McpTransportConfig` | 是 | MCP 传输配置；凭据仅通过 credentials 单独更新 |
| `configFingerprint` | `string` | 是 | 实际连接配置与凭据的稳定摘要，不含明文 |
| `credentialVersion` | `number` | 是 | 凭据内容摘要的数值编码；仅比较相等性，不保证递增 |
| `catalogStatus` | `"missing" \| "fresh" \| "stale"` | 是 | missing 无目录，fresh 有效，stale 已过期 |
| `catalogConfigFingerprint` | `string` | 否 | Catalog 对应连接配置指纹 |
| `catalogHash` | `string` | 否 | 完整 Catalog 摘要 |
| `version` | `number` | 是 | 配置内容摘要的数值编码；用于 expectedVersion，不保证递增 |
| `createdAt` | `string` | 是 | 本次进程装配或登记时间，ISO 8601 UTC |
| `updatedAt` | `string` | 是 | 本次进程内最近状态变化时间，ISO 8601 UTC |

关联类型：[McpTransportConfig](#mcptransportconfig)。

源码：[McpServer](../../../packages/protocol/src/domain/mcp.ts)。

## ChannelAccountStatus

```ts
| 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'degraded' | 'misconfigured' | 'stopped'
```

源码：[ChannelAccountStatus](../../../packages/protocol/src/domain/channel.ts)。

## ChannelIdentityStatus

```ts
'unbound' | 'verified'
```

源码：[ChannelIdentityStatus](../../../packages/protocol/src/gateway/index.ts)。

## SearchMemoryInput

可选范围是记忆目录中的文件或固定子目录，不接受绝对路径。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `query` | `string` | 是 | 字面搜索词，1～512 字符；整理 forget 必须提供明确关键词 |
| `scope` | `"daily" \| "people" \| "groups" \| "archive"` | 否 | 文件类别过滤，只用于文件来源 |
| `type` | `"fact" \| "preference" \| "decision" \| "commitment"` | 否 | 类型枚举 |
| `entity` | `string` | 否 | 按字面匹配的实体词，不推断身份或同义关系 |
| `from` | `string` | 否 | 包含的时间下界，ISO 时间或日期 |
| `to` | `string` | 否 | 不包含的时间上界，ISO 时间或日期 |

源码：[SearchMemoryInput](../../../packages/protocol/src/domain/memory.ts)。

## MemorySearchResult

检索只返回定位片段；命中不等于模型已读完整文件。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `matches` | `{ path: string; line: number; excerpt: string; revision: string; evidence?: "current" \| "historical" \| "expired" \| "uncertain"; type?: string \| null; eventTime?: string \| null; confirmedAt?: string \| null; }[]` | 是 | 有界命中片段；命中后仍须读取原文核对 |
| `scanned` | `{ files: number; bytes: number; scope: string; lastPath: string \| null; }` | 是 | 本次实际扫描覆盖统计 |
| `incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围 |
| `truncated` | `boolean` | 是 | 是否达到返回预算而截断 |

源码：[MemorySearchResult](../../../packages/protocol/src/domain/memory.ts)。

## HistoryMatch

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `source` | `"history"` | 是 | 来源类别或扩展安装来源，取值与结构见类型列 |
| `sourceRef` | `string` | 是 | 服务端返回的有权来源引用，不能作为授权凭据 |
| `sessionId` | `string` | 是 | 所属会话 ID |
| `runId` | `string` | 是 | 关联 Run ID |
| `messageId` | `string` | 是 | 正式消息 ID |
| `recordId` | `string` | 是 | 正式消息提交记录的精确十进制 ID |
| `role` | `"user" \| "assistant"` | 是 | 正式消息角色 user/assistant/tool，按接口限制返回 |
| `createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC |
| `runStatus` | `RunStatus` | 是 | 来源 Run 的实际状态 |
| `revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得 |
| `excerpt` | `string` | 是 | 有界匹配摘录，不是完整原文 |
| `evidence` | `"historical"` | 是 | 段落证据解释列表或来源当前性标记 |

关联类型：[RunStatus](#runstatus)。

源码：[HistoryMatch](../../../packages/protocol/src/domain/history.ts)。

## GetMemoryInput

按行定位或通过绑定 revision 的游标续读，支持单行超过响应预算的文件。

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| `startLine` | `number` | 否 | 起始行，从 1 开始 |
| `lines` | `number` | 否 | 读取行数，1～200 |
| `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |
| `expectedRevision` | `string` | 否 | 期望修订；与服务端当前版本不符时拒绝更新 |

源码：[GetMemoryInput](../../../packages/protocol/src/domain/memory.ts)。

## CurationStatus

```ts
'queued' | 'generating' | 'ready' | 'no_changes' | 'failed' | 'cancelled' | 'interrupted' | 'stale'
```

源码：[CurationStatus](../../../packages/protocol/src/domain/memory-curation.ts)。

## CurationSource

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `sourceRef` | `string` | 是 | 服务端返回的有权来源引用，不能作为授权凭据 |
| `createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC |
| `role` | `"user" \| "assistant"` | 是 | 正式消息角色 user/assistant/tool，按接口限制返回 |

源码：[CurationSource](../../../packages/protocol/src/domain/memory-curation.ts)。

## CandidateStatus

```ts
'pending' | 'applying' | 'applied' | 'satisfied' | 'discarded' | 'conflict' | 'unknown'
```

源码：[CandidateStatus](../../../packages/protocol/src/domain/memory-curation.ts)。

## ExtensionStatus

```ts
'disabled' | 'registered' | 'activating' | 'active' | 'failed' | 'blocked' | 'draining'
```

源码：[ExtensionStatus](../../../packages/protocol/src/extension/runtime.ts)。

## JsonSchema

```ts
Record<string, JsonValue>
```

关联类型：[JsonValue](#jsonvalue)。

源码：[JsonSchema](../../../packages/protocol/src/extension/common.ts)。

## ExtensionCommandDeclaration

| 字段 | 类型 | 必有 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 稳定唯一标识 |
| `title` | `string` | 否 | 可选展示标题 |

源码：[ExtensionCommandDeclaration](../../../packages/protocol/src/extension/manifest.ts)。

## ExtensionToolDeclaration

`keiko.contributes.tools[]` 每项必须包含包内唯一的 `id`、非空 `description`、副作用 `effect` 和对象根 JSON Schema `parameters`。仅限 Host，详见[工具声明与注册](../../extensions/api/contributions.md#host-模型工具)。

## HostToolDescriptor

`ExtensionView.hostTools[]` 返回已应用工具的描述：`{ extensionId, toolId, name, version, description, effect, parameters }`。`name` 使用规范的 `ext/<编码包名>/<工具 ID>`。`effect` 为 `read`、`write` 或 `execute`，`parameters` 为 JSON Schema。

## ExtensionHostPhase

```ts
'preflight' | 'draining' | 'stopping' | 'starting' | 'activating' | 'committed' | 'blocked' | 'failed'
```

源码：[ExtensionHostPhase](../../../packages/protocol/src/extension/runtime.ts)。

渠道内部事实分为 `ChannelInboxMessage` 与 `ChannelOutboxMessage`，见[数据库模式](../../database-schema.md#渠道收件发件与序号)。收件 `eventId` 关联统一输入或取消事件；发件 `contentRef` 关联终态、审批或中断事实，`inboxId` 提供原渠道来源。`id` 是主键，`seq` 是每表的持久排序号，`deliveryKey` 负责业务幂等。预览正文不写发件表，没有新增渠道消息列表 API。
