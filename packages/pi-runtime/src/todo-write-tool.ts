import type { Tool } from '@keiko/protocol'
import {
  parseTodoWriteInput, TODO_CONTENT_MAX_LENGTH, TODO_STATUSES, TODO_WRITE_TOOL_NAME,
} from '@keiko/protocol'

/** 规划与消息的同步要求；每次执行同时装配到内存系统提示词，避免仅依赖工具描述。 */
export const TODO_WRITE_SYSTEM_RULES = [
  'Task plan synchronization:',
  `- Once you create a plan with ${TODO_WRITE_TOOL_NAME}, keep it synchronized with actual work and progress messages.`,
  `- Before announcing a completed step, a stage transition, or work on the next step, submit the full updated list with ${TODO_WRITE_TOOL_NAME} and wait for success. Mark only verified work completed and the current step in_progress.`,
  '- Keep step names and implementation order consistent between the plan and progress messages. If the workflow changes, revise the remaining plan before proceeding.',
  `- Updating a Markdown checklist, narrating progress, or finishing a tool batch does not update the task panel; only a successful ${TODO_WRITE_TOOL_NAME} call does.`,
  `- Before the final response, reconcile the plan with actual outcomes using ${TODO_WRITE_TOOL_NAME}. Keep unfinished or blocked work explicit; do not mark it completed just to close the plan. If an update fails, explain the mismatch instead of claiming the panel is current.`,
].join('\n')

/**
 * 创建模型管理的任务规划工具；只返回完整快照，不修改文件或维护独立状态。
 * 持久化、审批与取消由 PiToolRuntime 统一处理；相同输入可安全重复求值。
 */
export function createTodoWriteTool(): Tool {
  return {
    version: 'todo-v2',
    defaultPolicy: 'allow',
    definition: {
      name: TODO_WRITE_TOOL_NAME,
      effect: 'read',
      description: [
        'Plan and track complex tasks that need multiple implementation stages, coordination across files, or an explicit plan requested by the user.',
        'Skip this tool for simple questions and small changes that can be completed directly.',
        'Break work into clear, actionable steps. List steps in implementation order and carry them out in that order. Preserve the sequence in progress updates; revise it only when the workflow changes.',
        'Submit the complete list on every update; an empty todos array clears the list.',
        'Keep at most one task in_progress. Update progress as work advances; mark completed only after verifying the outcome, and cancelled when abandoned.',
        'When blocked, keep unfinished tasks and describe the reason. On continuation, update the existing plan; a new user task starts a new list.',
        TODO_WRITE_SYSTEM_RULES,
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            description: 'The complete list of steps in implementation order; [] clears it.',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string', minLength: 1, description: `Short, actionable step description; trimmed and truncated to ${TODO_CONTENT_MAX_LENGTH} Unicode characters.` },
                status: { type: 'string', enum: [...TODO_STATUSES] },
              },
              required: ['content', 'status'],
              additionalProperties: false,
            },
          },
        },
        required: ['todos'],
        additionalProperties: false,
      },
    },
    async execute(input, context) {
      const todos = parseTodoWriteInput(input)
      return {
        toolCallId: context.toolCallId, status: 'succeeded', output: JSON.stringify({ todos }),
        isTruncated: false, durationMs: 0,
      }
    },
  }
}
