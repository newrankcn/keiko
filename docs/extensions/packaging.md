# 包、版本与分发

状态：源码已接入，API 包尚未发布；未执行构建、安装或运行验收。初始 API 为 `1.0.0-alpha.1`，本页示例按该版本编写。

## package.json

```json
{
  "name": "@example/keiko-extension-agent-list",
  "version": "1.0.0",
  "description": "查询 Keiko 智能体",
  "type": "module",
  "exports": { ".": "./dist/extension.js" },
  "files": ["dist", "README.md", "LICENSE"],
  "engines": { "node": ">=24.18.0", "keiko": ">=0.3.5-alpha.1 <0.4.0" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "prepack": "pnpm run build"
  },
  "devDependencies": {
    "@keiko/extension-api": "^1.0.0-alpha.1",
    "@types/node": "^24.0.0",
    "typescript": "~5.8.2"
  },
  "keiko": {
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
}
```

本例与[快速上手](./getting-started.md)的 activate 入口一一对应，可以作为同一个项目的 package.json。示例用局部命令 ID 将清单里的标题绑定到处理器。动态命令可通过注册选项提供标题。

| 字段 | 约束与含义 |
| --- | --- |
| name | 完整 npm 包名是扩展身份；推荐 `@publisher/keiko-extension-name` |
| version | 标准 SemVer；同一个 registry 版本遵循不可覆盖规则 |
| type、exports | `type` 必填，值为 `module`。`.` 为 Host 入口，`./client` 为 Client 入口，至少声明一项 |
| files | 使用 npm packlist 语义，连同 `.npmignore` 与 npm 必含文件规则处理 |
| dependencies | 生产依赖，支持标准包解析；后台可按标准 Node 规则解析依赖；Web 依赖由作者构建为相对 ESM |
| devDependencies | 类型声明、构建器和开发工具；生产运行不从这里取得 API 实现 |
| engines.keiko | 可运行本扩展的 Keiko 版本范围，允许预发布版本参与比较 |
| keiko.manifestVersion | 必填，本版为 `1` |
| keiko.api | 扩展需要的公共 API 版本范围，允许预发布版本参与比较，由宿主核验 |
| keiko.permissions | 明确申请的权限字符串，见[权限表](./api/permissions-and-errors.md) |
| keiko.activationEvents | 可选，按 `host` 和 `client` 声明 [激活事件](./lifecycle.md#激活事件)。某域省略时使用启动激活 |
| keiko.services | `host` 和 `client` 各自声明服务 `requires` 与 `provides` |
| keiko.contributes | configuration 声明、commands 的可选静态元数据及 tools 的静态声明 |

条件导出按清单顺序选择第一个适用条件。Host 使用 `node`、`import`、`default`，Client 使用 `browser`、`import`、`default`。纯 Client 包只需声明 `exports["./client"]`。浏览器资源仅公布该入口可达的白名单。

贡献条目的字段如下；localId 在同一贡献分类内唯一，使用 id 字段声明，完整归属由宿主加上包名。

| contributes 字段 | 条目必填字段 | 约束 |
| --- | --- | --- |
| commands | id | 可选 title；供 Client 或同扩展 Host 发起的具名/内部命令 |
| tools | id、description、effect、parameters | 仅 Host，所有工具必须静态声明并在激活时逐一注册，见[模型工具](./api/contributions.md#host-模型工具) |
| configuration | schemaVersion、schema | inputSchema 可选，描述只写字符串输入；schemaVersion 为正整数 |

清单使用有界 JSON Schema，安装预检核对字段、入口和 ID。Client 插槽在激活注册时按契约检查。命令以完整包名和本地 ID 定位。

## 构建和依赖

作者可用 TypeScript 或常规打包工具输出 ESM。将 `@keiko/extension-api` 放在 `devDependencies`，用 `import type` 引用。API 包根入口提供 Host 与 Client 共用的公开 `.d.ts`，宿主通过 `activate(ctx)` 注入运行能力。

Host 运行依赖可以打包或通过 `dependencies` 分发。Client 构建为浏览器可加载的相对 ESM，`react`、`react-dom` 和 `react/jsx-runtime` 保持 external。宿主按激活资源路径配置 React 的 import map。安装器锁定生产依赖的版本和 integrity，并禁用安装脚本。原生依赖需要匹配平台及 ABI 的预构建产物。

公开声明由 Protocol 构建为 API 包内可独立解析的产物，扩展作者不必安装内部 Protocol、宿主运行时或 HTTP 客户端包。这个声明构建流程属于 Keiko 发布工作，不是第三方扩展的贡献清单生成流程。

## 三类独立版本

| 版本 | 谁发布 | 兼容规则 |
| --- | --- | --- |
| Keiko 宿主 | Keiko 维护者 | 安装时匹配 engines.keiko |
| Extension API | Keiko 维护者 | SemVer；安装及激活匹配 keiko.api |
| 第三方扩展 | 扩展作者 | SemVer；独立于宿主及 SDK 包版本 |

新增 API 在方法文档标记首次提供版本；破坏性参数、返回值、错误或权限语义变化提升 API 主版本。文档同步说明替换方法及废弃范围。类型依赖按作者锁文件固定，不能因安装了新声明就接受不兼容旧宿主。

宿主对 `engines.keiko` 和 `keiko.api` 的范围匹配开启 `includePrerelease`，满足范围的预发布版本也可通过 `>`、`>=`、`^` 等比较，无须逐个列出版本。例如 `>=0.1.24-alpha.5` 接受 `0.2.3-alpha`；`>=0.2.3` 仍拒绝低于该正式版下限的 `0.2.3-alpha`。只写下限表示接受全部满足条件的后续版本，需要限制兼容范围时可增加上限。registry tag 与 npm 依赖解析仍遵循包管理器规则。

## 发布与用户分发

作者使用 `pnpm pack` 和 `pnpm publish`，采用标准 npm tarball、registry 认证和 dist-tag。遵循 [pnpm pack](https://pnpm.io/cli/pack) 与 [pnpm publish](https://pnpm.io/cli/publish) 的行为，不增加自定义 pack 子命令。

用户使用 `keiko extension install <包名[@版本]>`、明确的本地目录路径、本地 `.tgz` 或 `keiko extension install 'https://example.com/extension.tgz'`。扩展中心的路径以 Gateway 主机为准；update 和 uninstall 接受完整包名。URL 由 Gateway 下载，允许查询参数和 HTTP(S) 重定向，返回内容必须是标准 npm tarball，地址无须以 .tgz 结尾。安装器必须核验归档路径、完整性、清单、API 范围、依赖和权限，报告实际激活结果。

本期调试使用普通 build/pack，再通过 `keiko extension install <本地.tgz>` 安装；源码修改后重复这一流程受管更新同一包。源码目录由作者选择，安装产物固定内容，运行数据目录由宿主提供。调试隔离由作者显式选择 Gateway 数据根，不提供 create 脚手架、专用 dev/check 或监听重载。

生产更新按不可变包内容和受管切换执行。宿主在安装时核验来源和权限，切换前检查在途调用及 Run 工具引用。扩展开发只新增公开 API 包，构建工具由作者项目自己管理，主 CLI 随宿主交付安装管理命令。

扩展自有业务数据和密钥的升级由作者管理，不由 npm 版本或宿主重载自动保证兼容。卸载需要说明数据保留/删除范围并遵守删除确认，不能隐含删除作者管理的外部目录。

安装工具随 Keiko 固定分发 npm 的 pacote/Arborist，不运行 npm CLI；读取 npmrc 的 registry 与认证设置，强制禁用生产安装脚本和 bin links。本地目录按 npm 文件清单归档。生产依赖必须通过可核验的 registry 或 HTTP(S) 来源解析，禁止链接、Git 或本地传递依赖。安装记录固定来源、根包 SRI、生产依赖的版本、来源与 integrity；提交时使用相同来源重新核对预检摘要。
