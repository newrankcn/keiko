# @keiko/extension-api

Keiko Host 与 Client 扩展的类型声明。用 `import type` 引用上下文，运行能力由 `activate(ctx)` 注入。

```ts
import type { HostExtensionContext } from '@keiko/extension-api'

/** 注册只读命令，并将释放句柄交给宿主。 */
export function activate(ctx: HostExtensionContext): void {
  ctx.subscriptions.push(
    ctx.commands.register('listAgents', async (_input, call) => {
      const { items } = await ctx.api.agents.list({}, { signal: call.signal })
      return { count: items.length }
    }),
  )
}
```

Host 使用根导出 `exports["."]`，提供命令、RPC、服务或受管模型工具。Client 使用 `exports["./client"]` 注册共享 React 组件与动作，也可提供 Client 服务。扩展复用 Keiko 统一 RBAC 权限目录的白名单子集（写与管理操作需在 `keiko.permissions` 声明，如 `agent:manage`、`chat:write`；基础只读操作如 `agents.list` 无需声明权限点）。将类型包列为开发依赖，Client 构建保留宿主 React 为 external。公开 API 为预发布版，`keiko.api` 使用兼容的 SemVer 范围。

开发指南位于 Keiko 仓库的 `docs/extension-development.md`，类型化 API 参考位于 `docs/extensions/api/README.md`。
