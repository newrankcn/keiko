# 认证、用户与角色权限管理 API

面向团队共享部署的内置用户认证（标准 HS256 JWT）与自定义角色权限管理接口。所有业务接口统一沿用 `Authorization: Bearer <token>` 请求头与 `{ code, data, msg }` 响应包络。

## 1. 认证接口（`/v1/auth/*`）

| 方法与路径 | 访问级别 | 说明 |
| --- | --- | --- |
| `GET /v1/auth/mode` | 公开免鉴权 | 返回 `{ initialized, allowGatewayTokenWebLogin, instanceId }` |
| `POST /v1/auth/login` | 公开免鉴权 | 使用 `{ username, password }`（仅支持用户名，服务端忽略大小写匹配）登录，返回 `{ token, expiresAt, principal }` |
| `POST /v1/auth/bootstrap` | 仅未初始化时公开 | 仅在尚未创建任何用户时初始化首个 `admin` 账号（`{ username, nickname, password }`，用户 ID 由系统自动生成 `usr_<12位小写字母数字>`）并返回新管理员 JWT |
| `GET /v1/auth/me` | 已认证用户 | 返回当前主体身份、角色列表与实时有效权限点集合 `{ principal }` |
| `POST /v1/auth/logout` | 已认证用户 | 退出登录；可选请求体 `{ revokeAll: true }` 递增 `users.token_version` 使该用户全部设备旧 JWT 失效 |
| `POST /v1/auth/password` | 已认证真实用户 | 校验 `{ currentPassword, newPassword }`，更新密码并递增 `token_version`，返回刷新后的 `{ token, expiresAt }` |
| `POST /v1/auth/session/renew` | 已认证真实用户 | 校验当前未过期 JWT、用户启用状态与 `token_version` 后，按当前 `sessionTtlHours` 返回新 `{ token, expiresAt }`；不递增 `token_version`，Gateway Token 不参与续期 |
| `POST /v1/auth/gateway-token-web-login/disable` | 需 `system:manage` | 单向在线关闭 Web 端应急 Gateway Token 登录入口（前提：已完成初始化且至少存在一名活跃 `admin`），先原子写入 `keiko.json` 的 `gateway.auth.allowGatewayTokenWebLogin: false` 再立即生效，返回最新 `AuthModeResponse`。该配置默认即为 `false`，不提供在线开启接口；应急恢复需在宿主机显式修改 `keiko.json` 为 `true` 并重启 Gateway（恢复后在线关闭或删除该字段重启即可回到默认关闭） |

### 首个管理员初始化

首个管理员初始化无需 Token、Origin 或网络来源限制，远程或反向代理访问也可直接提交 `{ username, nickname, password }`。若请求附带 `Authorization: Bearer ...`，仍须通过正常鉴权；无效 Token 不会被忽略。

初始化成功返回 `201` 和新管理员登录凭据。创建任何用户后，后续建号请求收到 `409 AUTH_ALREADY_INITIALIZED`，其他业务接口仍要求正常认证。该接口允许能访问 Gateway 的任意客户端尝试创建首个管理员，不对未初始化实例实施 Token／来源校验或抢注防护。

### 登录态持久化、重启稳定性与多实例隔离

- **重启 Gateway 免重登**：JWT 签名密钥由实例持久化的 `gateway-token` 与 `gateway-identity.json`（`instanceId`）确定性派生，用户状态与 `token_version` 持久化在 SQLite `global.db`。只要同一数据目录的 Gateway 重启时未轮换 `gateway-token`、且用户未被改密/禁用/吊销，有效期内既有 JWT 持续有效；若页面恰巧在 Gateway 重启瞬断期间打开或刷新，前端会保留本地凭据并自动退避重连恢复。
- **跨浏览器持久化与多实例隔离**：Web 端启动先通过免鉴权 `GET /v1/auth/mode` 获取当前实例 `instanceId`，再从 `localStorage` 的 `keiko.auth:<instanceId>` 独立读取该实例凭据（以账号密码 JWT 为主，亦支持显式开启应急开关时的 `gateway-token`），关闭浏览器重开及多实例并行访问均互不干扰。当实例未初始化或未开启 Web 端应急 Token 登录（默认 `allowGatewayTokenWebLogin: false`）时，前端会自动移除本地残留的 `gateway-token` 而不影响账号密码 JWT。
- **活跃会话自动续期与失败恢复**：账号登录页面在凭据到期前 `min(剩余有效期 / 2, 24 小时)` 自动调用 `POST /v1/auth/session/renew`，成功后续签凭据按实例写回本地并广播同实例其他标签页同步，同时重连事件流；已过期 JWT 不能续期。页面持续活跃时不会因固定 `sessionTtlHours` 到期突然回到登录页，关闭页面或休眠超过有效期后仍需重新登录。HTTP 401 或事件流 `4001` 触发认证恢复：先同步本地最新凭据并调用 `GET /v1/auth/me` 验证，确认失效后才以失败 Token 做 CAS 清理并回到登录页，避免旧请求误删其他标签页刚写入的新凭据。

### 登录防爆破限流与反向代理部署说明

`POST /v1/auth/login` 内置进程内存滑动窗口限流（窗口 15 分钟，未锁定/已锁定双表分离防桶洪泛淘汰，重启后重置），命中后返回 HTTP `429`（业务码 `52304` `AUTH_RATE_LIMITED`）：

- **单 IP + 单账号维度（默认 10 次 / 15 分钟）**：限流键为 `<remoteAddress>:user:<userId>`（不存在账号为 `<remoteAddress>:raw:<username>`）。同一来源 IP 下，已存在账号无论大小写或后续修改用户名均归一至稳定 `userId` 计数键，登录成功后清零。按「来源 IP + 账号」组合限流可防止外部攻击者从其他 IP 恶意锁死合法用户的账号，但这也意味着轮换多个 IP 的分布式撞库对同一账号在每个 IP 下仍各有 10 次尝试机会（不设全局单账号锁定上限）。
- **单 IP 聚合维度（默认 30 次 / 15 分钟）**：同一来源 IP 对任意账号（含不存在账号）累计失败 30 次后锁定该 IP 15 分钟，用于抑制单源密码喷洒。
- **反向代理部署限制**：Gateway 直接读取底层 TCP 连接的 `socket.remoteAddress`，**不会解析或信任 `X-Forwarded-For` / `Forwarded` 等转发头**（防止无代理或代理配置不当时客户端伪造来源 IP 绕过限流）。因此，若团队共享部署将 Gateway 置于 Nginx、Caddy、云负载均衡等反向代理之后，所有经代理转发的登录请求在 Gateway 侧都会共享同一个代理 IP：
  - 任意外部攻击或团队成员累计 30 次密码错误，会触发该代理 IP 的 15 分钟聚合锁定，**导致所有经该代理访问的用户在 15 分钟内均无法登录**；
  - 同一代理 IP 下针对同一账号的 10 次失败计数也会跨用户共享。
  - **部署建议**：经反向代理对外或向多用户团队暴露时，务必在反向代理 / WAF 层按真实客户端 IP 对 `POST /v1/auth/login` 单独实施速率限制与异常封禁，避免暴力尝试穿透至 Gateway 触发共享代理 IP 锁定。

## 2. 用户、角色与权限目录接口（`/v1/users`、`/v1/roles`、`/v1/permissions`）

用户管理接口要求 **`user:manage`** 权限，角色与权限目录接口要求 **`role:manage`** 权限（其中 `GET /v1/roles` 同时允许具备 `user:manage` 的主体调用，用于用户分配角色；内置 `admin` 角色自动拥有全部权限）；用户与角色的更新/删除支持 `If-Match` 乐观锁校验。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /v1/permissions` | 返回 2 大分组与 21 项原子权限点定义目录（需 `role:manage`） |
| `GET /v1/roles` | 列出全部角色及绑定人数，`admin` 置顶（需 `role:manage` 或 `user:manage`） |
| `GET /v1/roles/:roleId` | 查询单个角色详情并设置 `ETag`（需 `role:manage`） |
| `POST /v1/roles` | 创建自定义角色（`{ id?, name, description?, permissions }`，需 `role:manage`） |
| `PUT /v1/roles/:roleId` | 更新角色名称、说明或权限，`admin` 禁止修改权限集（需 `role:manage`） |
| `DELETE /v1/roles/:roleId` | 删除未被任何用户绑定的自定义角色，`admin` 不可删除（需 `role:manage`） |
| `GET /v1/users` | 列出全部内置用户及角色摘要（需 `user:manage`） |
| `GET /v1/users/:userId` | 查询单个用户详情并设置 `ETag`（需 `user:manage`） |
| `POST /v1/users` | 创建用户（`{ username, nickname, password, roleIds, status? }`，需 `user:manage`）；用户 ID 由系统自动生成（`usr_` + 12 位小写字母数字）；`username` 仅允许 2–32 位小写字母或数字且全局唯一（禁用保留字 `system`）；`nickname` 为 1–32 字符（按字素簇计，支持 Emoji，禁止控制字符、`<` `>` 及连续多空格） |
| `PATCH /v1/users/:userId` | 更新 `username`、`nickname`、`status` 或 `roleIds`（需 `user:manage`；保护最后一位活跃 `admin`；禁用账号同步递增 `token_version`） |
| `POST /v1/users/:userId/reset-password` | 重置用户密码并立即作废其全部旧 JWT（需 `user:manage`） |
| `POST /v1/users/:userId/revoke-sessions` | 递增 `token_version` 强制下线该用户全部设备（需 `user:manage`） |
| `DELETE /v1/users/:userId` | 删除用户，保护最后一位活跃 `admin`（需 `user:manage`） |

## 3. 原子权限点目录（21 项）

所有已认证用户默认具备工作台基础只读浏览能力（查看会话、对话、项目、工作树、Git 差异、智能体、技能与普通提供商的脱敏模型列表）；以下权限控制写操作、敏感读取与后台管理边界：

- **工作台操作（11 项）**：`chat:write`、`chat:approve`、`chat:full_access`（高危）、`channel:reply`、`project:write`、`file_manager:read`（高危）、`file_manager:write`（高危，包含上传与按版本覆盖文件）、`git:write`、`browser:view`、`browser:operate`（高危）、`automation:manage`（自动化规则管理，默认授予管理员，不开放给扩展）
- **设置与系统管理（10 项）**：`agent:manage`、`provider:manage`（含查看明文 `apiKey`）、`mcp:manage`、`channel:manage`、`memory:manage`、`extension:manage`（高危）、`vault:manage`（高危）、`system:manage`（高危）、`user:manage`（高危）、`role:manage`（高危）

普通聊天的 HTTP 入口依旧要求 `chat:write`。会话未覆盖访问模式时，执行按智能体默认值，包括 Full，不另查 `chat:full_access`。有聊天权限的用户因此可以让配置为 Full 的智能体执行免审批操作；只应在聊天使用者均受信任时配置 Full。主动把会话设为 Full、更新时应用 Full 默认值，以及操作显式 Full 会话以发起或接续执行，仍需要 `chat:full_access`。账号直接访问宿主资源、工具审批和扩展的权限检查不因此放宽。

[Orca Token Plan](./model-providers.md#orca-token-plan) 复用两个权限：`provider:manage` 管理本实例的授权、换号、解除授权和额度查询，但不能查看 Orca Token；`chat:write` 读取本地套餐选模目录，并可在交互会话中消耗授权人的个人积分，不授予查看余额或刷新目录的权限。只有一次性的 `GET /v1/orca-token-plan/oauth/callback` 公开，不能单独换码；完成或取消流程须复核发起登录、管理权限及原窗口证明。

`automation:manage` 仅对真实登录用户（`principal.kind === 'user'`）有效；应急 `gateway-token` 调用自动化接口统一返回 `403 AUTOMATION_REAL_USER_REQUIRED`。创建、编辑、启用与立即运行自动化同时要求 `chat:write`；当目标智能体处于免审批 `full` 模式时，派发与恢复均实时校验创建者的 `chat:full_access` 权限。

`channel:reply` 和 `chat:write` 共同授权查看同步目标及将本轮回答同步到当前会话的一个渠道对端。管理员默认拥有，普通成员需要单独授予。该权限独立于 `channel:manage`，仅供 HTTP 入口使用。实际投递前重新验证操作者权限。

托管浏览器启用后，观看状态、标签和画面须有 `browser:view`；启停、接管与操作须同时有 `browser:view` 和 `browser:operate`。观看者可能看到共享 Profile 中已登录的页面。两项权限均不加入普通角色默认权限，不回填存量角色，也不开放给扩展。
