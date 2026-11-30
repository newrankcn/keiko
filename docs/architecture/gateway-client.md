# 内部 HTTP/SSE 客户端边界

本页供 Keiko 维护者查阅。Web 通过 `packages/gateway-client` 调用 Gateway 的 HTTP/SSE 接口。Extension 类型化调用由扩展宿主提供，运行验收待完成。[扩展宿主架构](./agent-service.md#3-组件与依赖)

## 使用方与职责

| 使用方 | 使用方式 | 本期状态 |
| --- | --- | --- |
| apps/web | 通过内部 workspace 客户端访问 Gateway HTTP/SSE | 当前明确的主要使用方 |
| 后续 Desktop | 按需要复用内部客户端连接本地或远程 Gateway | 后续产品范围，不据此发布 SDK |
| 主 CLI | 安装管理、服务探测等请求可按实现需要复用封装 | 随主程序交付，不形成独立 SDK |
| 第三方 Extension | 从 `@keiko/extension-api` 引入类型，在 `activate(ctx)` 中获得运行能力 | 不直接依赖内部客户端 |

HTTP/SSE 客户端是客户端代码，不是新服务。包保持内部 workspace 职责，不纳入公共 SDK 发布清单，不新增独立对外版本承诺，也不要求开发者安装它。

## 两条调用链

```mermaid
flowchart LR
  W[Keiko Web] --> C[内部 HTTP/SSE 客户端]
  C --> H[Gateway HTTP/SSE 适配器]
  H --> S[Keiko 应用服务]
  E[第三方 Extension] --> A[公开 Extension API]
  A --> I[宿主内部 IPC 与权限校验]
  I --> S
```

两条链复用领域类型和应用服务；传输选项、错误适配和内部方法形态可以不同。不能为了接口表面一致增加第二套业务逻辑、让 Web 导入仅在 Extension Host 有效的模块，或把管理 Token 传给后台扩展。

当前 Web 引用入口为 [services/api.ts](../../apps/web/src/services/api.ts)，内部客户端实现为 [gateway-client](../../packages/gateway-client/src/index.ts)。其方法是否整理为资源命名空间属于内部实现选择，不是本期新增的公开 API 契约。

## 传输责任

- 统一构造请求、校验 HTTP 包络、返回 data，并保留稳定业务码与 HTTP 状态。
- 使用显式 baseUrl 和 Token/凭据提供器，凭据不放进 URL；页面鉴权失效后释放请求与业务页面。
- 通过鉴权 fetch 读取 SSE，维护水位、重连、排重和 signal；连接断开不解释为任务已完成或已取消。
- 图片及导出文件保持二进制语义，不把所有内容强制包装为 JSON。
- 不自动重放写请求，不在超时后生成新幂等键；保留可核对的已保存修订或 Job。

## 管理能力

系统设置、主程序更新、Extension 安装/启停/卸载、宿主重启、全局 Trace 查询/清除以及其他已定义业务 Job 的管理，由认证后的 HTTP 管理接口提供给自有 Web 和主 CLI。

这些能力不因 Extension API 模块统一导入而开放给第三方扩展。扩展只得到其方法目录、权限及目标生命周期允许的业务能力；命令/RPC 桥核验本扩展归属和 Schema。

各业务端点、JSON 字段、数字码、SSE 与二进制边界见 [HTTP/SSE 传输参考](../reference/http/README.md)。本期继续保留该参考，不再编写公共客户端 SDK 的平行方法文档。
