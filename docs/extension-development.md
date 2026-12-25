# Keiko 插件开发指南

Keiko 的插件在界面中称为「扩展」。一个扩展是标准 ESM npm 包，可以提供 Host、Client 或两个入口。Host 运行在 Keiko 后台，提供命令、模型工具和后台能力。Client 运行在控制台页面，提供 React 面板和项目菜单动作。

本文对应当前源码中的 Extension API `1.0.0-alpha.1`。公开类型包待发布，宿主安装与运行待验收。以下示例使用 JavaScript，可用 `pnpm pack` 生成本地安装包。

## 第一个插件

创建一个目录，放入以下三个文件。插件在「扩展中心」显示智能体数量。打开扩展中心时加载 Client，面板发起查询时激活同包 Host。

```text
keiko-extension-agent-count/
├── package.json
├── host.js
└── client.js
```

### package.json

`name` 是插件的唯一标识，发布时使用自己的 npm scope。`type` 固定填写 `"module"`，`keiko.manifestVersion` 固定填写 `1`。Host 使用 `exports["."]`，Client 使用 `exports["./client"]`，至少填写一个入口。`engines.keiko` 声明兼容的 Keiko 版本，`keiko.api` 声明所需的公开 API 版本范围。

```json
{
  "name": "@example/keiko-extension-agent-count",
  "version": "1.0.0",
  "description": "在 Keiko 扩展中心显示智能体数量",
  "type": "module",
  "exports": {
    ".": "./host.js",
    "./client": "./client.js"
  },
  "files": ["host.js", "client.js"],
  "engines": {
    "keiko": ">=0.3.5-alpha.1 <0.4.0"
  },
  "keiko": {
    "manifestVersion": 1,
    "api": "^1.0.0-alpha.1",
    "permissions": [],
    "activationEvents": {
      "host": [],
      "client": ["onView:settings.section"]
    },
    "contributes": {
      "commands": [{
        "id": "count-agents",
        "title": "统计智能体"
      }]
    }
  }
}
```

### host.js

Host 在 `activate(ctx)` 中按清单的 ID 注册命令。处理器通过 `ctx.api` 读取智能体列表，并把本次调用的取消信号传给 API。

```js
export function activate(ctx) {
  ctx.subscriptions.push(
    ctx.commands.register('count-agents', async (_input, call) => {
      const { items } = await ctx.api.agents.list({}, { signal: call.signal })
      return { count: items.length }
    }),
  )
}
```

### client.js

Client 注册一个设置区组件。组件通过 `ctx.commands.execute` 调用同一个包的 Host，并在卸载时取消自己的请求。

```js
import { createElement as h, useEffect, useState } from 'react'

function AgentCount({ commands, signal }) {
  const [count, setCount] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const view = new AbortController()
    const requestSignal = AbortSignal.any([signal, view.signal])

    async function loadCount() {
      try {
        const { count } = await commands.execute('count-agents', {}, { signal: requestSignal })
        if (!requestSignal.aborted) setCount(count)
      } catch (cause) {
        if (!requestSignal.aborted) setError(cause instanceof Error ? cause.message : '查询失败')
      }
    }

    void loadCount()
    return () => view.abort()
  }, [commands, signal])

  const message = count === null ? '正在查询…' : `智能体数量：${count}`
  return h('p', { role: 'status' }, error || message)
}

export function activate(ctx) {
  ctx.subscriptions.push(ctx.ui.registerView({
    slot: 'settings.section',
    id: 'agent-count',
    contractVersion: 1,
    title: '智能体统计',
    component: () => h(AgentCount, { commands: ctx.commands, signal: ctx.signal }),
  }))
}
```

## 打包和安装

在插件目录生成 `.tgz`，使用运行中 Gateway 对应的 `keiko` CLI 安装。归档文件名以 `pnpm pack` 的输出为准。

```sh
pnpm pack
keiko extension install ./example-keiko-extension-agent-count-1.0.0.tgz
keiko extension enable @example/keiko-extension-agent-count
keiko extension restart
keiko extension list
```

安装预检会展示来源、摘要和权限。也可以在「设置 → 扩展中心」填写归档路径或包名，预检并确认安装，再启用两个入口并点击「重启扩展」。本地路径以 Gateway 所在机器为准。只提供 Client 的扩展在保存设置后随页面目录同步生效。

如果还没有打开扩展中心，示例 Host 在重启扩展后会显示「待触发」。打开扩展中心，找到「智能体统计」，查询成功后会显示数量。若面板在重启前已发起查询，可刷新控制台页面后重新打开扩展中心。

开发时修改源码后重新打包，再安装并应用目标版本。分发给其他人时可提供标准 `.tgz`，或将包发布到 npm registry 后按包名安装。使用 TypeScript 时，将 `@keiko/extension-api` 放进 `devDependencies`，通过 `import type` 引入 `HostExtensionContext` 和 `ClientExtensionContext`。Client 构建产物保留 `react`、`react-dom` 和 `react/jsx-runtime` 的宿主导入，其他依赖构建为包内相对 ESM。详见[包与分发](./extensions/packaging.md)。

## 激活与退场

| 清单事件 | 触发时机 |
| --- | --- |
| `onStartupFinished` | Host 在 Gateway 就绪或重启扩展后激活。Client 在控制台认证及目录就绪后激活。省略某个运行域的 `activationEvents` 时，使用该事件。 |
| `onCommand:<id>` | 对应的静态命令收到有效请求时激活 Host。 |
| `onView:settings.section` | 当前控制台首次打开「扩展中心」时激活 Client。 |
| `onView:sidebar.right.tab` | 当前控制台首次展开右侧栏时激活 Client。 |

Host 从静态命令和工具声明推断触发条件，`host: []` 可以让这些贡献按需加载。模型工具在首次获准调用时触发激活，而不是在发现时激活。同域的必需服务会在消费者之前激活。首次触发的并发请求共用一次激活。

在 `activate(ctx)` 中注册贡献并把资源的释放句柄加入 `ctx.subscriptions`。激活期间可用 `ctx.api` 做已获授权的普通只读初始化。激活成功后，宿主公布贡献并开放写操作、流式订阅及命令调用。

实例退场时，宿主先停止接收调用并取消 `ctx.signal`，等待在途工作退出，再调用可选的 `deactivate()`，最后逆序释放 `ctx.subscriptions`。组件的请求和监听器可在 React effect 清理时释放。更多生命周期细节见[生命周期与资源](./extensions/lifecycle.md)。

## 扩展功能

| 能力 | 开发入口 |
| --- | --- |
| Host 命令 | `ctx.commands.register(id, handler, options?)`。同包 Client 使用 `ctx.commands.execute(id, input, options)`。 |
| Host 模型工具 | 在 `keiko.contributes.tools` 声明，使用 `ctx.tools.register({ id, execute })` 绑定。启用 Host 并重启扩展后所有 Agent 自动发现，Auto 逐次审批，Full 免工具审批。[完整示例](./extensions/api/contributions.md#host-模型工具) |
| Client 视图 | `ctx.ui.registerView` 支持 `sidebar.left.project`、`sidebar.right.tab` 和 `settings.section`。 |
| Client 项目动作 | `ctx.ui.registerAction` 使用 `sidebar.left.project.action`。 |
| 同域服务 | 在 `keiko.services.host` 或 `keiko.services.client` 声明依赖及提供项，通过 `ctx.services` 注册和读取。 |

命令使用纯 JSON 输入与输出，宿主只检查纯 JSON 大小和深度边界，业务参数由处理器自行校验。需要按需激活时，在 `keiko.contributes.commands` 中声明局部 ID（`title` 可选）。Host 在 `activate` 中为同一个 ID 注册处理器。视图与动作都填写 `contractVersion: 1`。[贡献参考](./extensions/api/contributions.md)

普通配置通过 `ctx.configuration` 读取。Host 将自有数据放在 `ctx.dataDirectory`，通过 `ctx.secrets` 管理密钥。扩展按 `keiko.permissions` 申请业务 API 权限。Host 代码具有服务账户的权限，Client 代码具有控制台页面的同源权限。Host 命令处理器抛出的业务错误可以通过 `message` 展示给用户。收到 `outcome: 'unknown'` 时，先核对业务结果再决定是否重试。[权限与错误](./extensions/api/permissions-and-errors.md)

## 参考

- [类型化 API](./extensions/api/README.md)
- [TypeScript Host 示例](./extensions/getting-started.md)
- [项目树、任务看板和许愿池源码](../examples/extensions/README.md)
