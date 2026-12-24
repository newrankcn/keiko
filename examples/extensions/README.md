# Extension 源码示例

| 目录 | 能力 |
| --- | --- |
| project-tree | 启动时装配项目区和菜单，所有 Agent 自动发现工具，首次获准调用触发 Host |
| task-board | 首次展开右侧栏时加载标签，打开看板后调用 Host 命令 |
| wish-pool | 首次进入扩展中心时加载设置区，并调用 Host 命令 |

三个示例是可以直接归档的 ESM 源码。Client 共享宿主 React。Host 通过 `activate(ctx)` 获取运行能力。在对应目录运行 `pnpm pack`，再在扩展中心安装 `.tgz` 并启用所需运行域。点击「重启扩展」应用 Host 设置，Host 等待对应事件。

framework-adapters 另展示如何编写 React 组件及如何从 Client 组件管理 Vue 子树的生命周期。Vue 消费方负责将 Vue 运行时打包为浏览器可加载的相对 ESM。

在 `project-tree` 启用 Host 并重启扩展后，可在新对话中要求统计已保存的项目数量。Auto 模式下先批准本次调用；仅查看目录不会启动 Host。示例的宿主运行待验收。[插件开发指南](../../docs/extension-development.md)
