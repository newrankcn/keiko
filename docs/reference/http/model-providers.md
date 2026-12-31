# 模型供应商接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

所有接口需要 Gateway Bearer Token；有 JSON 请求体时使用 `Content-Type: application/json`。普通提供商管理支持回显已配置的 API Key；Orca 不返回上游凭据。完整类型见 [Gateway 协议](../../../packages/protocol/src/gateway/index.ts)。

## Orca Token Plan

能力标识 `orca-token-plan`，以下路径统一加 `/v1/orca-token-plan` 前缀。除表中标明的请求体外不传正文。成功响应为 `200`，JSON 的 `data` 类型见 [Orca 契约](../../../packages/protocol/src/gateway/orca.ts)。响应禁止缓存。

| 方法及路径 | 权限 | 请求及结果 |
| --- | --- | --- |
| `GET /status` | `provider:manage` | 本地 `OrcaStatus`，含授权状态、待撤销数及上次查询结果；不请求 Orca。 |
| `POST /oauth/start` | `provider:manage` | 向 Orca 申请设备授权并启动后台轮询。返回 `OrcaFlowStart`，含流程 ID、过期时间、`userCode`、`verificationUri`、可选的 `verificationUriComplete` 及原窗口的取消证明 `proof`。 |
| `GET /oauth/flows/:id` | `provider:manage` | 限发起登录，返回本地 `OrcaFlowView`；不换取 Token、不刷新。`syncing` 表示已保存凭据、首次同步中，同步失败不撤回授权。 |
| `POST /oauth/flows/:id/cancel` | `provider:manage` | 发起登录提交 `{ "proof": "…" }`，取消待确认流程并返回 `OrcaFlowView`，不撤销已提交的授权。 |
| `POST /sync` | `provider:manage` | 查看额度或手动刷新时查询上游，返回 `OrcaStatus`；同一授权的并发请求合并。 |
| `POST /disconnect` | `provider:manage` | 先停用本地授权、清理目录，再异步撤销，返回 `OrcaStatus`。 |
| `GET /models` | `chat:write` | 本地 `{ models: OrcaModelOption[] }`，没有可用目录返回空数组；不含余额、期限、授权代次或凭据。 |

Keiko 不提供 Orca 公开回调或浏览器完成接口。Gateway 按 Orca 的 `interval` 轮询 Token 端点，处理 `slow_down` 和 `Retry-After`；设备码和 Token 不进入浏览器。已提交成功的设备码不再使用，换取结果未知时须重新发起。

`pointsBalance` 为授权人共享余额的精确字符串，未知为 `null`，不按套餐累加。`syncedAt` 为上次同步时间；重启后恢复目录但不恢复余额。整体刷新失败可重新读取 `/status` 查看 `syncFailed` 与上次目录；单个套餐 `unavailable` 表示本次模型查询失败，可能仍有旧模型。成功的空结果会清除对应项目。`authorization: authorized` 不保证积分足够或本次调用一定成功。

对话沿用会话 `modelId`，如 `orca-pkg00001/vendor/model-x`。只拆首个 `/`。禁止新建 ID 匹配 `^orca-[0-9a-z]{8}$` 的普通提供商，已有同名提供商优先，冲突时管理视图标记 `providerConflict`。选模和对话都不触发远端目录查询；Orca 的 401 不等于 Gateway 会话失效，402、403、404 不触发自动刷新或重发。推理档位取自 Orca `thinkingLevels`，只保留已识别的档位，不添加未声明的 `off`。设备授权、换号及本地存储见[配置参考](../../configuration.md#orca-token-plan)。

## Provider

### 查询供应商列表

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers` |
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
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.providers` | `ModelProviderView[]` | 是 | 脱敏供应商列表与模型配置 [ModelProviderView](./schemas.md#modelproviderview) |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "providers": []
  },
  "msg": "success"
}
```

data / 行为说明：`200 OK`，返回 `{ providers: ModelProviderView[] }`。每项包含 `id`、`name`、`api`、`baseUrl`、`enabled`、`hasApiKey` 和 `models: ModelConfigView[]`；模型字段见下方 Model 说明。

### 创建供应商

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers` |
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
| body | `api` | `ModelProviderApi` | 是 | 模型协议，取值见类型列 |
| body | `baseUrl` | `string` | 是 | 模型服务 API 根地址 |
| body | `enabled` | `boolean` | 否 | 是否启用 |
| body | `apiKey` | `string` | 否 | 供应商 API Key，仅允许写入，响应不返回正文 |

完整请求结构：[CreateModelProviderInput](./schemas.md#createmodelproviderinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.provider` | `ModelProviderView` | 是 | 新建供应商 [ModelProviderView](./schemas.md#modelproviderview) |

data / 行为说明：`201 Created`，返回 `{ provider: ModelProviderView }`。

创建请求：

```json
{
  "id": "openai-main",
  "name": "OpenAI",
  "api": "openai-responses",
  "baseUrl": "https://api.openai.com/v1",
  "enabled": true,
  "apiKey": "..."
}
```

`api` 支持 `openai-responses`、`openai-chat-completions`、`anthropic-messages` 和 `google-generative-ai`。Claude 使用 `anthropic-messages`，官方 `baseUrl` 为 `https://api.anthropic.com`，不包含 `/v1`；Gemini 使用 `google-generative-ai`，官方 `baseUrl` 为 `https://generativelanguage.googleapis.com/v1beta`，须包含版本路径。兼容服务填写相应的 API 根地址。API Key 仍通过独立凭据存储保存。

### 更新供应商

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers/:providerId` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `providerId` | `string` | 是 | 路由目标标识 |
| body | `name` | `string` | 否 | 显示名称或资源名称 |
| body | `api` | `ModelProviderApi` | 否 | 模型协议，取值见类型列 |
| body | `baseUrl` | `string` | 否 | 模型服务 API 根地址 |
| body | `enabled` | `boolean` | 否 | 是否启用 |
| body | `apiKey` | `string \| null` | 否 | 供应商 API Key，仅允许写入，响应不返回正文 |

完整请求结构：[UpdateModelProviderInput](./schemas.md#updatemodelproviderinput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.provider` | `ModelProviderView` | 是 | 更新后的供应商 [ModelProviderView](./schemas.md#modelproviderview) |

data / 行为说明：`200 OK`，返回 `{ provider: ModelProviderView }`。

`apiKey` 省略表示保持不变，字符串表示替换，`null` 表示删除。

### 删除供应商

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers/:providerId` |
| method | `DELETE` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `providerId` | `string` | 是 | 路由目标标识 |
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

data / 行为说明：`200 OK`，data 为 null。删除受当前 Agent 模型引用约束。

### 查询模型思考默认值

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers/:providerId/model-thinking-defaults` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `providerId` | `string` | 是 | 路由目标标识 |
| query | `modelId` | `string` | 是 | 非空且最多200字符 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `ModelThinkingDefaults` | 是 | [ModelThinkingDefaults](./schemas.md#modelthinkingdefaults) |
| `data.recognized` | `boolean` | 是 | 业务字段  |
| `data.thinkingLevels` | `("off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max")[]` | 是 | 允许选择的思考等级；空数组关闭思考  |
| `data.defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | 是 | 默认思考等级，必须属于有效 thinkingLevels  |
| `data.thinkingMode` | `ThinkingMode` | 否 | Anthropic 原生思考模式 adaptive/budget [ThinkingMode](./schemas.md#thinkingmode) |
| `data.maxOutputTokens` | `number` | 否 | Pi 内置目录声明的最大输出 Token；未知模型省略 |

data / 行为说明：`200 OK`，返回 `{ recognized, thinkingLevels, defaultThinkingLevel, thinkingMode?, maxOutputTokens? }`；未知模型为 `recognized: false`、`thinkingLevels: []`、`defaultThinkingLevel: "off"`，且不包含 `thinkingMode` / `maxOutputTokens`。只读取 Pi 内置目录，不请求远端或访问凭据。

### 发现远端模型

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers/:providerId/discover-models` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `providerId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.models` | `DiscoveredModel[]` | 是 | 发现结果，不自动保存 [DiscoveredModel](./schemas.md#discoveredmodel) |

data / 行为说明：`200 OK`，返回 `{ models: DiscoveredModel[] }`，每项含 `id`（string）、可选 `name`（string）及可选 `maxOutputTokens`（正整数，优先取 Gemini 返回的 `outputTokenLimit`，否则尝试匹配 Pi 内置目录）；结果不自动写入本地配置。

远端发现按协议调用：OpenAI 兼容服务使用 `<baseUrl>/models` 和 Bearer 鉴权；Anthropic 使用 `<baseUrl>/v1/models?limit=1000`、`x-api-key` 与 `anthropic-version: 2023-06-01`。返回的 `name` 统一从模型 ID 自动生成：按 `-` 分词并用空格连接，各段首字母大写、保留小数点（如 `deepseek-v4.1-flash` → `Deepseek V4.1 Flash`）。Anthropic 只读取首批最多 1000 项，不自动翻页；可手工添加未返回的模型。发现结果不自动写入本地配置。

Gemini 模型发现使用 `<baseUrl>/models?pageSize=1000` 和 `x-goog-api-key` 鉴权，读取响应的 `models` 数组，只保留 `supportedGenerationMethods` 包含 `generateContent` 的项；将 `name` 去掉 `models/` 前缀作为模型 ID，再按上述规则生成显示名称。只读取首批最多 1000 项，不自动翻页，可手工添加未返回的模型。Gemini 使用 Developer API Key，不包含 Vertex AI 认证。

更新时 `apiKey` 省略表示保持不变，字符串表示替换，`null` 表示删除。

## Model

### 创建模型

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers/:providerId/models` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 201 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `providerId` | `string` | 是 | 路由目标标识 |
| body | `id` | `string` | 是 | 稳定唯一标识 |
| body | `name` | `string` | 是 | 显示名称或资源名称 |
| body | `enabled` | `boolean` | 否 | 是否启用 |
| body | `capabilities` | `ModelCapability[]` | 否 | 能力或入口权限，具体值见类型列 |
| body | `contextWindow` | `number` | 否 | 本地上下文上限；省略时不限制、不自动压缩 |
| body | `maxOutputTokens` | `number` | 是 | 单次模型响应的最大输出 Token 上限，必须为正整数 |
| body | `thinkingLevels` | `("off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max")[]` | 否 | 可选择的 Pi 思考等级；空数组禁用思考控制。 |
| body | `thinkingMode` | `ThinkingMode` | 否 | 仅 Claude 原生协议支持；省略时尝试读取内置目录。 |
| body | `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | 否 | 新任务未显式选择时使用的等级。 |
| body | `reasoningSummary` | `"off" \| "auto"` | 否 | 仅 openai-responses 协议支持；省略按关闭处理，请求不携带 reasoning.summary。 |
| body | `strictTools` | `boolean` | 否 | 仅 google-generative-ai / openai-responses / openai-chat-completions 支持；省略沿用 Pi 默认。 |
| body | `promptCacheKeyMode` | `"auto" \| "enabled" \| "disabled"` | 否 | 仅 openai-responses / openai-chat-completions 支持；省略沿用 Pi 默认。 |

完整请求结构：[CreateModelConfigInput](./schemas.md#createmodelconfiginput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.model` | `ModelConfigView` | 是 | 新建模型 [ModelConfigView](./schemas.md#modelconfigview) |

data / 行为说明：`201 Created`，返回 `{ model: ModelConfigView }`，包含持久化后的有效模型配置。

请求示例：
```json
{
  "id": "gpt-5",
  "name": "GPT 5",
  "enabled": true,
  "capabilities": ["reasoning", "tools"],
  "contextWindow": 400000,
  "maxOutputTokens": 128000,
  "thinkingLevels": ["off", "low", "medium", "high"],
  "defaultThinkingLevel": "medium"
}
```

`id` 是 Provider 内唯一且发送给供应商的实际模型 ID，创建后不可原地修改。Agent 使用的复合模型 ID 为 `providerId/modelId`。

`capabilities` 支持 `vision`、`tools` 及由思考等级派生的 `reasoning`，不接受已移除的 `custom` 标签。

`thinkingLevels` 可选且不可重复，支持 `off/minimal/low/medium/high/xhigh/max`，空数组关闭思考。省略时从 Pi 内置目录按协议和模型 ID 填充；未知模型可手工配置，`reasoning` 标签由有效等级派生，不再独立选择。`defaultThinkingLevel` 必须是有效可选等级；省略时优先 `medium`，否则使用第一档。模型更新请求中 `defaultThinkingLevel: null` 清除显式默认值并重新取默认；修改等级时须同步调整不再有效的默认值。

`thinkingMode` 仅 Anthropic 原生协议支持，取值 `adaptive` 或 `budget`；可识别模型自动填充，未知 Claude 模型在表单启用思考时须手动选择。Pi 内置目录仅用于自动填充默认值，不再限制手工配置 `xhigh/max`。模型更新请求中 `thinkingMode: null` 清除覆盖并重新读取目录模式。思考模式通过 Pi `compat.forceAdaptiveThinking` 生效，参与模型配置指纹。

`reasoningSummary` 仅 `openai-responses` 协议支持，取值 `off` 或 `auto`：省略或 `off` 时请求体不带 `reasoning.summary`，供应商不返回推理摘要；`auto` 沿用 Pi 现有行为请求摘要。其他协议声明该字段会以 `SETTINGS_INVALID` 拒绝。模型更新请求中 `reasoningSummary: null` 清除显式值并回到默认关闭；显式声明时参与模型配置指纹。

`strictTools` 仅 `google-generative-ai`、`openai-responses` 与 `openai-chat-completions` 协议支持（布尔值），映射到 Pi `compat.supportsStrictMode`；`promptCacheKeyMode` 仅 `openai-responses` 与 `openai-chat-completions` 协议支持（`"auto" | "enabled" | "disabled"`），映射到 Pi `compat.promptCacheKeyMode`。二者省略时沿用 Pi 默认判断且不改变存量配置指纹，更新请求传 `null` 清除显式覆盖；不支持的协议声明上述字段以 `SETTINGS_INVALID` 拒绝。

默认值接口返回 `{ recognized, thinkingLevels, defaultThinkingLevel, thinkingMode?, maxOutputTokens? }`；未知模型 `recognized: false`、`thinkingLevels: []`、`defaultThinkingLevel: "off"`，不猜测模式或输出上限。Provider 查询返回补齐后的有效思考配置与 `maxOutputTokens`（存量 `keiko.json` 缺失时默认补齐为 `128000`）；新增和更新模型时把有效配置保存到普通设置。

### 更新模型

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers/:providerId/models/:modelId` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `providerId` | `string` | 是 | 路由目标标识 |
| path | `modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID |
| body | `name` | `string` | 否 | 显示名称或资源名称 |
| body | `enabled` | `boolean` | 否 | 是否启用 |
| body | `capabilities` | `ModelCapability[]` | 否 | 能力或入口权限，具体值见类型列 |
| body | `contextWindow` | `number \| null` | 否 | 正整数设置上下文上限；null 清除上限并关闭自动压缩，省略保持原值 |
| body | `maxOutputTokens` | `number` | 否 | 正整数更新单次响应最大输出 Token 上限；省略保持原值，不支持 null |
| body | `thinkingLevels` | `("off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max")[]` | 否 | 允许选择的思考等级；空数组关闭思考 |
| body | `thinkingMode` | `ThinkingMode \| null` | 否 | Anthropic 原生思考模式 adaptive/budget |
| body | `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| null` | 否 | null 清除默认等级。 |
| body | `reasoningSummary` | `"off" \| "auto" \| null` | 否 | 仅 openai-responses 协议支持；null 清除显式值并回到默认关闭 |
| body | `strictTools` | `boolean \| null` | 否 | 仅 google-generative-ai / openai-responses / openai-chat-completions 支持；null 清除显式覆盖 |
| body | `promptCacheKeyMode` | `"auto" \| "enabled" \| "disabled" \| null` | 否 | 仅 openai-responses / openai-chat-completions 支持；null 清除显式覆盖 |

完整请求结构：[UpdateModelConfigInput](./schemas.md#updatemodelconfiginput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.model` | `ModelConfigView` | 是 | 更新后的模型 [ModelConfigView](./schemas.md#modelconfigview) |

data / 行为说明：`200 OK`，返回 `{ model: ModelConfigView }`。

### 删除模型

| 项目 | 内容 |
| --- | --- |
| path | `/v1/model-providers/:providerId/models/:modelId` |
| method | `DELETE` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `providerId` | `string` | 是 | 路由目标标识 |
| path | `modelId` | `string` | 是 | 模型 ID；Agent/Run 使用 providerId/modelId 复合 ID |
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

data / 行为说明：`200 OK`，data 为 null。当前 Agent 正在引用时返回 `409 MODEL_IN_USE`。

### 分配模型给 Agent

使用 [Agent 模型分配接口](./agents.md#4-分配模型)。后续新 Run 使用新绑定；由宿主 `AppConfig` 显式注入的绑定返回 `409 MODEL_BINDING_MANAGED_EXTERNALLY`。

## 错误

| 状态 | 错误码 | 说明 |
| --- | --- | --- |
| `404` | `MODEL_PROVIDER_NOT_FOUND` / `MODEL_NOT_FOUND` | 资源不存在 |
| `409` | `MODEL_PROVIDER_CONFLICT` / `MODEL_ID_CONFLICT` | 稳定标识重复 |
| `409` | `MODEL_IN_USE` | 当前 Agent 正在引用目标模型 |
| `409` | `MODEL_BINDING_MANAGED_EXTERNALLY` | Agent 模型由宿主启动参数托管，不能在线覆盖 |
| `502` | `MODEL_PROVIDER_REQUEST_FAILED` | 远端模型发现请求失败 |

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50801 | 404 | `MODEL_PROVIDER_NOT_FOUND` | 模型供应商不存在 |
| 50802 | 404 | `MODEL_NOT_FOUND` | 模型不存在或未启用 |
| 50803 | 409 | `MODEL_PROVIDER_CONFLICT` | 模型供应商标识重复 |
| 50804 | 409 | `MODEL_ID_CONFLICT` | 模型标识重复 |
| 50805 | 409 | `MODEL_IN_USE` | 模型仍被 Agent 引用 |
| 50806 | 409 | `MODEL_BINDING_MANAGED_EXTERNALLY` | Agent 模型绑定由宿主管理 |
| 50807 | 502 | `MODEL_PROVIDER_REQUEST_FAILED` | 远端模型发现失败 |
