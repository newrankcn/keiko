# Host 贡献与 Client 插槽

所有贡献使用插件内稳定 ID。宿主把它与完整 npm 包名及活动身份一起绑定。`activate` 成功后公布注册表，退出时自动撤回注册和资源。

## Host 命令

| 方法 | 用途 |
| --- | --- |
| `context.commands.register(id, handler, options?)` | 用户和 Client 调用的命令（`options.title` 可选） |

命令可在 `keiko.contributes.commands` 声明局部 ID 和可选展示标题。静态贡献可以触发 Host 按需激活，声明的 ID 均须在 `activate` 中绑定。动态注册命令可通过 `options` 提供可选标题。处理器接受有界纯 JSON 输入与绑定的 `ExtensionCallContext`，异步工作遵守调用的取消信号，业务参数由处理器自行校验。

## Host 模型工具

仅 Host 在 `activate(ctx)` 内调用 `ctx.tools.register(tool: ExtensionToolRegistration): Disposable`。源码契约为 `1.0.0-alpha.1`，类型包尚未发布。先在包的 `keiko` 中声明工具；下面的 `host: []` 表示等待首次获准调用，不需要额外的工具激活事件：

```json
{
  "activationEvents": { "host": [] },
  "contributes": {
    "tools": [{
      "id": "count_projects",
      "description": "统计在 Keiko 中保存的项目数量",
      "effect": "read",
      "parameters": { "type": "object", "additionalProperties": false }
    }]
  }
}
```

```ts
import type { HostExtensionContext } from '@keiko/extension-api'

export function activate(ctx: HostExtensionContext) {
  ctx.subscriptions.push(ctx.tools.register({
    id: 'count_projects',
    async execute(_input, { signal }) {
      const { items } = await ctx.api.projects.list({}, { signal })
      return { count: items.length }
    },
  }))
}
```

- 每包最多 256 项，工具声明合计不超过 512 KiB。`id` 匹配 `^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$`，在本包工具内唯一。`description` 非空且最多 4096 个 UTF-16 代码单元。`effect` 为 `read`、`write` 或 `execute`，表示声明的副作用，供审计和恢复判断，不授予权限。
- `parameters` 必须是宿主支持且 Pi 可编译的 Draft 7 子集，根类型为 `object`，最多 64 KiB、深度 16。顶层 `secretBindings` 保留给 MCP。工具输入是校验后的 `JsonObject`；`execute` 同步或异步返回 `JsonValue`，输入和结果各不超过 1 MiB、深度 64。工具结果另受 Run 输出预算约束。
- 注册时只须 `id` 和 `execute`，重复提供描述、分类或 Schema 必须与清单一致。未声明、重复、遗漏或元数据冲突会使整次激活失败（`EXTENSION_REGISTRATION_INVALID`）。活动目录固定，句柄在退场时释放。Client 没有 `ctx.tools`，两端均不提供 `ctx.tools.execute`。
- `execute(input, call)` 的第二个参数由宿主注入：`callId` 关联本次 IPC 调用，`agentId`、`sessionId`、`runId`、`toolCallId` 来自本轮执行；`signal` 合并单次取消和实例退出。取消不保证回滚。回调仅保存在原 Host 实例，不通过 IPC 传输函数。
- 启用 Host 并重启扩展后，所有 Agent 的后续普通 Run 自动发现工具。Auto 逐次审批，Full 免工具审批；直接调用和 Code Mode 子调用遵守同一规则。旧实例失效返回 `RUN_DEPENDENCY_CHANGED`，不转交新实例。已分发的写入或执行结果无法确认时以 `TOOL_OUTCOME_UNKNOWN` 收口，不自动重放。见[业务权限边界](./permissions-and-errors.md)。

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
