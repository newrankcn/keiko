# TypeScript Host 示例

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## 1. 手工准备项目

本期不实现 create 脚手架，也不要求安装独立开发 CLI。自行选择源码目录，准备以下普通 TypeScript 项目：

```text
keiko-extension-agent-list/
├── package.json
├── tsconfig.json
├── src/
│   └── extension.ts
└── README.md
```

package.json 完整示例见[包与分发](./packaging.md)。下面的 TypeScript 配置输出普通 ESM，并完成静态类型检查：

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "rootDir": "src",
    "outDir": "dist",
    "noEmitOnError": true,
    "lib": ["ES2023"],
    "types": ["node"]
  },
  "include": ["src/**/*.ts"]
}
```

根入口为 `src/extension.ts`，产物为 `dist/extension.js`；需要界面时再添加独立 Web 构建入口，使用同一类型包的 `ClientExtensionContext`。源码目录可以放在任意作者选择的位置；运行数据由宿主提供的 dataDirectory 管理，不能由源码路径推断。

发布前将完整包名设为自己的 scope，例如 `@example/keiko-extension-agent-list`。npm 包名是扩展身份，版本是软件版本；不另造扩展 ID。

## 2. 声明权限和贡献

在 package.json 的 `keiko` 字段声明：

```json
{
  "manifestVersion": 1,
  "api": "^1.0.0-alpha.1",
  "permissions": [],
  "activationEvents": { "host": [] },
  "contributes": {
    "commands": [{
      "id": "listAgents",
      "title": "查询智能体数量"
    }]
  }
}
```

清单声明命令的局部 ID 和可选展示标题，代码按同一个 ID 注册处理器。`host: []` 使用静态贡献推断的事件，首次调用 `listAgents` 时激活 Host。[包与分发](./packaging.md) · [贡献参考](./api/contributions.md)

## 3. 实现入口

```ts
import type { HostExtensionContext } from '@keiko/extension-api'

/** 激活时绑定清单中的命令，并登记清理句柄。 */
export function activate(ctx: HostExtensionContext): void {
  ctx.subscriptions.push(
    ctx.commands.register('listAgents', async (_input, call) => {
      const { items } = await ctx.api.agents.list({}, { signal: call.signal })
      return { count: items.length }
    }),
  )
}
```

无需填写 Gateway URL、Token、HTTP 路径或 IPC 方法。编辑器从 API 声明提供参数检查、返回类型和中文语义说明。方法名及输入含义见[业务 API](./api/conversations.md)。

宿主按 `package.json` 中的 `listAgents` 绑定处理器，并在跨进程边界检查输入输出为有界纯 JSON（业务参数由处理器自行校验）。重复注册或静态声明缺少处理器会导致激活失败。可以通过注册选项动态声明只在激活后可发现的命令。

## 4. 手工构建与调试

```sh
pnpm install
pnpm build
pnpm pack
# <本地.tgz> 替换为 pnpm pack 实际生成的归档路径。
keiko extension install <本地.tgz>
keiko extension list
keiko extension enable @example/keiko-extension-agent-list
keiko extension restart
```

公开包尚未发布；需在维护者完成发布后执行以上流程。安装器核验标准包、兼容范围及权限，安装只登记内容；选择版本并执行 enable/restart 后，示例 Host 显示「待触发」。源码修改后重新构建/打包，通过相同本地归档安装入口受管更新同一包；不依赖源码监听、热重载或修改已安装目录。

调试数据需要隔离时，可显式选择独立 Gateway 数据根。重启扩展会等待在途调用退出，Run 仍持有工具引用时会报告占用。

为扩展添加 `./client` 入口后，可在组件里通过 `ctx.commands.execute('listAgents', {})` 发起命令。任务看板示例展示完整的双端调用。[任务看板源码](../../examples/extensions/task-board)

## 5. 构建与发布

```sh
pnpm build
pnpm pack
pnpm publish
```

标准 prepack 生命周期执行项目 build 脚本，其中完成 TypeScript 静态检查；pack 生成 npm .tgz，publish 上传到作者配置的 registry。宿主安装时另行检查入口、exports、发布文件、Schema、权限和兼容范围；不将运行数据或密钥放进归档。详细字段与依赖处理见[包与分发](./packaging.md)。

## 6. 用户安装

```sh
keiko extension install @example/keiko-extension-agent-list
keiko extension list
keiko extension enable @example/keiko-extension-agent-list
keiko extension restart
```

安装器解析版本与依赖，展示安装计划、权限及兼容检查，按宿主授权规则登记安装；再显式启用并重启扩展生效。CLI 显示已安装、待触发、已激活和激活失败的状态。离线分发支持标准本地 `.tgz`，无需作者另造归档格式。

需要模型工具时，先在 `keiko.contributes.tools` 声明，再通过 Host 的 `ctx.tools.register` 注册。应用 Host 后，所有 Agent 的下一次普通任务自动发现，无需逐个配置。[工具示例](./api/contributions.md#host-模型工具)

Client 在同包 `./client` 入口注册项目视图或动作。[Host 与 Client 完整示例](../extension-development.md#第一个插件)
