import { AUTOMATION_RUN_TIMEOUT, type Tool, type ToolInvocationRecord } from '@keiko/protocol'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'

export const AUTOMATION_BLOCK_TOOL = 'automation_report_blocked'

/** 在 Pi 保存原生检查点前标记迟到回应，防止其被恢复或续聊误当作完成消息。 */
export function createAutomationDeadlineExtension(isExpired: () => boolean): ExtensionFactory {
  return (pi) => {
    pi.on('message_end', ({ message }) => {
      if (message.role !== 'assistant' || !isExpired()) return
      return { message: { ...message, stopReason: 'aborted', errorMessage: AUTOMATION_RUN_TIMEOUT } }
    })
  }
}

/** 只有完整提交且独立调用的受阻报告才能结束自动化；不申请审批，也不产生业务副作用。 */
export function createAutomationBlockTool(): Tool {
  return {
    version: 'automation-block-v1',
    defaultPolicy: 'allow',
    definition: {
      name: AUTOMATION_BLOCK_TOOL,
      effect: 'read',
      description: 'End this unattended run only when no authorized path can complete a required step. Call this tool alone, directly (not from Code Mode). Report what is blocked, what was completed, the missing input or permission, and the next action. Do not use this for an optional omission or as a request for live approval.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          reason: { type: 'string', minLength: 1, maxLength: 500, pattern: '\\S' },
          completed: { type: 'string', maxLength: 500 },
          missing: { type: 'string', maxLength: 500 },
          nextStep: { type: 'string', minLength: 1, maxLength: 500, pattern: '\\S' },
        },
        required: ['reason', 'completed', 'missing', 'nextStep'],
      },
    },
    async execute(input, context) {
      const report = input as Record<'reason' | 'completed' | 'missing' | 'nextStep', string>
      const output = [
        `本轮受阻：${report.reason.trim()}`,
        report.completed.trim() && `已完成：${report.completed.trim()}`,
        report.missing.trim() && `还缺：${report.missing.trim()}`,
        `下一步：${report.nextStep.trim()}`,
      ].filter(Boolean).join('\n')
      return { toolCallId: context.toolCallId, status: 'succeeded', output, isTruncated: false, durationMs: 0 }
    },
  }
}

/** 从已提交工具结果恢复收尾语义，不猜测助手正文或重放收尾调用。 */
export function committedAutomationBlock(calls: readonly ToolInvocationRecord[]): string | undefined {
  return calls.find((call) => call.name === AUTOMATION_BLOCK_TOOL && !call.parentToolCallId &&
    call.status === 'succeeded' && call.result?.status === 'succeeded')?.result?.output
}
