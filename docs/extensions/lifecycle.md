# 生命周期、上下文与资源

扩展按 `keiko.activationEvents` 触发，宿主调用入口导出的 `activate(ctx)`。Host 入口 `exports["."]` 接收 `HostExtensionContext`，Client 入口 `exports["./client"]` 接收 `ClientExtensionContext`。共享代码可以用 `ctx.runtime` 区分两个运行域。

## 激活事件

在 `package.json` 的 `keiko` 对象中按域声明事件。下面的写法让 Host 等待首次命令请求，同时推迟 Client 设置区的加载。

```json
{
  "activationEvents": {
    "host": [],
    "client": ["onView:settings.section"]
  }
}
```

| 事件 | 触发时机 |
| --- | --- |
| `onStartupFinished` | Host 在 Gateway 就绪或重启应用配置后触发。Client 在认证、内置工作台和目录就绪后触发。某域省略时默认使用该事件。 |
| `onCommand:<id>` | 调用者使用同摘要 Host 的代际身份提交有效请求时触发。局部 ID 来自 `contributes.commands`。 |
| `onView:settings.section` | 当前认证文档首次打开「扩展中心」时触发。 |
| `onView:sidebar.right.tab` | 当前认证文档首次展开右侧栏时触发，登记视图后显示可打开的标签。 |

Host 从静态命令和工具声明推断触发条件。工具目录对所有 Agent 自动可见，不单独声明工具事件。仅发现工具不激活或占用实例；通过参数检查后、审批前取得目标扩展的引用，获准后才触发按需激活。引用保持到执行器及在途工作退出。`host: []` 适合按静态贡献或必需服务依赖启动的宿主。只有动态贡献的扩展可以在启动时加载，或作为同域必需服务的提供方激活。必需服务会在消费者之前加载。事件的作用域以已应用的候选为准，同一候选的并发触发共用一次激活。

## 注册与调用

| 能力 | Host | Client |
| --- | --- | --- |
| 普通配置、日志、取消和订阅 | 本次 Host 激活的快照与资源 | 本次文档激活的快照与资源 |
| 命令 | `ctx.commands.register`、`ctx.commands.execute` | `ctx.commands.execute` 调用同包、同摘要的 Host |
| [模型工具](./api/contributions.md#host-模型工具) | `ctx.tools.register` 绑定本包声明的 `execute` | 不可注册或直接调用 |
| 业务 API、私有数据与密钥 | `ctx.api`、`ctx.dataDirectory`、`ctx.secrets` | 通过本包 Host 的命令使用受管业务能力 |
| UI | 由同包 Client 注册 | `ctx.ui.registerView`、`ctx.ui.registerAction` |

在 `activate` 内完成贡献和服务注册。Host 可以用 `ctx.api` 执行已获批准的普通只读查询，查询受激活时限约束。写操作、流式订阅和命令调用在激活完成后开始。宿主核验静态声明和处理器，再公布贡献。活动期的 Host 贡献目录固定到本次激活。

`ctx.configuration` 是本次激活的不可变普通配置。`ctx.signal` 随实例取消，处理器的 `call.signal` 还随单次请求取消。Client 组件用 React effect 绑定渲染期请求，在 effect 清理时取消请求。关闭视图后，已激活的扩展实例可在同一认证文档内复用。

## 退场与清理

将定时器、监听器和连接的 `Disposable` 加入 `ctx.subscriptions`。宿主先撤回贡献并关闭调用准入，取消实例信号，等待在途工作及订阅退出。成功激活的实例随后执行可选的 `deactivate()`，宿主逆序释放登记资源，再释放分域服务和模块绑定。激活失败时释放已登记的资源。Client 清理超时会隔离该文档中的扩展，Host 进程由监督器收口。

取消结束调用者的等待。已分发的写入可能仍在执行，可以用 `operationId` 或 `callId` 核对结果。旧门面返回 `EXTENSION_ACTIVATION_STALE`。

## 分域服务

在 `keiko.services.host` 或 `keiko.services.client` 声明 `requires` 和 `provides`。服务 ID 采用稳定的小写标识，例如 `example.badges`。`provides` 填精确版本，`requires` 填 SemVer 范围。宿主预检重复提供、缺失、版本不匹配和必需依赖环。

提供方在 `activate` 中调用 `ctx.services.provide(id, service)`。消费者用 `require<T>(id)` 同步读取已激活的必需服务，用 `get<T>(id)` 读取当前可用的可选服务。服务在同一运行域内共享。跨域调用走本包的 Host 命令或 RPC。退场按必需依赖顺序先释放消费者。

## 配置与更新

Host 可导出 `configure(input, ctx)`，将一次性输入幂等保存到本扩展的密钥存储。该钩子在独立作用域内接收身份、私有目录、密钥、信号、日志和资源登记。管理端先保存普通配置及非敏感修订，再等待 `configure` 退出。

保存 Client 设置后，目录自动同步。Host 通过「重启扩展」应用配置。启动型候选在本轮激活，按需候选可以显示为「待触发」。切换前等待在途调用实际退出并核对 Run 工具引用。已记录的未知结果供核对原调用。[配置参考](../configuration.md#extension-配置)
