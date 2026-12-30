# MCP 管理接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

MCP Server 静态配置和静态凭据统一保存在 `<dataRoot>/mcp.json`，Streamable HTTP Server 的 OAuth 2.1 运行态（`access_token`、`refresh_token`、DCR 客户端信息与元数据发现缓存）独立保存在 `<dataRoot>/config/mcp-oauth.json`。Gateway 启动时加载文件到内存，并为已启用 Server 重新发现 Tool Catalog，不再维护 SQLite 配置镜像或工具目录表；手工编辑文件后可通过 `POST /v1/mcp/reload` 显式重载（运行中不监视文件）。MCP 依赖在每次新建或恢复执行时装配到内存，不持久化为 Run 配置快照。调用状态、审批、工具参数、完整结果及 Pi 执行上下文均保存在所属 Agent SQLite（`run_events` 与 `tool_invocations`）。API 永不返回凭据、Client Secret 或 OAuth Token 明文。文件和父目录在 POSIX 平台分别保持 `0600` 和 `0700`。

底层统一使用 Pi MCP Client 与 stdio / Streamable HTTP Transport，并基于 `@earendil-works/pi-mcp/oauth` 支持 **OAuth 2.1 授权与后台自动续期**（RFC 9728 受保护资源元数据、RFC 8414 / OIDC 发现、PKCE S256、RFC 8707 `resource`、RFC 9207 `iss` 校验、DCR 动态客户端注册、预注册客户端与手动自定义端点）。Keiko 负责配置、目录快照、审批、调用落库和恢复约束；不读取 Pi 用户或项目 MCP 配置，也不自动加载 Pi MCP Extension。MCP 可通过 Gateway 的 HTTPS 对外地址或本机临时回环接收 OAuth 回调，无法自动回跳时仍可手动粘贴回调 URL。

Gateway 对 OAuth 元数据发现、动态客户端注册、换码和令牌刷新统一使用受控 HTTP 请求。端点须为 HTTPS 或本机回环 HTTP，响应头与响应体各自受 `min(maxMessageBytes, 1 MiB)` 限制，同一请求最多跟随五次重定向。授权服务器可与 MCP Server 属于不同源。跨源重定向只接受无请求体的 GET 或 HEAD，并只转发发现所需的请求头。注册、换码和刷新请求若遇到跨源重定向会失败，配置或元数据需提供最终端点。普通 MCP RPC 按配置的 Server URL 限制在同源。

## 配置格式

`mcp.json` 首版格式号为 `version: 1`，只接受当前扁平结构；其他版本及 `transport`、`credentials`、`agentBindings`、Server `version` 等字段均拒绝加载，不自动转换旧文件。`enabled` 缺省为 `true`，`name` 缺省为 Server ID。

```json
{
  "version": 1,
  "mcpServers": {
    "context7": {
      "url": "https://mcp.context7.com/mcp",
      "headers": {
        "CONTEXT7_API_KEY": "your key"
      }
    },
    "example-data-fetch": {
      "url": "https://mcp.example.com/api/mcp/data-fetch",
      "headers": {
        "Authorization": "Bearer your-token",
        "X-App-Key": "your-app-key"
      }
    },
    "example-streamable-http": {
      "url": "https://mcp.example.com/api/mcp/streamable",
      "type": "streamable_http",
      "headers": {
        "Authorization": "Bearer your-token",
        "X-App-Key": "your-app-key"
      }
    },
    "example-oauth-dcr": {
      "url": "https://mcp.linear.app/mcp",
      "type": "streamable_http",
      "oauth": {}
    },
    "example-oauth-manual": {
      "url": "https://mcp.example.com/mcp",
      "type": "streamable_http",
      "oauth": {
        "clientId": "your-client-id",
        "clientSecret": "your-client-secret",
        "scope": "read write",
        "authorizationEndpoint": "https://auth.example.com/oauth/authorize",
        "tokenEndpoint": "https://auth.example.com/oauth/token",
        "issuer": "https://auth.example.com"
      }
    },
    "example-stdio-server": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/workspace"],
      "env": {
        "EXAMPLE_ACCESS_TOKEN": "your-token"
      }
    }
  }
}
```

HTTP Server 使用 `url`、可选的 `type: "streamable_http"`、`protocol`、`headers` 和可选的 `oauth`。`oauth` 为对象（可为 `{}` 表示零配置自动发现 + DCR 动态注册），支持字段：`clientId`、`clientSecret`（需配 `clientId`，API 永不回传明文，scoped 备份自动剥离）、`callbackPort`（1–65535）、`callbackUrl`（仅限 `http://localhost` / `127.0.0.1` / `[::1]`，不含凭据/查询/fragment，与 `callbackPort` 同时指定时端口须一致）、`scope`、`clientName`、`authServerMetadataUrl`（HTTPS 或回环 HTTP，与手动端点互斥）、以及成对出现的手动端点 `authorizationEndpoint`、`tokenEndpoint`（HTTPS 或回环 HTTP，须配 `clientId`）和可选 `issuer`（仅限手动端点模式，省略时默认取 `authorizationEndpoint` 的 `origin`）。配置 `oauth` 时禁止在 `headers` 中配置 `Authorization`（大小写不敏感）；未配置 `oauth` 且未配置静态 `Authorization` Header 的 HTTP Server 遇到 401/403 `insufficient_scope` 质询时同样允许发起 OAuth 授权。stdio Server 使用 `command`、可选的 `args`、`protocol` 和 `env`，不支持 `oauth`。`protocol` 仅接受 `"auto"`（默认，先发 `initialize`，被拒时自动回退无状态 MCP `2026-07-28`；stdio Server 拒绝 `initialize` 后退出时自动以 `2026-07-28` 重启重连一次）或 `"2026-07-28"`（直接使用无状态协议，序列化时仅写入非默认 `"2026-07-28"`）。Windows 下 stdio `command` 必须与参数拆分，不要将参数拼在 `command` 中。`url` 与 `command` 必须且只能出现一个，未知字段直接拒绝。

## 访问与加载

已开启 MCP 工具组的 Agent 可用 `enabled: true` 的 Server 完整 Catalog；停用 Server 阻止新远端调用，不撤回本地会话已授权的快照。MCP 不配置 Server–Agent 绑定、Tool 白名单或逐 Tool 策略。

每次 Gateway 启动时，全部 Server 的内存 Catalog 从 missing 开始；已启用 Server 会尽力重新发现，单个连接失败只记录告警，不阻塞 Gateway，失败的 Server 工具暂不可用。Run 恢复时从当前配置与目录重新装配 MCP 依赖，不比较旧 Run 的配置或 Schema 指纹；已分发但结果未知的远端调用仍禁止重放。通过管理 API 启用或修改已启用 Server 的连接配置时，也会自动刷新 Catalog。禁用 Server 不会自动连接。

每次新建或恢复执行时，在内存中固定所有已启用、Catalog 为 `fresh` 的 Server 及其完整 Tool 身份，但初始模型上下文只暴露本地只读工具 `mcp_search`。Agent 搜索后最多激活 8 个匹配 Tool；只有被激活 Tool 的完整 Schema 会进入后续模型上下文。搜索不连接远端，真实调用仍校验本次执行固定的 Server、Catalog、配置指纹和 Schema，并经过现有审批、调用落库与恢复边界。

模型侧 `mcp_search` 结果包含 `modelToolName`，例如 `mcp__context7__resolve_library_id`，后续直接调用及 Code Mode 使用该名称。若工具输入 Schema 包含不被直调模型 API 接受的参数属性名（如 `$vectorSearch`、`StartTime<`），发现接口会返回对应告警，该工具在 `mcp_search` 结果中标注 `codemodeOnly: true`，不会被激活到直调工具声明（包括恢复路径），但可在 Code Mode 中通过 `api()` 查询签名并调用 `tools.<modelToolName>(args)`，仍经过完整审批、秘密绑定与落库边界。`canonicalName` 仍为 `mcp/<serverId>/<原始工具名>`，用于内部激活和审计；上游 MCP 请求使用原始工具名。所有模型入口采用相同[命名规则](../../configuration.md#agent-工具与启动)。

沙盒沿用 MCP 目录和两阶段执行，但不装配 Code Mode，过滤 `codemodeOnly` 工具，也不允许 `secretBindings`。

### 大结构化结果与 `read`

普通本地、项目和沙盒会话使用相同规则：仅当成功结果的最终脱敏紧凑 JSON **严格超过**本次 `limits.maxToolOutputBytes`（默认 64 KiB），且当前 Run 可调用受管 `read`，才保存本次已收到的 `structuredContent`。刚好等于预算仍直返；只有伴随文字或图片超出总预算时仍按原规则截断。纯文本、错误、渠道及自动化不转存。接收默认 4 MiB，单文件最多 50 MiB；不会自动请求上游其他页面。

文件、来源工具结果和完成事件须同事务提交，才返回以下形态。转存后不再返回与结构化数据等值的独立 JSON 文本副本；其他说明和允许的图片受剩余预算约束。已选择交付却无法安全保存时返回 `MCP_RESULT_DELIVERY_FAILED`，磁盘容量耗尽仍为 `ATTACHMENT_STORAGE_FULL`；不自动重放调用。

```json
{
  "fileRef": {
    "kind": "file",
    "version": 1,
    "path": "session-file:/fil_01234567-89ab-4cde-8f01-23456789abcd",
    "byteSize": 204800
  }
}
```

- `read({ path: fileRef.path })` 只接受原样的 `session-file:/<fil_UUID>`（小写，UUID 为 `8-4-4-4-12` 分组）。不解析为系统路径或下载地址；畸形、跨会话、缺少已提交来源、撤销或篡改时拒绝，任何权限模式都不会使受管路径回退到宿主文件系统。普通文件 `read` 仍走原有权限；沙盒不开放宿主文件读取。
- 受管 `read` 返回 JSON 文本 `{ "text": "…", "next": { "offset": 8, "column": 1326 } }`。`offset` 从 1 起，`column` 是行内 0 基 UTF-16 偏移；续读原样使用返回位置，`next: null` 表示结束。`limit` 默认 100 行，最多 2,000 行；整页最多为本次工具预算与 32 KiB 中较小者。依次拼接各页的 `text` 可还原原件。
- 普通本地 Code Mode 的 MCP 子调用只对已提交引用返回含 `fileRef` 的对象，小结果仍是文本，失败仍抛错；`tools.read` 的受管分页返回 JSON 文本。沙盒另提供 `virtualPath: "/inputs/<id>.json"` 供 Python 使用，它不是 `read` 的输入。
- 后续本地或重新装配的 Run 关闭 MCP 工具组时，新版结果不会通过 `read`、`sandbox_files` 或 Python 挂载再次暴露；停用单个原 Server 不影响现有快照。整轮编辑撤销被删除调用的文件；旧沙盒文件 ID、历史与 `/inputs` 路径保持原样。普通会话不新增下载或文件列表入口。

MCP 工具支持逐次审批的保险库 `secretBindings`，渠道来源调用须在 Keiko Web 控制台查看完整参数后批准。运行时对文本、结构化结果和异常在首次截断前按完整秘密、各个非空行及其 JSON 转义形式脱敏。检测与替换共用原文和单层 JSON 字符转义解码规则，覆盖 `\/`、`\uXXXX`（含十六进制大小写、代理对）及混合转义；文本整体无需是合法 JSON，无效转义保留原文。解码命中映射回原始文本的完整区间，与原文命中合并交叉重叠、自重叠和相邻区间后一次替换，未命中的内容保持原样。当前 stdio 依赖逐块解码 stderr，宿主不对这些已解码文本尝试跨块秘密匹配：有连接凭据的连接从建立时屏蔽诊断，携带秘密绑定的调用在分发前永久屏蔽该连接诊断，迟到输出或关闭失败也不会恢复诊断；无凭据且从未注入秘密的连接仍保留单连接最多 8 KiB 的诊断。

所有结果文本块（包括 `structuredContent` 的文本投影）在首次截断前检查三种视图：按原始顺序拼接的原文、拼接后整体单层 JSON 解码的文本，以及各块独立单层 JSON 解码后再拼接的文本。最后一种视图保留各块独立的转义语义，同时识别分散在多块中的秘密，拼接后不再二次解码；整体解码视图继续覆盖转义序列本身跨块的情况。图片及其占位符不构成联合匹配的边界。各视图命中换算为联合原文的偏移，统一合并后再映射回各文本块，每个被覆盖的非空片段分别替换为脱敏标记，避免先替换破坏交叉命中；保留未命中文本和内容顺序，结果正文和模型内容使用同一份脱敏片段。

携带秘密绑定的调用在分发前将当前连接标记为退役，stdio 和 Streamable HTTP 均在调用结束时关闭，成功、工具报错和取消均执行清理。HTTP 关闭后不再复用本地的远端会话身份，并由 Transport 尽力发送 DELETE 终止远端会话；后续调用建立新连接和新 MCP 会话，避免跨调用或跨 Keiko 会话继承已注入秘密的远端状态。本地关闭失败时，旧连接继续保持退役且不可复用，后续调用先重试关闭，关闭成功前不放行。无秘密绑定的普通调用继续沿用既有连接缓存。

## 管理 API

Extension 通过 [类型化 API](../../extensions/api/resources.md) 访问相应业务；权限由 package.json.keiko.permissions 声明并逐次核验，沿用本页的业务修订、生命周期及脱敏规则。

所有接口需要 Bearer Token；JSON 请求使用 `Content-Type: application/json`。下列 `McpServerView` 包含 Server 配置、`version`、凭据/Catalog/生命周期状态、`hasCredentials` 和 `connectionStatus`，不返回凭据值；完整字段见 [MCP 协议](../../../packages/protocol/src/domain/mcp.ts) 和 [Gateway DTO](../../../packages/protocol/src/gateway/index.ts)。`McpToolDescriptor` 包含 `serverId`、`name`、`canonicalName`、可选 `title`、`description`、`inputSchema`、`schemaHash`、可选 `annotations`、`discoveredAt`。

### 查询 Server 列表

Gateway 声明 `mcp-direct-catalog` 时，沙盒候选可使用 `?directOnly=true`。它仅按现有目录筛选已启用且工具可原生直调的服务，不连接服务、不执行工具，也不改变 Agent 能力和审批。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `directOnly` | `true` / `false` | 否 | 默认 `false`；为 `true` 时仅返回启用、目录就绪且至少有一个原生直调工具的服务 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.servers` | `McpServerView[]` | 是 | 脱敏Server摘要 [McpServerView](./schemas.md#mcpserverview) |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "servers": []
  },
  "msg": "success"
}
```

data / 行为说明：`200 OK`，返回 `{ servers: McpServerView[] }`。

### 创建 Server

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 201 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| body | `id` | `string` | 是 | 稳定唯一标识 |
| body | `name` | `string` | 是 | 显示名称或资源名称 |
| body | `transport` | `McpTransportConfig` | 是 | MCP 传输配置；凭据仅通过 credentials 单独更新 |

完整请求结构：[CreateMcpServerInput](./schemas.md#createmcpserverinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.server` | `McpServerView` | 是 | 默认禁用的新Server [McpServerView](./schemas.md#mcpserverview) |

data / 行为说明：`201 Created`，返回 `{ server: McpServerView }`，默认禁用，创建不建立外部连接。

```json
{
  "id": "context7",
  "name": "Context7",
  "transport": {
    "type": "streamable-http",
    "url": "https://mcp.context7.com/mcp",
    "headerKeys": ["CONTEXT7_API_KEY"]
  }
}
```

### 查询 Server 详情

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `serverId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.server` | `McpServerView` | 是 | Server摘要 [McpServerView](./schemas.md#mcpserverview) |
| `data.tools` | `McpToolDescriptor[]` | 是 | 缓存工具 [McpToolDescriptor](./schemas.md#mcptooldescriptor) |

data / 行为说明：`200 OK`，返回 `{ server: McpServerView, tools: McpToolDescriptor[] }`。

### 更新 Server

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| header | `If-Match` | `string` | 是 | 强 ETag 格式的正整数版本号（例如 `"1"`），必须使用最新读取值；缺失返回 `428 PRECONDITION_REQUIRED` |
| path | `serverId` | `string` | 是 | 路由目标标识 |
| body | `name` | `string` | 否 | 显示名称或资源名称 |
| body | `enabled` | `boolean` | 否 | 是否启用 |
| body | `transport` | `McpTransportConfig` | 否 | MCP 传输配置；凭据仅通过 credentials 单独更新 |
| body | `credentials` | `Readonly<Record<string, string>> \| null` | 否 | 静态环境变量/Header 凭据映射或 `null` 清除，不得与 `name`/`enabled`/`transport` 混合提交 |
| body | `oauthClientSecret` | `string \| null` | 否 | 单独写入或清除预注册 OAuth `clientSecret`（要求 `streamable-http` 且已配 `oauth.clientId`），不得与 `name`/`enabled`/`transport` 混合提交 |

完整请求结构：[UpdateMcpServerInput](./schemas.md#updatemcpserverinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.server` | `McpServerView` | 是 | 最新Server版本 [McpServerView](./schemas.md#mcpserverview) |

data / 行为说明：`200 OK`，返回 `{ server: McpServerView }`；客户端应保存返回的最新 `version`。

### 删除 Server

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId` |
| method | `DELETE` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `If-Match` | `string` | 是 | 强 ETag 格式的正整数版本号（例如 `"1"`）；缺失返回 `428 PRECONDITION_REQUIRED` |
| path | `serverId` | `string` | 是 | 路由目标标识 |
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

data / 行为说明：`200 OK`，data 为 null；被活动 Run 引用时拒绝删除。

### 测试连接

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/test` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `serverId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.connection` | `{ protocolVersion: string; serverName?: string }` | 是 | 连接初始化结果  |

data / 行为说明：`200 OK`，返回 `{ connection }`；连接初始化结果为 `{ protocolVersion: string, serverName?: string }`。

### 刷新 Tool Catalog

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/discover` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `serverId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.tools` | `McpToolDescriptor[]` | 是 | 完整刷新后的工具目录 [McpToolDescriptor](./schemas.md#mcptooldescriptor) |
| `data.warnings` | `string[]` | 是 | 脱敏发现告警  |

data / 行为说明：`200 OK`，返回 `{ tools: McpToolDescriptor[], warnings: string[] }`，成功发现后原子替换 Catalog。

### 查询缓存 Tool

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/tools` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `serverId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.catalogStatus` | `"missing" \| "fresh" \| "stale"` | 是 | 目录有效性  |
| `data.tools` | `McpToolDescriptor[]` | 是 | 缓存工具 [McpToolDescriptor](./schemas.md#mcptooldescriptor) |

data / 行为说明：`200 OK`，返回 `{ catalogStatus: "missing" | "fresh" | "stale", tools: McpToolDescriptor[] }`，不触发远端发现。

### 发起 OAuth 登录授权

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/oauth/start` |
| method | `POST` |
| 鉴权 | Bearer Token + `mcp:manage` |
| 成功 HTTP 状态 | 200 |
| request body/params | 仅路径参数 `serverId` |
| response body | `{ code: 0, data, msg: "success" }`；`data` 为 [StartMcpOAuthResult](./schemas.md#startmcpoauthresult) |

data / 行为说明：仅适用于未配置静态 `Authorization` Header 的 `streamable-http` Server。若本地已有可用 `refresh_token` 且非 `insufficient_scope` 升权，优先静默刷新并返回 `{ kind: "authorized", server }`。否则返回 `{ kind: "redirect", server, flow }`；授权会话保存在内存，回调须在 5 分钟内到达。浏览器打开 `flow.authorizationUrl`，`flow.redirectUrl` 是本次授权实际使用的 URI。并发发起同一个 Server 或该 Server 正在换码时，返回 `MCP_OAUTH_FLOW_CONFLICT`。

回调选择顺序：显式配置的 `oauth.callbackUrl` 或 `oauth.callbackPort` → 生效的 HTTPS `gateway.publicUrl` → 临时本机回环。HTTPS 分支不打开临时监听端口。MCP 服务页会显示并可复制 HTTPS URI（API 字段 `server.publicOAuthRedirectUrl`）；预注册客户端须在提供方登记这个完整 URI。修改对外地址不主动清除旧令牌，需要再次浏览器授权且旧动态客户端的 URI 不匹配时才重新 DCR。

### Gateway HTTPS 自动回调

仅在 MCP OAuth 已装配且 [Gateway 对外地址](../../configuration.md#gateway-监听与远程访问)为 HTTPS 时注册 `GET /v1/mcp/oauth/callback/:serverId`，受实际挂载路径约束。例如 `https://tools.example.com/keiko/v1/mcp/oauth/callback/notion`，非 ASCII Server ID 按单个路径段编码。反代保留原始路径和查询参数。

此入口不要求 Bearer；它只接受与当前 HTTPS 授权会话的 Server、实际路径及一次性 `state` 匹配的回跳，换码前复核配置指纹，并沿用 PKCE 与 `iss` 验证。未就绪、排空或更新阻塞时不换码。`HEAD` 和其他方法不触发处理；过期、取消、重启后到达或已完成的重复回跳均不再换码。

回调页仅提示结果（成功 HTTP 200、未完成 HTTP 400、当前不可写 HTTP 503），不返回 OAuth 参数、令牌或 Server 数据，不跳转第三方地址；响应禁止缓存并设置 `Referrer-Policy: no-referrer`。Gateway 不记录回调查询参数，外层代理及日志采集也应屏蔽这些参数并限流。设置页通过受保护的会话状态接口取得最终结果。

### 查询 OAuth 授权会话状态

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/oauth/flows/:flowId` |
| method | `GET` |
| 鉴权 | Bearer Token + `mcp:manage` |
| 成功 HTTP 状态 | 200 |
| request body/params | 路径参数 `serverId`、`flowId` |
| response body | `{ code: 0, data: { flow, server }, msg: "success" }` |

data / 行为说明：轮询内存授权会话状态（`pending` / `completed` / `failed` / `cancelled` / `expired`）及最新脱敏 `McpServerView`；不返回 `codeVerifier`、独立 `state` 字段或 Token。`pending` 返回的授权链接含 OAuth 所需的 `state`，只用于打开授权页。

### 手动提交回调 URL 完成 OAuth 授权

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/oauth/flows/:flowId/complete` |
| method | `POST` |
| 鉴权 | Bearer Token + `mcp:manage` |
| 成功 HTTP 状态 | 200 |
| request body/params | `body.redirectUrl`（必填，浏览器跳转后的完整回调 URL） |
| response body | `{ code: 0, data: { flow, server }, msg: "success" }` |

data / 行为说明：HTTPS 或回环地址无法自动回调时，可提交浏览器地址栏中的完整 URL。必须是本次授权实际使用的回调 URI，不能在进行中改换地址；回调匹配失败返回 `MCP_OAUTH_CALLBACK_INVALID` 并保留会话以便修正。手动提交与自动回调共用一次换码门禁。

### 取消 OAuth 授权会话

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/oauth/flows/:flowId/cancel` |
| method | `POST` |
| 鉴权 | Bearer Token + `mcp:manage` |
| 成功 HTTP 状态 | 200 |
| request body/params | 路径参数 `serverId`、`flowId` |
| response body | `{ code: 0, data: { flow, server }, msg: "success" }` |

data / 行为说明：取消挂起的授权会话；如使用回环，关闭临时监听。取消后到达的回跳不换码。

### 断开 OAuth 授权

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/servers/:serverId/oauth/disconnect` |
| method | `POST` |
| 鉴权 | Bearer Token + `mcp:manage` |
| 成功 HTTP 状态 | 200 |
| request body/params | 路径参数 `serverId` |
| response body | `{ code: 0, data: { server }, msg: "success" }` |

data / 行为说明：取消进行中授权流程、退役活跃连接并等待在途 Token 刷新落盘后，在每 Server 刷新锁内清除 `<dataRoot>/config/mcp-oauth.json` 中该 Server 的 Token/DCR/发现缓存，并将已就绪 Catalog 置为 `stale`。

### 重载 mcp.json

| 项目 | 内容 |
| --- | --- |
| path | `/v1/mcp/reload` |
| method | `POST` |
| 鉴权 | Bearer Token + `mcp:manage` |
| 成功 HTTP 状态 | 200 |
| request body/params | 无 |
| response body | `{ code: 0, data: { servers, added, updated, removed, failures }, msg: "success" }` |

data / 行为说明：显式重新读取并校验磁盘 `<dataRoot>/mcp.json`（运行中不监视文件）。`servers` 为最新脱敏 `McpServerView` 列表；`added`、`updated`、`removed` 为本次重载相对内存配置的 Server ID 摘要，`updated` 包含名称、启用状态或配置指纹变化。文件格式或 POSIX `0600`/`0700` 权限校验失败返回 `MCP_CONFIG_INVALID`（400）并保留原内存配置；移除项仍被活跃执行引用时返回 `MCP_SERVER_IN_USE`（409）并整次拒绝，内存状态不变。校验与活跃引用检查通过后在共享 Run 准入内原子切换内存配置与目录：配置与元信息完全一致的 Server 原样保留原 `tools`、`catalogStatus`、`version` 与 `updatedAt`；仅名称或启用状态变化且配置指纹一致时保留已有目录；新增或配置指纹变化时 Catalog 重置为 `missing`。提交后在准入锁外对移除项及 OAuth 关键配置失效项清理 OAuth 运行态，退役被移除、配置变化或从启用变为禁用的旧连接，并对已启用且 Catalog 非 `fresh` 的 Server 自动发现 Catalog；上述清理或发现失败不回滚已提交配置，汇总于 `failures`（`{ serverId, error, code? }`）。

## Transport 与版本校验

管理 API 内部仍使用 `McpTransportConfig`：`stdio` 包含 `command`、`args`、`environmentKeys` 及可选 `protocol`（`"auto" | "2026-07-28"`）；`streamable-http` 包含 HTTPS 或回环 HTTP `url`、`headerKeys` 及可选 `protocol`。无状态协议下通过 `subscriptions/listen` 追踪目录变更（未确认或订阅断开时回退为每次调用前重验目录），跳过不支持的 `x-mcp-header` 参数绑定工具，且不隐式重放 `-32020` 调用。创建不接收凭据，凭据通过更新接口的 `credentials` 写入同一个 `mcp.json`。

管理 API 在共享 Run 准入内原子替换 mcp.json，成功后发布新的内存配置；文件提交失败时保留原配置，不存在 updating/deleting 的持久化恢复阶段。手工编辑文件需通过 `POST /v1/mcp/reload` 显式重载后生效，运行中不监视文件、不自动混用磁盘的新值；通过 API 修改配置立即生效。凭据更新仍不得与名称、Transport 或启用状态混合提交。

version 是配置内容摘要的数值编码，credentialVersion 是凭据内容摘要的数值编码，均仅用于相等性比较，不再是递增计数；本次执行使用完整 configFingerprint 摘要，包含凭据变化，依赖中不包含凭据明文。createdAt/updatedAt 为当前进程状态，不跨重启保留。删除仍在共享准入内检查活动执行的 MCP 引用，存在引用时拒绝。准备至最终准入间配置变化返回 `MCP_VERSION_CONFLICT`；后续恢复按当前配置重新装配，不因旧 Run 指纹不同而拒绝整个 Run，原审批的版本与目标约束以及未知副作用不可重放规则继续生效。

管理错误使用稳定错误码：`MCP_CONFIG_INVALID`（400）、`MCP_OAUTH_CALLBACK_INVALID`（400）、`MCP_SERVER_NOT_FOUND`/`MCP_TOOL_NOT_FOUND`/`MCP_OAUTH_FLOW_NOT_FOUND`（404）、`MCP_SERVER_CONFLICT`、`MCP_SERVER_IN_USE`、`MCP_VERSION_CONFLICT`、`MCP_OAUTH_FLOW_CONFLICT`（409）、`MCP_CREDENTIALS_UNAVAILABLE`（500）、`MCP_CONNECTION_FAILED`、`MCP_INITIALIZE_FAILED`、`MCP_DISCOVERY_FAILED`、`MCP_CATALOG_LIMIT_EXCEEDED`、`MCP_PROTOCOL_ERROR`、`MCP_SERVER_UNAVAILABLE`、`MCP_AUTH_REQUIRED`、`MCP_OAUTH_FAILED`（502）和 `MCP_TIMEOUT`（504）。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50901 | 404 | `MCP_SERVER_NOT_FOUND` | MCP Server 不存在 |
| 50902 | 409 | `MCP_SERVER_CONFLICT` | MCP Server 标识冲突 |
| 50903 | 409 | `MCP_SERVER_IN_USE` | MCP Server 被活动任务引用 |
| 50906 | 400 | `MCP_CONFIG_INVALID` | MCP 配置不合法 |
| 50907 | 409 | `MCP_VERSION_CONFLICT` | MCP 配置或目录版本冲突 |
| 50909 | 500 | `MCP_CREDENTIALS_UNAVAILABLE` | MCP 凭据不可读写 |
| 50910 | 502 | `MCP_CONNECTION_FAILED` | MCP 连接失败 |
| 50911 | 502 | `MCP_INITIALIZE_FAILED` | MCP 初始化失败 |
| 50912 | 502 | `MCP_DISCOVERY_FAILED` | MCP 工具发现失败 |
| 50913 | 502 | `MCP_CATALOG_LIMIT_EXCEEDED` | MCP Catalog 超过限制 |
| 50916 | 404 | `MCP_TOOL_NOT_FOUND` | MCP Tool 不存在 |
| 50918 | 502 | `MCP_SERVER_UNAVAILABLE` | MCP Server 不可用 |
| 50919 | 502 | `MCP_PROTOCOL_ERROR` | MCP 协议响应不合法 |
| 50920 | 504 | `MCP_TIMEOUT` | MCP 请求超时 |
| 50922 | 502 | `MCP_AUTH_REQUIRED` | MCP Server 需要认证或 OAuth 登录授权 |
| 50923 | 502 | `MCP_OAUTH_FAILED` | MCP OAuth 授权或令牌刷新失败 |
| 50924 | 404 | `MCP_OAUTH_FLOW_NOT_FOUND` | MCP OAuth 授权会话不存在或已过期 |
| 50925 | 409 | `MCP_OAUTH_FLOW_CONFLICT` | MCP OAuth 授权会话状态冲突 |
| 50926 | 400 | `MCP_OAUTH_CALLBACK_INVALID` | MCP OAuth 回调地址无效或与当前授权会话不匹配 |
| 50927 | 500 | `MCP_RESULT_DELIVERY_FAILED` | 远端已返回，本地未保存结果文件 |
