# Agent 记忆、历史召回与整理接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

文件记忆、历史召回与整理已接入源码；尚未构建或运行验证。正文以 Agent Markdown 为唯一可编辑事实源，正式历史使用 Agent SQLite 中的提交引用及工具检查点，以及同库 Pi Entry 中的用户原始输入和助手正文，无新增记忆表或检索索引。

同一 Agent 的所有会话及已授权渠道共享记忆文件；不同 Agent 隔离。原始历史另行授权：本地 Run 和已鉴权管理可查所属 Agent；渠道 Run 仅查同 Agent、相同可信 runtimeKey。sourceRef 只定位原文，不能扩大权限；不据此承诺现有会话上下文的私聊／群聊隔离。

全部入口复用 Bearer、Origin、Gateway ready 门禁，响应禁止缓存。JSON 请求使用 `Content-Type: application/json`。`agent-memory` capability 表示已装配本模块。完整字段见 [文件记忆类型](../../../packages/protocol/src/domain/memory.ts)、[召回类型](../../../packages/protocol/src/domain/history.ts) 和 [整理类型](../../../packages/protocol/src/domain/memory-curation.ts)。

## 扩展 IPC

Extension 通过 [类型化 API](../../extensions/api/management.md) 访问相应业务；权限由 package.json.keiko.permissions 声明并逐次核验，沿用本页的业务修订、生命周期及脱敏规则。

## 只读信息

记忆为内置常开能力，无需配置，不提供设置写入或关闭入口。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/info` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `MemoryInfo` | 是 | [MemoryInfo](./schemas.md#memoryinfo) |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.timeZone` | `string` | 是 | 有效日记时区，派生自应用 timeZone。  |
| `data.limits` | `{ readonly summaryBytes: number; readonly indexBytes: number; readonly residentBytes: number; readonly detailBytes: number; readonly profileFileBytes: number; readonly profileTotalBytes: number; readonly searchFiles: 1000; readonly searchBytes: number; readonly searchHits: 10; readonly searchOutputBytes: number; readonly tokenTarget: 4096; readonly getLines: 200; readonly getOutputBytes: number; }` | 是 | 宿主集中定义的容量和读取限额  |

data / 行为说明：`200 OK`，直接返回 `{ agentId, timeZone, limits }`，以下示例仅展示部分 limits：

```json
{
  "code": 0,
  "data": {
    "agentId": "main",
    "timeZone": "Asia/Shanghai",
    "limits": {
      "residentBytes": 16384,
      "tokenTarget": 4096
    }
  },
  "msg": "success"
}
```

示例省略其他 limits。timeZone 派生自应用顶层 timeZone（UTC/system），不属于记忆配置。首次访问时协调后台来源起点，不创建记忆正文；启动或首次新 Run 也会按同一流程初始化。普通新建与恢复执行均按当前宿主能力装配常驻记忆；未装配记忆宿主时不可用。

初始化／普通编辑后的起点保存失败时，维护保持暂停；正文可能已保存，应重新读取核对，不能以 HTTP 失败推断文件已回滚。文件记忆装配会记录初始化失败诊断，仍加载合法常驻正文；损坏控制状态须显式从现在继续。

## 文件管理

### 查询文件列表

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/documents` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.agentId` | `string` | 是 | 所属Agent  |
| `data.documents` | `MemoryDocumentSummary[]` | 是 | 合法记忆文件摘要 [MemoryDocumentSummary](./schemas.md#memorydocumentsummary) |

data / 行为说明：`200 OK`，返回 `{ agentId, documents: MemoryDocumentSummary[] }`；每项包含 `agentId`、`path`、`revision`、`bytes`、`resident`，不返回正文。

### 读取完整文件

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/document` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `MemoryDocument` | 是 | [MemoryDocument](./schemas.md#memorydocument) |
| `data.content` | `string` | 是 | 完整正文  |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束  |
| `data.revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.bytes` | `number` | 是 | UTF-8 字节数  |
| `data.resident` | `boolean` | 是 | 是否属于新 Run 固定加载的文件  |

data / 行为说明：`200 OK`，返回 `MemoryDocument`：`{ agentId, path, revision, bytes, resident, content }`，`content` 为完整 Markdown。

### 新建或替换文件

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/document` |
| method | `PUT` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| header | `If-Match` / `If-None-Match` | `string` | 是 | 更新传 `If-Match: "<revision>"`，独占新建传 `If-None-Match: *`；两者互斥，均缺失返回 `428 PRECONDITION_REQUIRED` |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| body | `content` | `string` | 是 | 完整正文 |

完整请求结构：[WriteMemoryDocumentInput](./schemas.md#writememorydocumentinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `MemoryMutationResult` | 是 | [MemoryMutationResult](./schemas.md#memorymutationresult) |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束  |
| `data.revision` | `string \| null` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.result` | `"created" \| "updated" \| "unchanged" \| "deleted"` | 是 | 操作结果或任务最终正文，按类型与状态判断  |

data / 行为说明：`200 OK`，返回 `{ agentId, path, revision, result }`；`result` 为 `created`、`updated` 或 `unchanged`，`revision` 为提交后正文的 SHA-256。

### 删除文件

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/document` |
| method | `DELETE` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `If-Match` | `string` | 是 | 强 ETag 格式的期望修订；缺失返回 `428 PRECONDITION_REQUIRED`，与服务端当前版本不符时拒绝删除 |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `MemoryMutationResult` | 是 | [MemoryMutationResult](./schemas.md#memorymutationresult) |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.path` | `string` | 是 | 合法相对路径或资源路径，具体范围见模块约束  |
| `data.revision` | `string \| null` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.result` | `"created" \| "updated" \| "unchanged" \| "deleted"` | 是 | 操作结果或任务最终正文，按类型与状态判断  |

data / 行为说明：`200 OK`，返回 `{ agentId, path, revision: null, result: "deleted" }`，不建回收站。

入口前缀均为 `/v1/agents/:agentId`。写入响应为 `{agentId,path,revision,result}`，result 为 created/updated/unchanged/deleted；删除 revision 为 null。版本是实际 UTF-8 字节 SHA-256。同 Agent 宿主操作串行，以同目录临时文件原子替换；外部编辑器不参与锁，多文件不是事务，结果未知不自动重放。

| 合法相对路径 | 注入方式 | 单文件上限 |
| --- | --- | --- |
| `MEMORY.md` | 每个普通新 Run 完整注入 | 8 KiB |
| `memory/people/INDEX.md`、`memory/groups/INDEX.md` | 完整注入 | 各 4 KiB |
| `memory/YYYY-MM-DD.md` | 按需读取 | 64 KiB |
| `memory/people/<name>.md`、`memory/groups/<name>.md` | 按需读取 | 64 KiB |
| `memory/archive/YYYY-MM-DD-<slug>.md` | 按需读取，标历史结论 | 64 KiB |

仅允许这些单层路径；绝对路径、`..`、符号链接、歧义大小写名称、Windows 设备名、配置和 `.memory-maintenance` 均拒绝。相对路径最长 200 字符；详情文件名以 Unicode 字母或数字开头，后续最多 100 字符，可含字母、数字、空格、点、下划线和连字符，再加 .md 后缀；日记日期必须为有效日期。常驻合计硬限为 16 KiB，不截断；4,096 token 为目标，当前未装配可靠 tokenizer，展示估算并沿用字节与模型上下文准入，不声称精确执行 token 限额。

## 召回、读取与解释

### 搜索记忆与历史

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/search` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `sources` | `("files" \| "history")[]` | 否 | 搜索来源选择；解释结果中表示引用可读性 |
| body | `sessionId` | `string` | 否 | 所属会话 ID |
| body | `from` | `string` | 否 | 包含的时间下界，ISO 时间或日期 |
| body | `to` | `string` | 否 | 不包含的时间上界，ISO 时间或日期 |
| body | `currentWorkspaceOnly` | `boolean` | 否 | 是否只查当前目录对应会话的历史，按会话当前配置解析；HTTP 管理入口没有工作目录，启用后历史不会命中 |
| body | `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |
| body | `query` | `string` | 是 | 字面搜索词，1～512 字符；整理 forget 必须提供明确关键词 |
| body | `scope` | `"daily" \| "people" \| "groups" \| "archive"` | 否 | 文件类别过滤，只用于文件来源 |
| body | `type` | `"fact" \| "preference" \| "decision" \| "commitment"` | 否 | 类型枚举 |
| body | `entity` | `string` | 否 | 按字面匹配的实体词，不推断身份或同义关系 |

完整请求结构：[RecallSearchInput](./schemas.md#recallsearchinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `RecallSearchResult` | 是 | [RecallSearchResult](./schemas.md#recallsearchresult) |
| `data.matches` | `(({ path: string; line: number; excerpt: string; revision: string; evidence?: "current" \| "historical" \| "expired" \| "uncertain"; type?: string \| null; eventTime?: string \| null; confirmedAt?: string \| null; } & { source: "file"; }) \| HistoryMatch)[]` | 是 | 有界命中片段；命中后仍须读取原文核对 [HistoryMatch](./schemas.md#historymatch) |
| `data.history` | `{ sessions: number; messages: number; bytes: number; excluded: number; oversized: number; }` | 否 | 历史来源的扫描覆盖统计  |
| `data.nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页  |
| `data.scanned` | `{ files: number; bytes: number; scope: string; lastPath: string \| null; }` | 是 | 本次实际扫描覆盖统计  |
| `data.incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围  |
| `data.truncated` | `boolean` | 是 | 是否达到返回预算而截断  |

data / 行为说明：`200 OK`，返回 `RecallSearchResult`：`{ matches, scanned, history?, incomplete, truncated, nextCursor }`；文件命中含 `source: "file"`、`path`、`line`、`excerpt`、`revision`，历史命中见下方历史搜索。

### 搜索正式历史

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/history/search` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `query` | `string` | 是 | 字面搜索词，1～512 字符；整理 forget 必须提供明确关键词 |
| body | `sessionId` | `string` | 否 | 所属会话 ID |
| body | `from` | `string` | 否 | 包含的时间下界，ISO 时间或日期 |
| body | `to` | `string` | 否 | 不包含的时间上界，ISO 时间或日期 |
| body | `currentWorkspaceOnly` | `boolean` | 否 | 是否只查当前目录对应会话的历史，按会话当前配置解析；HTTP 管理入口没有工作目录，启用后历史不会命中 |
| body | `type` | `"fact" \| "preference" \| "decision" \| "commitment"` | 否 | 类型枚举 |
| body | `entity` | `string` | 否 | 按字面匹配的实体词，不推断身份或同义关系 |
| body | `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |

完整请求结构：[HistorySearchInput](./schemas.md#historysearchinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `HistorySearchResult` | 是 | [HistorySearchResult](./schemas.md#historysearchresult) |
| `data.matches` | `HistoryMatch[]` | 是 | 有界命中片段；命中后仍须读取原文核对 [HistoryMatch](./schemas.md#historymatch) |
| `data.scanned` | `{ sessions: number; messages: number; bytes: number; excluded: number; oversized: number; }` | 是 | 本次实际扫描覆盖统计  |
| `data.incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围  |
| `data.truncated` | `boolean` | 是 | 是否达到返回预算而截断  |
| `data.nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页  |

data / 行为说明：`200 OK`，返回 `HistorySearchResult`：`{ matches, scanned, incomplete, truncated, nextCursor }`；每个命中含 `source: "history"`、`sourceRef`、`sessionId`、`runId`、`messageId`、`recordId`、`role`、`createdAt`、`runStatus`、`revision`、`excerpt`、`evidence`。

### 分段读取记忆或历史

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/get` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `path` | `string` | 否 | path / sourceRef 必须且只能提供一个 |
| body | `sourceRef` | `string` | 否 | path / sourceRef 必须且只能提供一个 |
| body | `expectedRevision` | `string` | 否 | 期望修订；与服务端当前版本不符时拒绝更新 |
| body | `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |
| body | `startLine` | `integer` | 否 | 起始行，从 1 开始 |
| body | `lines` | `integer` | 否 | 读取行数，1～200 |

完整请求结构：[RecallGetInput](./schemas.md#recallgetinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `MemoryFragment \| HistoryFragment` | 是 | [MemoryFragment](./schemas.md#memoryfragment)、[HistoryFragment](./schemas.md#historyfragment) |

data / 行为说明：`200 OK`，文件返回 `MemoryFragment`：`{ path, revision, content, startLine, complete, nextCursor }`；历史返回下述 `HistoryFragment`。

### 分段读取正式历史

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/history/get` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `sourceRef` | `string` | 是 | 服务端返回的有权来源引用，不能作为授权凭据 |
| body | `cursor` | `string` | 否 | 上次响应返回的不透明游标，不自行构造 |
| body | `startLine` | `number` | 否 | 起始行，从 1 开始 |
| body | `lines` | `number` | 否 | 读取行数，1～200 |
| body | `expectedRevision` | `string` | 否 | 期望修订；与服务端当前版本不符时拒绝更新 |

完整请求结构：[HistoryGetInput](./schemas.md#historygetinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `HistoryFragment` | 是 | [HistoryFragment](./schemas.md#historyfragment) |
| `data.source` | `"history"` | 是 | 业务字段  |
| `data.sourceRef` | `string` | 是 | 服务端返回的有权来源引用，不能作为授权凭据  |
| `data.sessionId` | `string` | 是 | 所属会话 ID  |
| `data.runId` | `string` | 是 | 关联 Run ID  |
| `data.messageId` | `string` | 是 | 业务字段  |
| `data.role` | `"user" \| "assistant"` | 是 | 业务字段  |
| `data.createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC  |
| `data.runStatus` | `RunStatus` | 是 | 业务字段 [RunStatus](./schemas.md#runstatus) |
| `data.revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.content` | `string` | 是 | 完整正文  |
| `data.startLine` | `number` | 是 | 起始行，从 1 开始  |
| `data.complete` | `boolean` | 是 | 本次是否已完整读取  |
| `data.nextCursor` | `string \| null` | 是 | 下一页或续读游标；null 表示无后续页  |

data / 行为说明：`200 OK`，返回 `HistoryFragment`：`{ source: "history", sourceRef, sessionId, runId, messageId, role, createdAt, runStatus, revision, content, startLine, complete, nextCursor }`。

### 解释来源与有效性

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/explain` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `path` | `string` | 否 | 合法相对路径或资源路径，具体范围见模块约束 |
| body | `sourceRef` | `string` | 否 | 服务端返回的有权来源引用，不能作为授权凭据 |
| body | `expectedRevision` | `string` | 否 | 期望修订；与服务端当前版本不符时拒绝更新 |
| body | `startLine` | `number` | 否 | 起始行，从 1 开始 |
| body | `lines` | `number` | 否 | 读取行数，1～200 |

完整请求结构：[MemoryExplainInput](./schemas.md#memoryexplaininput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `MemoryExplanation` | 是 | [MemoryExplanation](./schemas.md#memoryexplanation) |
| `data.path` | `string` | 否 | 合法相对路径或资源路径，具体范围见模块约束  |
| `data.sourceRef` | `string` | 否 | 服务端返回的有权来源引用，不能作为授权凭据  |
| `data.revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.retrievedAt` | `string` | 是 | 业务字段  |
| `data.evidence` | `MemoryEvidence[]` | 是 | 业务字段 [MemoryEvidence](./schemas.md#memoryevidence) |
| `data.sources` | `{ reference: string; available: boolean; reason?: string; fragment?: HistoryFragment; }[]` | 是 | 搜索来源选择；解释结果中表示引用可读性 [HistoryFragment](./schemas.md#historyfragment) |
| `data.incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围  |

data / 行为说明：`200 OK`，返回 `MemoryExplanation`：`{ path?, sourceRef?, revision, retrievedAt, evidence, sources, incomplete }`；`evidence` 含段落类型、适用范围、时间、有效性与引用，`sources` 含 `reference`、`available` 及可选 `reason`、`fragment`。

### 公共筛选与读取约束

`sessionId`、`from`、`to`、`entity`、`cursor` 为可选 string，`currentWorkspaceOnly` 为可选 boolean；`type` 为下述枚举。`startLine` 为从 1 开始的整数，`lines` 为 1～200 的整数，`expectedRevision` 为 SHA-256 string，续读 `cursor` 为服务端返回的不透明 string。

search 支持 sessionId、from、to、type、entity、currentWorkspaceOnly、cursor。scope 仅限文件且不能混入 history。sessionId 和项目过滤仅作用于历史；工具的项目范围精确匹配候选会话当前配置解析出的真实工作目录，不还原历史 Run 的目录，管理页无工作目录时该过滤不会命中。type 限 fact/preference/decision/commitment，基于明确文本；entity 为字面词，无同义或自然人身份推断。

query 为 1–512 字符，按空白拆词并字面匹配，不执行正则。文件日期依据明确事件／确认时间，缺失时不参与日期筛选；历史日期依据正式记录时间。from 包含、to 不包含，ISO 纯日期按 UTC 边界解释；日记日期另按任务固化时区生成。

结果区分 source=file/history，包含 revision、定位摘录、实际扫描／排除数、incomplete、truncated。历史引用 `keiko-history:v1:<base64url>` 绑定 Agent/Session/Run/Message/recordId/正文 SHA-256。历史来源仅为终态 Run 的正式 user/assistant 消息，failed/cancelled 明确标记；助手回答不能证明用户确认或动作完成。

单次文件扫描最多 1,000 个／16 MiB，历史最多 100 Session／2,000 消息／2 MiB 正文。SQL 先核对单条和批次字节，单条超过 64 KiB 不加载／哈希，标 oversized。合计最多 10 命中／8 KiB，各来源先预留 5 条。搜索按字面相关性、文件明确当前性及内容时间在有界候选内排序，不声称全库 BM25 或语义检索。

get 接受 startLine、lines（最多 200）、expectedRevision、cursor，返回最多 16 KiB、complete、nextCursor；续读同 revision 且不切断 UTF-8。历史搜索游标绑定查询／过滤／可信范围并加密位置，进程重启失效；活数据续查可能重复，客户端按来源引用去重。文件不伪造搜索续查。

explain 返回 retrieval 时间、段落类型／适用／事件与确认时间／明确有效期限、证据状态和引用可读性。文件依据缺失时为“人工维护或来源未记录”；归档／日记为 historical，明确期限到达为 expired，缺少确认为 uncertain。当前性来自可解析文本，不等于机器证明事实正确。日期须为纯 ISO 值，不能在同一值后附自然语言注释；纯日期期限按 UTC 判断。

每次历史 search/get/explain 和整理预览／应用重新核对 live 归属、来源版本、到期／冻结／删除；到期即拒绝，不等待物理回收，不通过直接打开底层存储、旧工具结果或候选缓存绕过历史门禁补原文。历史依据无权或不可用时，文件 explain 只标依据不可读。

对话中的 search/get/explain 为 file-memory-v2；write/delete 维持 file-memory-v1，仍要求当前正式用户输入中的 sourceQuote。memory_explain 不把旧工具事实当作出处。删除记忆不撤回历史正文、压缩摘要、已经返回的片段或已发送模型的内容。

## 使用记录

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/recall-audit` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `runId` | `string` | 是 | 关联 Run ID |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `MemoryRecallAudit` | 是 | [MemoryRecallAudit](./schemas.md#memoryrecallaudit) |
| `data.runId` | `string` | 是 | 关联 Run ID  |
| `data.calls` | `{ toolCallId: string; name: string; status: string; query?: string; range: string; hits: string[]; reads: string[]; coverage?: unknown; errorCode?: string; }[]` | 是 | 业务字段  |
| `data.answerReferences` | `{ reference: string; read: boolean; }[]` | 是 | 业务字段  |
| `data.incomplete` | `boolean` | 是 | 是否存在未扫描、排除或不可读范围  |

data / 行为说明：`200 OK`，直接返回 `MemoryRecallAudit`：`{ runId, calls, answerReferences, incomplete }`；`calls` 记录工具调用、可信范围、命中与读取位置，`answerReferences` 为 `{ reference, read }[]`。

该接口投影当前 Agent 的既有工具执行事实：可信范围、query、命中、覆盖、实际 get/explain 定位、回答引用是否存在对应读取。最多 50 调用、20 引用、16 KiB，超限标 incomplete；不增加数据库表、正文日志或终态 SSE。原 Run／Session 不可用时拒绝读取。引用／使用次数不证明正确性或因果贡献；段落与版本定位只能保守核对。

## 整理任务

### 创建整理任务

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/curations` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 202 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `requestId` | `string` | 是 | 调用方生成的稳定请求 ID；重提同一输入复用任务 |
| body | `mode` | `"record" \| "refine" \| "forget"` | 是 | 操作或权限模式，取值见类型列 |
| body | `sessionId` | `string` | 否 | 所属会话 ID |
| body | `from` | `string` | 否 | 包含的时间下界，ISO 时间或日期 |
| body | `to` | `string` | 否 | 不包含的时间上界，ISO 时间或日期 |
| body | `query` | `string` | 否 | 字面搜索词，1～512 字符；整理 forget 必须提供明确关键词 |
| body | `paths` | `string[]` | 否 | 字段约束见下方说明 |

完整请求结构：[CreateCurationInput](./schemas.md#createcurationinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `CurationJobSummary` | 是 | [CurationJobSummary](./schemas.md#curationjobsummary) |
| `data.usage` | `{ input: number; output: number; } \| null` | 是 | 计量不可得时为 null，不伪造零用量。  |
| `data.revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.version` | `1` | 是 | 资源或协议版本  |
| `data.id` | `string` | 是 | 稳定唯一标识  |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.requestId` | `string` | 是 | 调用方生成的稳定请求 ID；重提同一输入复用任务  |
| `data.requestDigest` | `string` | 是 | 业务字段  |
| `data.automatic` | `boolean` | 是 | 业务字段  |
| `data.createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC  |
| `data.updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC  |
| `data.expiresAt` | `string` | 是 | 业务字段  |
| `data.timeZone` | `string` | 是 | 固化或有效 IANA 时区  |
| `data.status` | `CurationStatus` | 是 | 当前状态，枚举见类型列 [CurationStatus](./schemas.md#curationstatus) |
| `data.baselineFingerprint` | `string` | 是 | 业务字段  |
| `data.modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID  |
| `data.modelConfigFingerprint` | `string` | 是 | 业务字段  |
| `data.coverage` | `{ messages: number; bytes: number; incomplete: boolean; excluded: number; }` | 是 | 业务字段  |
| `data.candidates` | `CurationCandidate[]` | 是 | 业务字段 [CurationCandidate](./schemas.md#curationcandidate) |
| `data.errorCode` | `string` | 否 | 内部可读错误标识；属于业务数据，不是外层数字 code  |
| `data.automaticThrough` | `Record<string, number>` | 否 | 业务字段  |

data / 行为说明：`202 Accepted`，直接返回 `CurationJobSummary`，不包裹 `job`；包含任务 `id`、`agentId`、`revision`、`status`、`candidates`、`coverage`、时间和可空 `usage`，不返回候选正文。

### 查询整理任务列表

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/curations` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| query | `before` | `string` | 否 | 上页nextCursor |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.jobs` | `CurationJobSummary[]` | 是 | 最多20项 [CurationJobSummary](./schemas.md#curationjobsummary) |
| `data.nextCursor` | `string \| null` | 是 | 下一页游标  |
| `data.control` | `CurationControlSummary` | 是 | 后台整理控制摘要 [CurationControlSummary](./schemas.md#curationcontrolsummary) |

data / 行为说明：`200 OK`，返回 `{ jobs: CurationJobSummary[], nextCursor: string | null, control: CurationControlSummary }`；每页最多 20 项，不预载候选正文。

### 预览整理任务

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/curations/:jobId` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| path | `jobId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `CurationPreview` | 是 | [CurationPreview](./schemas.md#curationpreview) |
| `data.job` | `CurationJob` | 是 | 业务字段 [CurationJob](./schemas.md#curationjob) |
| `data.candidates` | `{ candidate: CurationCandidate; before: string; after: string; }[]` | 是 | 业务字段 [CurationCandidate](./schemas.md#curationcandidate) |

data / 行为说明：`200 OK`，返回 `CurationPreview`：`{ job, candidates: [{ candidate, before, after }] }`，含当前和候选完整正文；`candidate.index` 用于接受操作。

### 接受指定候选

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/curations/:jobId/apply` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| header | `If-Match` | `string` | 是 | 强 ETag 格式的任务期望修订；缺失返回 `428 PRECONDITION_REQUIRED` |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| path | `jobId` | `string` | 是 | 路由目标标识 |
| body | `indices` | `number[]` | 是 | 要接受的候选 index 数组，非空、不重复，最多 5 项 |

完整请求结构：[ApplyCurationInput](./schemas.md#applycurationinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `CurationPreview` | 是 | [CurationPreview](./schemas.md#curationpreview) |
| `data.job` | `CurationJob` | 是 | 业务字段 [CurationJob](./schemas.md#curationjob) |
| `data.candidates` | `{ candidate: CurationCandidate; before: string; after: string; }[]` | 是 | 业务字段 [CurationCandidate](./schemas.md#curationcandidate) |

data / 行为说明：`200 OK`，返回更新后的 `CurationPreview`：`{ job, candidates: [{ candidate, before, after }] }`；须检查逐文件状态。

### 取消生成

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/curations/:jobId/cancel` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `If-Match` | `string` | 是 | 强 ETag 格式的任务期望修订；缺失返回 `428 PRECONDITION_REQUIRED` |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| path | `jobId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `CurationJobSummary` | 是 | [CurationJobSummary](./schemas.md#curationjobsummary) |
| `data.usage` | `{ input: number; output: number; } \| null` | 是 | 计量不可得时为 null，不伪造零用量。  |
| `data.revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.version` | `1` | 是 | 资源或协议版本  |
| `data.id` | `string` | 是 | 稳定唯一标识  |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.requestId` | `string` | 是 | 调用方生成的稳定请求 ID；重提同一输入复用任务  |
| `data.requestDigest` | `string` | 是 | 业务字段  |
| `data.automatic` | `boolean` | 是 | 业务字段  |
| `data.createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC  |
| `data.updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC  |
| `data.expiresAt` | `string` | 是 | 业务字段  |
| `data.timeZone` | `string` | 是 | 固化或有效 IANA 时区  |
| `data.status` | `CurationStatus` | 是 | 当前状态，枚举见类型列 [CurationStatus](./schemas.md#curationstatus) |
| `data.baselineFingerprint` | `string` | 是 | 业务字段  |
| `data.modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID  |
| `data.modelConfigFingerprint` | `string` | 是 | 业务字段  |
| `data.coverage` | `{ messages: number; bytes: number; incomplete: boolean; excluded: number; }` | 是 | 业务字段  |
| `data.candidates` | `CurationCandidate[]` | 是 | 业务字段 [CurationCandidate](./schemas.md#curationcandidate) |
| `data.errorCode` | `string` | 否 | 内部可读错误标识；属于业务数据，不是外层数字 code  |
| `data.automaticThrough` | `Record<string, number>` | 否 | 业务字段  |

data / 行为说明：`200 OK`，直接返回更新后的 `CurationJobSummary`。

### 丢弃未接受候选

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/curations/:jobId/discard` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `If-Match` | `string` | 是 | 强 ETag 格式的任务期望修订；缺失返回 `428 PRECONDITION_REQUIRED` |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| path | `jobId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `CurationJobSummary` | 是 | [CurationJobSummary](./schemas.md#curationjobsummary) |
| `data.usage` | `{ input: number; output: number; } \| null` | 是 | 计量不可得时为 null，不伪造零用量。  |
| `data.revision` | `string` | 是 | 当前内容版本或任务修订，须从最近一次读取取得  |
| `data.version` | `1` | 是 | 资源或协议版本  |
| `data.id` | `string` | 是 | 稳定唯一标识  |
| `data.agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写  |
| `data.requestId` | `string` | 是 | 调用方生成的稳定请求 ID；重提同一输入复用任务  |
| `data.requestDigest` | `string` | 是 | 业务字段  |
| `data.automatic` | `boolean` | 是 | 业务字段  |
| `data.createdAt` | `string` | 是 | 创建时间，ISO 8601 UTC  |
| `data.updatedAt` | `string` | 是 | 最后更新时间，ISO 8601 UTC  |
| `data.expiresAt` | `string` | 是 | 业务字段  |
| `data.timeZone` | `string` | 是 | 固化或有效 IANA 时区  |
| `data.status` | `CurationStatus` | 是 | 当前状态，枚举见类型列 [CurationStatus](./schemas.md#curationstatus) |
| `data.baselineFingerprint` | `string` | 是 | 业务字段  |
| `data.modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID  |
| `data.modelConfigFingerprint` | `string` | 是 | 业务字段  |
| `data.coverage` | `{ messages: number; bytes: number; incomplete: boolean; excluded: number; }` | 是 | 业务字段  |
| `data.candidates` | `CurationCandidate[]` | 是 | 业务字段 [CurationCandidate](./schemas.md#curationcandidate) |
| `data.errorCode` | `string` | 否 | 内部可读错误标识；属于业务数据，不是外层数字 code  |
| `data.automaticThrough` | `Record<string, number>` | 否 | 业务字段  |

data / 行为说明：`200 OK`，直接返回更新后的 `CurationJobSummary`。

### 从现在重建来源起点

| 项目 | 内容 |
| --- | --- |
| path | `/v1/agents/:agentId/memory/curations/rebaseline` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `agentId` | `string` | 是 | 所属或目标 Agent ID，规范小写 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `CurationControlSummary` | 是 | [CurationControlSummary](./schemas.md#curationcontrolsummary) |
| `data.initialized` | `boolean` | 是 | 业务字段  |
| `data.state` | `"ready" \| "needs_rebaseline" \| "paused" \| "uninitialized"` | 是 | 业务字段  |
| `data.reason` | `string` | 否 | 业务字段  |
| `data.dailyCalls` | `number` | 是 | 业务字段  |
| `data.lastAutomaticAt` | `string \| null` | 是 | 业务字段  |
| `data.lastSkippedMessages` | `number` | 否 | 业务字段  |

data / 行为说明：`200 OK`，直接返回 `CurationControlSummary`：`{ initialized, state, reason?, dailyCalls, lastAutomaticAt, lastSkippedMessages? }`；废止旧候选并捕获现在的来源起点。

创建请求：

```json
{
  "requestId": "用户生成的唯一 ID",
  "mode": "record",
  "sessionId": "可选会话 ID",
  "from": "2026-10-01",
  "to": "2026-10-15",
  "query": "可选关键词",
  "paths": ["MEMORY.md"]
}
```

mode 为 record/refine/forget。record 从最多 100 Session、500 正式消息、2 MiB 正文选来源，默认 MEMORY 加来源日期日记。refine 默认 MEMORY，并允许一个当日归档目标；最多 5 个文件，原文件与归档均计入。forget 必须给明确 query，按字面词查合法文件副本；可用 paths 限定，不创建归档备份，不保证同义副本或派生关系查尽。跨日期或全文超预算整笔拒绝，须缩小范围；不截取原文件重建全文。

生成状态 queued/generating/ready/no_changes/failed/cancelled/interrupted/stale；候选状态 pending/applying/applied/satisfied/discarded/conflict/unknown。接受来自当前管理动作，不继承原 Run 的授权。任务固化时区、起点、来源、文件版本及模型配置，完整输入最多 64 KiB、输出最多 32 KiB／5 候选。生成仅一轮、60 秒，禁用所有工具、Extensions、Skills、自动上下文与业务会话存储；未知用量为 null，不自动换模型或重试。

接受时重验来源／起点／候选哈希／目标版本和容量；先持久化 applying，再原子替换，再记录结果。先接受归档再修改原文件；多文件冲突停止后续。satisfied 仅表示当前正文满足候选，不证明此前请求成功。部分已保存范围留在摘要；来源失效后不返回候选正文，已保存记忆独立保留。人工修改候选须转到文件编辑，保存会废止原草稿。

重启时 generating 变 interrupted；queued 重新核对后可认领。applying 比较实际正文：候选相同为 satisfied、旧版相同可待处理、其他为 conflict；不可核对时为 unknown，不盲目重放。显式重试通过新的 requestId 创建新任务；同 requestId、同规范输入返回原任务，不同输入冲突。

每 Agent 最多 20 任务，最长保留 7 天；满额须等待清理。内部任务／控制 JSON 单文件最多 1 MiB，起点最多 10,000 Session。候选仅存在 `.memory-maintenance`，不参与注入、搜索或下一轮整理，不持久化完整来源聊天。清理每分钟轮转一个 Agent、最多 20 项，不删除正式 Markdown；清理独立于草稿生成。

## 自动草稿、暂停与遗忘

后台整理始终提供，每小时检查；仅在 Agent 无未结束业务 Run 时认领本地新增正式 user 输入，不自动采集渠道或采矿旧日记／归档。首次初始化或显式重建起点时捕获既有 Session 记录 ID 及旧未结束 Run，随后按各 Session 新增记录 ID 的前缀有界消费。单批最多 500 消息／2 MiB，按完整模型输入和最多 4 个日记日期切小批；仅补做最近 7 天，排除／跳过数可见。

全局和每 Agent 生成并发 1，每日最多 3 次自动模型调用（失败计入），日期按任务时区。存在未处理自动草稿停止后续竞争批次。ready/no_changes 才消费正式选入的来源；没有可生成的新来源时只推进已明确排除的边界，不创建空任务或调用模型。失败／中断／取消的未消费批次阻止自动重提，用户可主动重试或从现在继续。

普通宿主编辑／删除先 needs_rebaseline、废止旧草稿，成功后建立新起点；外部变化通过文件集合与 SHA 检测并暂停。控制损坏／缺失／超限不从旧资料恢复，须显式从现在继续；审核自身写入仅更新已知哈希，不重置起点。重新建立起点保留已知每日调用额度。

删除记忆不删除聊天。来源起点阻止后台回扫旧输入，不承诺语义永久遗忘：用户的新输入可重复旧事实，未发现副本和已发给模型的内容仍可能存在。主动选择旧历史属于重新回顾，界面提示可能再次提出被移除内容。

停机先停止认领、取消并等待实际模型与文件操作退出，再释放 Runtime／Store／实例锁；停止超时保留依赖与锁，不能凭超时推断物理调用已退出。

## 错误

| HTTP | 错误码 | 含义 |
| --- | --- | --- |
| 400 | INVALID_ARGUMENTS / CONTEXT_DOCUMENT_INVALID / HISTORY_CURSOR_INVALID | 参数、源文件或游标非法／已失效 |
| 403 | MEMORY_DISABLED / HISTORY_RECALL_DISABLED | 本次执行未装配记忆或历史召回能力，不代表存在关闭设置 |
| 404 | AGENT_NOT_FOUND / MEMORY_NOT_FOUND / HISTORY_SOURCE_UNAVAILABLE / MEMORY_CURATION_NOT_FOUND | 目标或有权来源不可用，不暴露范围外存在性 |
| 409 | MEMORY_VERSION_CONFLICT / HISTORY_VERSION_CONFLICT | 版本已变化，应重新读取 |
| 409 | MEMORY_CAPACITY_EXCEEDED / MEMORY_TOKEN_BUDGET_EXCEEDED | 正文超限；token 错误保留供可靠计量装配，当前仅估算 |
| 409 | MEMORY_CURATION_BUSY / STALE / PAUSED / CAPACITY_EXCEEDED | 同前缀 MEMORY_CURATION_*：忙、失效、暂停或容量不足 |
| 503 | MEMORY_UNAVAILABLE / CONTEXT_DOCUMENT_UNAVAILABLE / MEMORY_CURATION_UNAVAILABLE | 存取或维护状态不可用 |

工具另可返回 TOOL_CANCELLED、TOOL_TIMEOUT、TOOL_OUTCOME_UNKNOWN。HTTP 或任务错误不意味着文件已回滚，结果未知必须重新读取核对。


显式遗忘在创建任务时先废止全部旧候选并建立现在的来源起点，阻断此前尚未整理的输入和候选重新提出被忘记内容；文件仍须逐项审核后才改写。审核自身保存不再次重置消费边界。该流程不阻止用户后续新输入重复旧事实，也不承诺查尽同义副本。


记忆设置类型、独立设置存储及写入设置 API 已移除，keiko.json 不接受 memory 字段。宿主文件队列只通过初始化钩子协调现在的后台起点；维护审核门禁不重入文件端口，损坏控制状态不回扫旧输入。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50301 | 404 | `AGENT_NOT_FOUND` | Agent 不存在 |
| 50617 | 504 | `TOOL_TIMEOUT` | 工具执行超时 |
| 50618 | 409 | `TOOL_OUTCOME_UNKNOWN` | 工具副作用结果无法确认 |
| 50619 | 409 | `TOOL_CANCELLED` | 工具调用已取消 |
| 51101 | 404 | `MEMORY_NOT_FOUND` | 记忆文件不存在 |
| 51102 | 409 | `MEMORY_VERSION_CONFLICT` | 记忆文件版本冲突 |
| 51103 | 409 | `MEMORY_CAPACITY_EXCEEDED` | 记忆容量超限 |
| 51104 | 409 | `MEMORY_TOKEN_BUDGET_EXCEEDED` | 记忆 Token 预算超限 |
| 51105 | 403 | `MEMORY_DISABLED` | 当前任务未装配记忆能力 |
| 51106 | 503 | `MEMORY_UNAVAILABLE` | 记忆存取不可用 |
| 51107 | 400 | `CONTEXT_DOCUMENT_INVALID` | 上下文源文件不合法 |
| 51108 | 503 | `CONTEXT_DOCUMENT_UNAVAILABLE` | 上下文源文件不可用 |
| 51109 | 400 | `HISTORY_CURSOR_INVALID` | 历史游标非法或失效 |
| 51110 | 403 | `HISTORY_RECALL_DISABLED` | 当前任务未装配历史召回 |
| 51111 | 404 | `HISTORY_SOURCE_UNAVAILABLE` | 历史来源无权读取或已失效 |
| 51112 | 409 | `HISTORY_VERSION_CONFLICT` | 历史来源版本冲突 |
| 51113 | 404 | `MEMORY_CURATION_NOT_FOUND` | 记忆整理任务不存在 |
| 51114 | 409 | `MEMORY_CURATION_BUSY` | 记忆整理任务正忙 |
| 51118 | 503 | `MEMORY_CURATION_UNAVAILABLE` | 记忆整理不可用 |
| 51115 | 409 | `MEMORY_CURATION_STALE` | 记忆整理候选已失效 |
| 51116 | 409 | `MEMORY_CURATION_PAUSED` | 记忆整理已暂停 |
| 51117 | 409 | `MEMORY_CURATION_CAPACITY_EXCEEDED` | 记忆整理任务容量超限 |
