# Approval 人工审批接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

Keiko 采用人在回路（Human-in-the-loop）安全机制。当工具执行策略判定为 `ask` 时，Run 自动挂起并生成审批记录。操作者通过本接口对具体的工具调用提交授权或拒绝指令。

---

## 1. 提交审批决策 (Resolve Approval)

对处于 `pending` 状态的人工审批记录提交 `approve`（批准）或 `reject`（拒绝）决定。决定与 `approval.resolved` 事件同事务持久化后，宿主异步唤醒原 Run；批准仅授权关联的这一次工具调用，拒绝以工具失败结果继续原 Run。重复提交相同决定返回原审批记录，不依赖 `Idempotency-Key`；不同决定返回 `409 APPROVAL_CONFLICT`。

Extension 通过 [类型化 API](../../extensions/api/conversations.md) 访问相应业务；权限由 package.json.keiko.permissions 声明并逐次核验，沿用本页的业务修订、生命周期及脱敏规则。

审批状态包括：

| 状态 | 含义 |
| --- | --- |
| `pending` | 等待操作者决策；超过 `expiresAt` 后由服务收口为 `expired`。 |
| `approved` | 已批准，仅对关联 Run 的这一次工具调用有效。 |
| `rejected` | 已拒绝；工具结果以 `TOOL_DENIED` 交给模型，Run 仍可继续。 |
| `expired` | 未决审批超过有效期；工具不会执行，提交决策返回 `409 APPROVAL_EXPIRED`。 |
| `cancelled` | 审批随任务取消；工具不会执行。 |
| `superseded` | 恢复时 Full 取代了未决 Auto 审批；不是人工批准，迟到决策返回 `409 APPROVAL_CONFLICT`。 |

模式切换只取代 `pending` 审批，已拒绝、取消或过期的原调用不因此放行。尚未执行的调用在再次切换到 Auto 后需要审批时，可恢复原 `superseded` 记录并重新发送 `approval.requested`，保持原 ID、参数、授权目标和有效期；过期时收口为 `expired`，不延长授权或重新生成身份。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/approvals/:approvalId/decision` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `approvalId` | `string` | 是 | 路由目标标识 |
| body | `decision` | `"approve" \| "reject"` | 是 | 按字段值指定目标 |
| body | `vault` | `object` | 否 | 仅保险库写工具或带 `secretBindings` 的审批可提交；字段见下表 |
| body | `vault.password` | `string` | 否 | 保险库锁定时的本次解锁口令，1–1024 个字符 |
| body | `vault.value` | `string` | 否 | `vault_create` 或轮换秘密时的新秘密值，非空且 UTF-8 不超过 64 KiB |

`vault` 是随批准提交的一次性安全输入，只在 Gateway 内存中按 `approvalId` 暂存，由对应 Run 和工具调用消费。它不会写入任务消息、问题答案、审批记录、Run 事件或模型上下文，也不会出现在响应中；拒绝、审批过期、恢复失败、恢复结束或显式锁定都会清理。无关审批提交该对象返回 `400 INVALID_ARGUMENTS`。创建或轮换秘密后，后续带 `secretBindings` 的调用只解密已有记录，不要求再次提交 `vault.value`。

带秘密绑定的审批在 `argumentsSummary` 中保存完整展示快照，不受普通审批 500 字符摘要上限影响：第一行为 `secretBindings: ` 加绑定数组 JSON，换行后为完整业务参数对象 JSON，绑定目标替换为 `[SECRET_BINDING]`，参数对象不再包含 `secretBindings` 字段。此内容沿用现有审批记录和 `approval.requested` 事件字段，无需表结构迁移。Web 将业务参数与秘密引用分开展示，长内容可以滚动查看，调用目标和其他业务参数不会被引用列表截掉。

`vault_create`、`vault_update`、`vault_delete` 的 `argumentsSummary` 同样不受 500 字符限制，保存完整业务参数 JSON，不包含通过安全输入提交的口令或秘密值。更新/删除必须展示 `itemId`，轮换必须同时展示 `rotateSecret: true` 及其他拟修改字段。Protocol 的 `parseVaultWriteApprovalSummary` 统一解析这些参数；Web 完整展示并从解析后的布尔字段判断是否需要填写新秘密值。

渠道来源的保险库秘密调用须在 Keiko Web 控制台查看完整参数后批准。企业微信卡片仅展示控制台引导和拒绝按钮；旧卡片的批准回调也会在持久化决策前被拦截，返回渠道内部的 `unavailable` 结果并提示转控制台，不批准、不恢复 Run，未过期审批保持 `pending`。渠道拒绝仍按原流程生效，普通工具审批不受此限制。

客户端应完整展示该快照；秘密绑定可使用 Protocol 的 `parseSecretBindingApprovalSummary` 解析。旧的已截断、损坏或缺少目标的保险库审批（包括只剩 `rotateSecret: true` 的轮换摘要）不能提供完整授权上下文：批准返回 `409 APPROVAL_CONTEXT_CHANGED`（数字码 `50704`），恢复执行也会拒绝，Web 禁用批准按钮，操作者应拒绝该审批并让 Agent 重新发起调用。仍然完整可解析的旧快照可按原审批流程处理。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.approval` | `Approval` | 是 | 原子提交后的审批记录 [Approval](./schemas.md#approval) |

data / 行为说明：`200 OK`，返回 `{ approval: Approval }`：

请求示例：

```json
{
  "decision": "approve"
}
```
  ```json
  {
    "code": 0,
    "data": {
      "approval": {
        "id": "appr_12345",
        "runId": "run_98765432",
        "toolCallId": "call_abc",
        "toolName": "write",
        "toolVersion": "pi-0.85.1",
        "argumentsSummary": "{\"path\":\"config.json\",\"content\":\"...\"}",
        "status": "approved",
        "decision": "approve",
        "createdAt": "2026-09-14T01:06:05.000Z",
        "expiresAt": "2026-09-14T01:16:05.000Z",
        "resolvedAt": "2026-09-14T01:07:00.000Z",
        "authorizationRequest": {
          "mode": "auto",
          "action": "write",
          "targets": [
            "/Users/user/shared/config.json"
          ]
        }
      }
    },
    "msg": "success"
  }
  ```
* **可能错误码**：
  * `400 INVALID_ARGUMENTS`：`decision` 不是 `"approve"` 或 `"reject"`，或 `vault` 的字段、类型、大小、适用审批范围不合法。
  * `404 APPROVAL_NOT_FOUND`：找不到该审批记录。
  * `409 APPROVAL_EXPIRED`：该审批已超过有效时限（默认 10 分钟），任务无法再接受该决断。
  * `409 APPROVAL_CONFLICT`：该审批已有不同决定，或已随 Run 取消、被 Full 模式取代，不接受当前决定。
  * `409 APPROVAL_CONTEXT_CHANGED`：秘密审批参数已截断或损坏，无法核对完整调用，须拒绝并重新发起调用。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50620 | 403 | `TOOL_DENIED` | 工具调用被拒绝 |
| 50701 | 404 | `APPROVAL_NOT_FOUND` | 审批记录不存在 |
| 50702 | 409 | `APPROVAL_EXPIRED` | 审批已过期 |
| 50703 | 409 | `APPROVAL_CONFLICT` | 审批已处理或状态冲突 |
| 50704 | 409 | `APPROVAL_CONTEXT_CHANGED` | 秘密审批缺少完整调用参数 |
