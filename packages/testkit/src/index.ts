import type { Tool, ToolContext, ToolResult } from '@keiko/protocol'

/**
 * 确定性 Mock 工具
 */
export class MockEchoTool implements Tool {
  readonly definition = {
    name: 'mock.echo',
    description: 'Echo back input parameters for testing',
    parameters: { type: 'object' },
    effect: 'read' as const,
  }
  readonly version = '1.0.0'

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    return {
      toolCallId: context.toolCallId,
      status: 'succeeded',
      output: JSON.stringify({ echo: input }),
      isTruncated: false,
      durationMs: 1,
    }
  }
}
