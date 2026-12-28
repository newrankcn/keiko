/** 自动化草稿无工具优化端口；不读取业务会话/文件/记忆/MCP，不创建 Run。 */
export interface AutomationDraftOptimizeInput {
  modelId: string
  title: string
  description: string
}

/** 自动化草稿优化结果。 */
export interface AutomationDraftOptimizeResult {
  optimizedDescription: string
  modelId: string
}

/** 由 Pi Runtime 实现的自动化草稿优化器接口。 */
export interface AutomationDraftOptimizer {
  optimize(input: AutomationDraftOptimizeInput, signal: AbortSignal): Promise<AutomationDraftOptimizeResult>
}
