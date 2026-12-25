import type { SessionStore, Tool, ToolContext } from '@keiko/protocol'
import {
  TASK_GROUP_STATUSES,
  TASK_GROUP_TITLE_MAX_LENGTH,
  TASK_GROUP_TOOL_VERSION,
  TODO_CONTENT_MAX_LENGTH,
  TODO_READ_TOOL_NAME,
  TODO_STATUSES,
  TODO_WRITE_TOOL_NAME,
  parseReadTaskGroupInput,
  parseWriteTaskGroupInput,
} from '@keiko/protocol'

const TASK_GROUP_ID_SCHEMA = {
  type: 'string',
  pattern: '^tg_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',
}

/** 会话任务组同步规则；同时写入系统提示词与工具描述，强调汇报前先同步工具状态。 */
export const TODO_WRITE_SYSTEM_RULES = [
  'Session task group synchronization:',
  `- Use ${TODO_WRITE_TOOL_NAME} only for complex, multi-stage work (or when the user asks for a plan). Skip it for simple questions or small direct edits.`,
  `- To start a new goal, call ${TODO_WRITE_TOOL_NAME} with groupId=null and a concise title (fixed after creation). To update or resume an existing group, pass its groupId with title=null.`,
  `- For an active task group, before announcing a completed step, switching stages, or giving a milestone or final summary, call ${TODO_WRITE_TOOL_NAME} with the updated full todos list and wait for success. Mark only verified work completed and at most one current step in_progress.`,
  `- If you stop at an intermediate milestone with remaining steps, mark verified steps completed and set the group status to paused (or leave remaining steps pending) via ${TODO_WRITE_TOOL_NAME} before presenting the summary.`,
  `- Updating a Markdown checklist, narrating progress, or finishing a tool batch does not update the task panel; only a successful ${TODO_WRITE_TOOL_NAME} call does.`,
  `- A follow-up user message may be a side question or a new goal. Never resume a paused task group unless the user asks to continue it; use ${TODO_READ_TOOL_NAME} when you need full details of another group in the session.`,
].join('\n')

/** 返回任务组工具在 Pi 系统提示词 <tools> 与 <rules> 区域的摘要和指引。 */
export function getTaskGroupToolPromptMeta(name: string): {
  promptSnippet: string
  promptGuidelines?: string[]
} | undefined {
  if (name === TODO_WRITE_TOOL_NAME) {
    return {
      promptSnippet: 'Create or update session task groups and step progress',
      promptGuidelines: [
        `Before announcing a completed step, stage transition, or milestone/final summary, update the active task group with ${TODO_WRITE_TOOL_NAME} first.`,
        `When creating a task group pass groupId=null and title; when updating pass groupId and title=null.`,
      ],
    }
  }
  if (name === TODO_READ_TOOL_NAME) {
    return {
      promptSnippet: 'List session task groups or read full steps of a task group',
    }
  }
  return undefined
}

/**
 * 创建会话任务组读写工具（todowrite / todoread）。
 * todowrite 在 execute 阶段仅校验参数，实际持久化由 PiTaskRuntime 在 saveToolResultAtomic 同事务内完成，
 * 避免工具执行与结果落库之间产生状态分裂；todoread 直接从 SessionStore 查询任务表。
 */
export function createTaskGroupTools(store: SessionStore): Tool[] {
  return [
    {
      version: TASK_GROUP_TOOL_VERSION,
      defaultPolicy: 'allow',
      definition: {
        name: TODO_WRITE_TOOL_NAME,
        effect: 'write',
        description: [
          'Create or update a persisted task group for complex multi-stage work in the current session.',
          'Skip this tool for simple questions and small direct changes.',
          'For a new goal, pass groupId=null and a concise title (fixed once created). For updates or resumption, pass the existing groupId and title=null.',
          'Submit the complete todos array in implementation order on every update; keep at most one step in_progress.',
          'Group status is active, paused, completed, or cancelled. Completed/cancelled groups cannot be reopened; start a new group for a new goal.',
          TODO_WRITE_SYSTEM_RULES,
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            groupId: {
              anyOf: [TASK_GROUP_ID_SCHEMA, { type: 'null' }],
              description: 'Existing task group ID to update, or null to create a new group.',
            },
            title: {
              anyOf: [
                { type: 'string', minLength: 1, description: `Concise goal title (max ${TASK_GROUP_TITLE_MAX_LENGTH} Unicode characters); required only when groupId is null.` },
                { type: 'null' },
              ],
              description: 'Required when creating a new group (groupId=null); must be null when updating an existing group.',
            },
            status: {
              type: 'string',
              enum: [...TASK_GROUP_STATUSES],
              description: 'Task group lifecycle status.',
            },
            todos: {
              type: 'array',
              minItems: 1,
              description: 'Complete list of steps in implementation order (at least one item).',
              items: {
                type: 'object',
                properties: {
                  content: {
                    type: 'string',
                    minLength: 1,
                    description: `Short, actionable step description; trimmed and truncated to ${TODO_CONTENT_MAX_LENGTH} Unicode characters.`,
                  },
                  status: { type: 'string', enum: [...TODO_STATUSES] },
                },
                required: ['content', 'status'],
                additionalProperties: false,
              },
            },
          },
          required: ['groupId', 'title', 'status', 'todos'],
          additionalProperties: false,
        },
      },
      async execute(input, context) {
        assertExecutionIdentity(context)
        const parsed = parseWriteTaskGroupInput(input)
        return {
          toolCallId: context.toolCallId,
          status: 'succeeded',
          // 占位输出，最终带真实 groupId/revision 的结果由 saveToolResultAtomic 同事务落库并覆盖。
          output: JSON.stringify({ pendingTaskGroupWrite: parsed }),
          isTruncated: false,
          durationMs: 0,
        }
      },
    },
    {
      version: TASK_GROUP_TOOL_VERSION,
      defaultPolicy: 'allow',
      definition: {
        name: TODO_READ_TOOL_NAME,
        effect: 'read',
        description: [
          'Read persisted task groups for the current session from host storage.',
          'Pass groupId=null and cursor=null to list the first page of task group summaries; pass nextCursor to paginate.',
          'Pass a specific groupId with cursor=null to read its full step list and status.',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            groupId: {
              anyOf: [TASK_GROUP_ID_SCHEMA, { type: 'null' }],
              description: 'Specific task group ID to inspect, or null to list summaries.',
            },
            cursor: {
              anyOf: [{ type: 'string', minLength: 1, maxLength: 2048 }, { type: 'null' }],
              description: 'Pagination cursor returned by a previous list call; must be null when groupId is provided.',
            },
          },
          required: ['groupId', 'cursor'],
          additionalProperties: false,
        },
      },
      async execute(input, context) {
        assertExecutionIdentity(context)
        const parsed = parseReadTaskGroupInput(input)
        const payload = parsed.groupId === null
          ? await store.listTaskGroups(context.sessionId!, parsed.cursor ?? undefined)
          : { taskGroup: await requireTaskGroup(store, context.sessionId!, parsed.groupId) }
        return {
          toolCallId: context.toolCallId,
          status: 'succeeded',
          output: JSON.stringify(payload),
          isTruncated: false,
          durationMs: 0,
        }
      },
    },
  ]
}

function assertExecutionIdentity(context: ToolContext): void {
  if (!context.sessionId || !context.runId) {
    throw Object.assign(new Error('任务组工具缺少受信会话或执行归属'), { code: 'INVALID_ARGUMENTS' })
  }
}

async function requireTaskGroup(store: SessionStore, sessionId: string, groupId: string) {
  const group = await store.getTaskGroup(sessionId, groupId)
  if (!group) {
    throw Object.assign(new Error('当前会话中不存在该任务组。'), { code: 'TASK_GROUP_NOT_FOUND' })
  }
  return group
}
