# 扩展管理与客户端桥

普通 JSON 响应使用 `{ code, data, msg }`，成功 code 为 0。下文对象指响应的 `data`。包名作为 `extensionId`，HTTP 路径段使用 `encodeURIComponent`。管理与调用接口要求有效的 Gateway Bearer 凭据，公开资源使用单独的静态路由。[插件开发指南](../../extension-development.md)

## HTTP 接口

| 方法与路径 | 请求与响应 |
| --- | --- |
| GET /v1/extensions | `{ settingsRevision, extensions, trustNotice }` |
| GET /v1/extensions/:id | `{ extension, settingsRevision }` |
| POST /v1/extensions/install | 需携带 `If-Match: "<settingsRevision>"`，预检或提交标准包安装，返回 ExtensionInstallPreview |
| POST /v1/extensions/:id/settings | 需携带 `If-Match: "<settingsRevision>"`，请求体 `{ settings, inputs? }`，返回 `{ settingsRevision, pendingChanges }` |
| DELETE /v1/extensions/:id | 需携带 `If-Match: "<settingsRevision>"`（无请求体），成功 data 为 null |
| GET /v1/extension-host | 共享 Host 状态及当前目标指纹 |
| POST /v1/extension-host/restart | 需携带 `If-Match: "<settingsRevision>"`，请求体 `{ expectedTargetFingerprint }`，HTTP 202，返回 `{ operation }`。按最新已保存配置重建共享宿主 |
| GET /v1/extension-host/operations/:operationId | 本次 Gateway 当前记录的宿主操作，过期 ID 返回 404 |
| GET /v1/extensions/client-catalog | `{ keikoVersion, viewProtocolVersion, settingsRevision, extensions }` |
| POST /v1/extensions/:id/commands/:local | 调用 Host 命令（`authenticatedOnly`，按实际执行的 `ctx.api` 动态核验调用者 RBAC 权限）；静态声明可按需激活 |
| GET/HEAD /v1/extension-assets/:id/:digest/:activationId/* | 静态资源白名单，允许公开读取 |

### 安装与分域设置

安装请求需携带 `If-Match: "<settingsRevision>"` 请求头，请求体为 `{ extensionId?, source, dryRun?, expectedDigest? }`。`source` 是 registry 的 `{ kind: 'registry', spec }`、本地 `{ kind: 'local', path }` 或直链 `{ kind: 'url', url }`。本地来源为 Gateway 主机上的已构建目录或标准 `.tgz`。目录按 npm 规则归档并跳过作者脚本。远端为无内嵌凭据的 HTTP(S) npm tarball，允许查询参数和重定向。Gateway 下载归档，根包上限 64 MiB，直链超时 120 秒。

预检返回真实包名、标准包字段、内容摘要、兼容性、权限、依赖版本及完整性。安装提交须匹配 `expectedDigest`，并须通过 `If-Match` 匹配当前配置修订（缺失返回 `428 PRECONDITION_REQUIRED`）。关闭安装脚本和 bin links。安装仅登记不可变产物。同版本本地或 URL 新摘要也须重新审阅。

`ExtensionView` 分别返回 `hostStatus`、`clientStatus`、诊断和已应用的 `hostTools`（待触发和激活中按已核验的静态声明展示，激活后与实际注册核对）。Host 处于 `registered` 时，候选已应用并等待触发。Client 状态表示 Gateway 目录资格，实际激活诊断由当前文档提供。`version` 是最近一次成功安装的版本，`settings.version` 是期望版本，`activeSettings` 是 Host 已应用配置。每个安装版本只返回最新摘要，活动实例持有原摘要。

`ExtensionSetting` 接受 `version`、`enabled`、`host.enabled`、`client.enabled`、`configVersion`、`config` 与宿主生成的 `configurationRevision`。整包 `enabled: false` 关闭两个域。保存启用设置时固定 `client.artifactDigest`。`inputs` 单独交付 Host 的 `configure`，宿主先保存普通配置和非敏感修订，再等待实际调用退出。保存失败后应核对设置及外部结果。

已应用的 Host 候选卸载前先执行受管停用和排空。排空工具引用与命令调用后，卸载移除启用配置和安装产物。`data/`、密钥及历史工具事实保留。

### Client 目录与资源

`sidebar.left.project` 单值插槽按 Client 依赖规划加载顺序自动覆盖（后者覆盖前者），无扩展贡献、插件停用或视图渲染失败时自动回退到内置项目树。

目录协议为 `extension-client/3`。目录按 Client 设置独立发布，包含已核验的包信息、普通配置和公开资源。`hostActive` 表示同摘要 Host 已激活。`hostActivationId` 也可指向已应用的同摘要待触发候选，供静态命令发起首次调用。`resource.activationId` 是内容摘要与普通配置生成的 Client 激活键。

浏览器在每次加载的 URL 上添加文档内激活后缀，并以对应路径的 import map 共享 React。资源通过完整包名、不可变摘要和逐文件清单寻址，使用公共 CORS、不可变缓存和 `nosniff`。Host 入口、私有数据和密钥只留在宿主对应的存储位置。

认证固定文档的 Gateway 实例。首次加载、管理操作、文档可见、焦点恢复和调用身份失效触发有界同步。Client 失效后取消工作、撤回贡献并清理作用域。每个文档最多加载 64 个入口，模块预算或清理失败通过刷新文档恢复。现有 Run SSE 续读沿用持久序号。[Run 事件](./runs.md#订阅-run-事件)

### 宿主状态和统一重启

`ExtensionHostStatus` 返回状态、设置修订、当前目标指纹 `targetFingerprint`、待生效标记 `pendingChanges`、恢复次数、最近一次阻塞检查及操作状态。`restart` 使用 `targetFingerprint`，指纹绑定当前最新已保存配置与候选摘要，以处理同版本内容变化。

`operation` 返回操作 ID、来源、时间、阶段、扩展及结果。阶段为 preflight、draining、stopping、starting、activating、committed、blocked 或 failed。202 表示已受理，按操作 ID 查询终态。错误响应包含请求 ID，已受理操作可用操作 ID 对照宿主日志。阻塞记录包含可取得的扩展 ID、Run、Agent、调用 ID 和引用数。

手动重启（`POST /v1/extension-host/restart`）排空旧宿主，应用最新已保存配置，并等待启动项激活。按需候选可以在操作提交后保持 `registered`。后台崩溃后的恢复使用最后接受的配置快照。重启和卸载检查在途调用、运行中的工具引用和进程所有权。已记录的未知结果供核对原调用。

### 命令调用

命令请求为 `{ expectedActivationId, callId, input }`，两个 ID 使用 UUID。成功返回 `{ callId, output }`。宿主先核对候选身份，并校验触发激活请求的纯 JSON 边界。激活成功后再次核对原代际和活动注册。重复的在途 `callId` 会被拒绝。调用预算从 HTTP 收到请求起计 30 秒，包含激活等待。在途引用持续到物理工作和响应交付退出。

结构化错误通过 `data.extensionError` 返回 `code`、`message`、`outcome`、`operationId` 和可选的 `details`。命令处理器返回的失败会交付错误消息。已分发但无法取得结果的调用以 `outcome: 'unknown'` 提示客户端核对业务状态。

### 模型工具

安装预检的 `candidate.package.keiko.contributes.tools` 是候选声明，`hostTools` 是当前已应用的目录，两者可能不同。仅启用 Client 不提供工具。启用 Host 并重启扩展后，所有 Agent 的后续普通 Run 自动发现。Auto 逐次审批（含读取），Full 免工具审批。目录查询不占用实例，合法调用在审批前取得引用。命令接口不能分发模型工具，也没有独立的工具执行 HTTP 接口。[工具与 SSE](./runs.md#订阅-run-事件)
