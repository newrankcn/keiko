# Host 贡献与 Client 插槽

所有贡献使用插件内稳定 ID。宿主把它与完整 npm 包名及活动身份一起绑定。`activate` 成功后公布注册表，退出时自动撤回注册和资源。

## Host 命令

| 方法 | 用途 |
| --- | --- |
| `context.commands.register(id, handler, options?)` | 用户和 Client 调用的命令（`options.title` 可选） |

命令可在 `keiko.contributes.commands` 声明局部 ID 和可选展示标题。静态贡献可以触发 Host 按需激活，声明的 ID 均须在 `activate` 中绑定。动态注册命令可通过 `options` 提供可选标题。处理器接受有界纯 JSON 输入与绑定的 `ExtensionCallContext`，异步工作遵守调用的取消信号，业务参数由处理器自行校验。

> 说明：扩展模型工具能力暂不对外部扩展暴露，后续视需求另行开放。

## Client 视图与动作

| 插槽 | 组合 | 注册与参数 |
| --- | --- | --- |
| `sidebar.left.project` | 单值，按加载顺序后者覆盖前者 | `ui.registerView`，`SidebarProjectViewProps` 含只读快照、宿主操作、项目动作查询 |
| `sidebar.left.project.action` | 列表 | `ui.registerAction`，处理器与可选 `when` 接收项目及其关联会话快照 |
| `sidebar.right.tab` | 列表 | `ui.registerView`，`SidebarRightTabProps` 含可空会话和 Agent ID 及关闭操作 |
| `settings.section` | 列表 | `ui.registerView`，`SettingsSectionProps` 含扩展 ID、主题和语言 |

由 `./client` 入口提供组件函数及 `contractVersion: 1`。列表按 `order`（默认 0）、包名、贡献 ID 排序。内置项目树合并当前注册的项目动作。自定义项目树可调用 `getProjectActions(project)` 并在用户点击时执行对应的 `run()`。项目编辑、删除确认、侧栏搜索和持久化偏好操作由宿主提供。

```ts
import type { ClientExtensionContext } from '@keiko/extension-api'

export function activate({ ui }: ClientExtensionContext) {
  ui.registerAction({
    slot: 'sidebar.left.project.action',
    contractVersion: 1,
    id: 'copy-project-name',
    title: '复制项目名称',
    handler: ({ project }) => navigator.clipboard.writeText(project.name),
  })
}
```

当前生效的项目视图退场或渲染失败时，宿主回退内置项目树。右侧标签和设置区分别隔离视图错误。以活动选择和版本为准的类型见声明资料。[公开声明](./declarations.md) · [双端示例](../../../examples/extensions/project-tree)
