/** 档案工具只接受固定职责，不接受文件路径或跨 Agent 标识。 */
export type AgentProfileKind = 'identity' | 'soul' | 'user'

/** 与普通文件、记忆工具分开授权的档案工具名称。 */
export const PROFILE_TOOL_NAMES = ['profile_get', 'profile_update'] as const

/** 专用入口返回完整正文及原始字节版本，用于保留既有内容并防止覆盖。 */
export interface AgentProfileDocument {
  kind: AgentProfileKind
  content: string
  revision: string
}

/** 每次只更新一份完整档案，多份修改分别报告实际提交结果。 */
export interface UpdateAgentProfileInput {
  kind: AgentProfileKind
  content: string
  expectedRevision: string
}

/** 仅成功持久化后返回新版本；unchanged 表示正文已经一致。 */
export interface AgentProfileMutationResult {
  kind: AgentProfileKind
  revision: string
  result: 'updated' | 'unchanged'
}
