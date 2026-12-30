import { SANDBOX_OUTPUT_LIMITS } from '@keiko/protocol'
import type {
  SandboxExecutorPort,
  SandboxFileStorePort,
  Tool,
  ToolContext,
  ToolResult,
} from '@keiko/protocol'

const MAX_PYTHON_CODE_LENGTH = 512 * 1024

/**
 * 创建沙盒模式专属通用工具：`sandbox_python`（离线隔离 Python 计算）与 `sandbox_files`（列出本会话只读文件）。
 * 两个工具仅允许在 `executionMode === 'sandbox'` 的 Run 中执行，物理隔离逻辑由 Gateway 注入的端口承接。
 */
export function createSandboxTools(
  executor: SandboxExecutorPort,
  fileStore: SandboxFileStorePort,
): Tool[] {
  const sandboxFilesTool: Tool = {
    version: 'sandbox-files-v2',
    defaultPolicy: 'allow',
    definition: {
      name: 'sandbox_files',
      description:
        'List read-only files already delivered in this session, including message attachments, saved MCP datasets and generated reports, with their exact virtual paths and sizes. Pass nextCursor as cursor to get the next page.',
      effect: 'read',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          cursor: { type: 'string', pattern: '^fil_[a-f0-9-]{36}$' },
        },
        additionalProperties: false,
      },
    },
    async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
      const startedAt = Date.now()
      assertSandboxContext(context)
      const page = await fileStore.listFilePage(context.sessionId!, input as import('@keiko/protocol').SessionFileQuery, {
        scope: { agentId: context.agentId!, sessionId: context.sessionId!, runId: context.runId!, executionMode: 'sandbox' },
        mcpEnabled: context.runConfig?.toolCapabilities?.mcp !== false,
      })
      const files: unknown[] = []
      let nextCursor = page.nextCursor
      for (const file of page.items) {
        const { id, category, fileName, virtualPath, mimeType, byteSize, summary, committedAt } = file
        const item = { id, category, fileName, virtualPath, mimeType, byteSize, committedAt }
        const fits = (entry: unknown) => Buffer.byteLength(JSON.stringify({ files: [...files, entry], nextCursor: id })) <= context.maxOutputBytes
        if (summary && fits({ ...item, summary })) files.push({ ...item, summary })
        else if (fits(item)) files.push(item)
        else {
          if (!files.length) throw Object.assign(new Error('工具输出预算不足'), { code: 'TOOL_OUTPUT_TOO_LARGE' })
          nextCursor = page.items[files.length - 1]!.id
          break
        }
      }
      return {
        toolCallId: context.toolCallId,
        status: 'succeeded',
        output: JSON.stringify({ files, nextCursor }),
        isTruncated: false,
        durationMs: Date.now() - startedAt,
      }
    },
  }

  const sandboxPythonTool: Tool = {
    version: 'sandbox-python-v1',
    defaultPolicy: 'allow',
    definition: {
      name: 'sandbox_python',
      description:
        'Execute Python code inside an isolated, network-disabled sandbox dedicated to this session. Read session files at their virtual paths under /attachments/ or /inputs/ (read-only), use /work/ for scratch files, and write charts or report artifacts to /outputs/ to deliver them back to the user. Variables persist across calls while the session interpreter stays alive.',
      effect: 'execute',
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_PYTHON_CODE_LENGTH,
            description: 'Python script source code to execute.',
          },
          outputFiles: {
            type: 'array',
            maxItems: SANDBOX_OUTPUT_LIMITS.maxCount,
            items: {
              type: 'string',
              minLength: 1,
              maxLength: 160,
            },
            description:
              'Optional list of file names created under /outputs/ to commit as downloadable session artifacts. If omitted, newly created or modified regular files in /outputs/ are delivered automatically.',
          },
        },
        required: ['code'],
        additionalProperties: false,
      },
    },
    async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
      assertSandboxContext(context)
      const params = input as { code: string; outputFiles?: string[] }
      const remainingMs = Math.max(1000, Date.parse(context.deadline) - Date.now())
      const execution = await executor.executePython({
        agentId: context.agentId!,
        sessionId: context.sessionId!,
        runId: context.runId!,
        toolCallId: context.toolCallId,
        code: params.code,
        ...(params.outputFiles?.length ? { outputFiles: params.outputFiles } : {}),
        timeoutMs: remainingMs,
        maxOutputBytes: context.maxOutputBytes,
        mcpEnabled: context.runConfig?.toolCapabilities?.mcp !== false,
        signal: context.signal,
      })

      const sections: string[] = []
      if (execution.resetNotice) {
        sections.push(`[沙盒提示] ${execution.resetNotice.message}`)
      }
      if (execution.stdout) {
        sections.push(execution.stdout)
      }
      if (execution.stderr) {
        sections.push(`[stderr]\n${execution.stderr}`)
      }
      const reportOutputs = execution.stagedFiles.filter((file) => file.category === 'report')
      if (reportOutputs.length > 0) {
        const lines = reportOutputs.map((file) => `- ${file.fileName} (${file.byteSize} bytes, id=${file.fileId})`)
        sections.push(`[已生成文件]\n${lines.join('\n')}`)
      }
      if (sections.length === 0) {
        sections.push(execution.status === 'succeeded' ? '(执行完成，无标准输出)' : 'Python 脚本执行失败')
      }

      return {
        toolCallId: context.toolCallId,
        status: execution.status,
        output: sections.join('\n\n'),
        ...(execution.errorCode ? { errorCode: execution.errorCode } : {}),
        isTruncated: execution.isTruncated,
        durationMs: execution.durationMs,
        ...(execution.stagedFiles.length > 0
          ? { stagedFileIds: execution.stagedFiles.map((file) => file.fileId) }
          : {}),
        ...(execution.resetNotice ? { sandboxResetNotice: execution.resetNotice } : {}),
      }
    },
  }

  return [sandboxFilesTool, sandboxPythonTool]
}

function assertSandboxContext(context: ToolContext): void {
  if (context.runConfig?.executionMode !== 'sandbox' || !context.agentId || !context.sessionId || !context.runId) {
    throw Object.assign(new Error('Sandbox tools can only run inside a sandbox session'), {
      code: 'TOOL_DENIED',
    })
  }
}
