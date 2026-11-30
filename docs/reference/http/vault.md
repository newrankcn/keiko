# 实例级密码保险库接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。Gateway 声明 `secret-vault` 能力，所有接口使用 Bearer Token 鉴权。

保险库按 Keiko 实例共享，不按 Agent 隔离。HTTP 只管理初始化、解锁、锁定和口令，并读取非敏感元数据；不提供记录新增、修改、删除或明文读取接口。记录 CRUD 由本地任务中的 `vault_search`、`vault_get`、`vault_create`、`vault_update`、`vault_delete` 完成，写操作必须逐次人工审批。仅 MCP 工具可通过 `secretBindings` 引用记录，秘密只在批准后由 Gateway 注入，审批安全输入见 [Approval 接口](./approvals.md)。

秘密绑定采用显式准入：原生及宿主工具（包括 `grep`、计划、记忆、档案、文件写入和 Shell）不开放绑定参数，执行入口也会在解密前以 `SECRET_BINDING_FORBIDDEN` 拒绝绕过声明的调用。此前尚未执行的 `grep` 绑定调用同样拒绝，避免把明文放入子进程命令行参数、普通文件或截断后的输出。

MCP 文本、结构化结果和异常均在首次截断前按完整秘密、各个非空行及其 JSON 转义形式脱敏。共享实现同时检查原文和单层 JSON 字符转义的解码视图，识别 `\/`、`\uXXXX`（含十六进制大小写、代理对）和混合转义；无需整体解析成 JSON，无效转义保留原文。所有命中映射回原始文本中的完整区间，合并交叉重叠、自重叠和相邻区间后一次替换，未命中的内容保持原样。当前 stdio 依赖只提供逐块解码后的 stderr：有连接凭据时从建立连接起屏蔽诊断，携带秘密绑定时在分发前永久屏蔽该连接诊断；调用结束、逻辑关闭和关闭失败均不会恢复 stderr 输出，从而避免 UTF-8 拆块或重叠秘密泄露片段。

MCP 结果中的所有文本块（包括 `structuredContent` 的文本投影）在首次截断前检查三种视图：按原始顺序拼接的原文、拼接后整体单层 JSON 解码的文本，以及各块独立单层 JSON 解码后再拼接的文本。最后一种视图保留各块独立的转义语义，同时识别分散在多块中的秘密，拼接后不再二次解码；整体解码视图继续覆盖转义序列本身跨块的情况。图片及其占位符不构成联合匹配的边界。各视图命中换算为联合原文的偏移，统一合并后再映射回各文本块，每个被覆盖的非空片段分别替换为脱敏标记，避免先替换破坏交叉命中；保留未命中文本和内容顺序，持久化结果正文与模型内容使用同一份脱敏片段。

携带秘密绑定的调用会退役当前连接，stdio 和 Streamable HTTP 均在调用结束时关闭；HTTP 的本地会话身份不再复用，并尽力发送 DELETE 终止远端会话。后续调用建立新连接和新 MCP 会话，避免其他调用或 Keiko 会话继承已注入秘密的远端会话状态。成功、工具报错和取消均执行清理；本地关闭失败时保持退役且不可复用，重试关闭成功前不放行后续调用。

保险库写审批完整展示目标记录、轮换标志和拟修改的元数据；秘密绑定审批保留完整脱敏参数，并单独展示秘密引用。旧的截断或缺少目标的审批禁止批准及恢复执行。渠道来源的秘密调用须在 Keiko Web 控制台查看完整参数后批准，企业微信仅提供拒绝与控制台引导。具体格式见 [Approval 接口](./approvals.md)。

## 1. 公共响应对象

五个接口成功均返回 HTTP 200 和 `{ code: 0, data: { vault: VaultView }, msg: "success" }`。

| 响应字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data.vault` | `VaultView` | 是 | 当前实例保险库状态与记录元数据 |
| `data.vault.initialized` | boolean | 是 | 是否已存在保险库根配置 |
| `data.vault.unlocked` | boolean | 是 | UVK 是否已载入当前 Gateway 进程内存 |
| `data.vault.items` | `VaultItemMetadata[]` | 是 | 按名称、记录 ID 排序的元数据列表，锁定时仍可读取 |

`VaultItemMetadata`：

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `itemId` | string | 是 | 宿主生成的实例内唯一 `vault_<UUID>`，供模型工具与 `secretBindings` 引用 |
| `name` | string | 是 | 模型生成的非空名称，最长 128 个字符；去除首尾空白后在实例内唯一，区分大小写 |
| `description` | string | 否 | 模型生成的用途说明，最长 1000 个字符；空白说明省略 |
| `createdAt` | string | 是 | 创建时间，ISO 8601 UTC |
| `updatedAt` | string | 是 | 最近一次元数据修改或秘密轮换时间，ISO 8601 UTC |

响应不包含口令、秘密值、密文、DEK、UVK 或包装密钥。初始化只创建根配置，不自动解锁；解锁和锁定不改变记录。

`vault_create` 和 `vault_update` 的重名写入由数据库唯一索引拒绝，工具结果返回 `VAULT_NAME_CONFLICT`；原记录的元数据和秘密密文保持不变。名称唯一索引由增量迁移 `0002_short_mercury.sql` 建立，数据库兼容边界详见[数据库模式](../../database-schema.md#vault_items)。

```json
{
  "code": 0,
  "data": {
    "vault": {
      "initialized": true,
      "unlocked": false,
      "items": [
        {
          "itemId": "vault_a1b2c3d4-1234-4567-8abc-0123456789ab",
          "name": "示例服务凭据",
          "description": "用于任务中调用示例服务",
          "createdAt": "2026-11-16T01:00:00.000Z",
          "updatedAt": "2026-11-16T01:00:00.000Z"
        }
      ]
    }
  },
  "msg": "success"
}
```

## 2. 查询保险库状态

| 项目 | 内容 |
| --- | --- |
| path | `/v1/vault` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 无路径、查询或请求体参数 |
| response body | `{ code: 0, data: { vault: VaultView }, msg: "success" }`；字段见第 1 节 |

未初始化时返回 `initialized: false`、`unlocked: false`，不创建配置文件。

## 3. 初始化保险库

| 项目 | 内容 |
| --- | --- |
| path | `/v1/vault/initialize` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | `Content-Type: application/json`；正文见下表 |
| response body | `{ code: 0, data: { vault: VaultView }, msg: "success" }`；字段见第 1 节 |

| 位置 | 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- | --- |
| body | `password` | string | 是 | 新保险库口令，1–1024 个字符；无法找回 |

首次初始化生成随机 UVK 和盐，只在 `<dataRoot>/config/vault.json` 保存 `kdfSalt` 与 `wrappedUvk`。口令及派生 KEK 不持久化。已有配置返回 `409 VAULT_ALREADY_INITIALIZED`，不会覆盖原配置。

## 4. 解锁保险库

| 项目 | 内容 |
| --- | --- |
| path | `/v1/vault/unlock` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | `Content-Type: application/json`；正文见下表 |
| response body | `{ code: 0, data: { vault: VaultView }, msg: "success" }`；字段见第 1 节 |

| 位置 | 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- | --- |
| body | `password` | string | 是 | 当前保险库口令，1–1024 个字符 |

口令通过 Argon2id 派生 KEK 并解开 UVK，UVK 只保留在内存。口令错误或无法认证包装数据返回 `403 VAULT_UNLOCK_FAILED`，不覆盖原有解锁状态。

## 5. 锁定保险库

| 项目 | 内容 |
| --- | --- |
| path | `/v1/vault/lock` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 无请求体 |
| response body | `{ code: 0, data: { vault: VaultView }, msg: "success" }`；字段见第 1 节 |

尽力覆写并移除内存 UVK，同时丢弃尚未消费的审批安全输入。锁定不删除配置或记录，也不隐藏元数据。

## 6. 修改保险库口令

| 项目 | 内容 |
| --- | --- |
| path | `/v1/vault/password` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | `Content-Type: application/json`；正文见下表 |
| response body | `{ code: 0, data: { vault: VaultView }, msg: "success" }`；字段见第 1 节 |

| 位置 | 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- | --- |
| body | `currentPassword` | string | 是 | 当前保险库口令，1–1024 个字符 |
| body | `newPassword` | string | 是 | 新保险库口令，1–1024 个字符 |

必须先解锁。服务验证当前口令后生成新盐和 KEK，只重新包装同一个 UVK；已有记录的 DEK 与秘密密文不变。当前口令错误返回 `403 VAULT_UNLOCK_FAILED`，锁定返回 `409 VAULT_LOCKED`。

## 7. 错误与安全边界

| code | HTTP | 内部标识 | 触发条件 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求体或口令字段类型不合法 |
| 52001 | 503 | `VAULT_UNAVAILABLE` | 配置读写失败、配置损坏或密文无法使用 |
| 52002 | 409 | `VAULT_LOCKED` | 修改口令等操作需要已解锁的保险库 |
| 52003 | 403 | `VAULT_UNLOCK_FAILED` | 口令不正确或包装 UVK 认证失败 |
| 52004 | 409 | `VAULT_ALREADY_INITIALIZED` | 重复初始化 |
| 52005 | 409 | `VAULT_NOT_INITIALIZED` | 尚未初始化就请求解锁或使用秘密 |
| 52007 | 400 | `VAULT_SECRET_INPUT_REQUIRED` | 必需口令为空或超过长度限制 |
| 52008 | 409 | `VAULT_NAME_CONFLICT` | 创建或重命名保险库记录时名称已被其他记录占用；工具调用使用该字符串错误码 |

口令请求和响应不得写入应用日志、Trace 或错误详情。客户端应在请求结束及输入框卸载后清空口令；忘记口令没有恢复入口，不能通过数据库密文或包装密钥还原秘密。
