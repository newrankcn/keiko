import type { AuthorizationDecision } from './approval.js'
import type { ToolEffect } from './tool.js'
import type { ExtensionToolProvider } from '../extension/runtime.js'

/** 内部安全事实不占公开事件序号，不进入正式消息或模型上下文。 */
export const TOOL_EXECUTION_CONTEXT_TYPE = 'tool.execution_context'

/** 调用主表之外的受信执行事实；已确认定义/分发身份固定，授权按真实决定追加。 */
export type ToolExecutionContext =
  | { version: 1; phase: 'definition'; toolVersion: string | null; effect: ToolEffect | null; extensionProvider: ExtensionToolProvider | null }
  | { version: 1; phase: 'dispatch'; mcp: { serverId: string; credentialVersion: number; configFingerprint: string } | null }
  | { version: 1; phase: 'authorization'; decision: AuthorizationDecision }

/** 严格解析内部快照；未知字段、版本或不完整身份均拒绝，不能降级成可重放调用。 */
export function parseToolExecutionContext(value: unknown): ToolExecutionContext {
  const fail = (): never => { throw Object.assign(new Error('Invalid tool execution context'), { code: 'STORAGE_CONSISTENCY_ERROR' }) }
  const object = (input: unknown): input is Record<string, unknown> => input !== null && typeof input === 'object' && !Array.isArray(input)
  const text = (input: unknown): input is string => typeof input === 'string' && input.length > 0
  const member = (input: unknown, values: readonly string[]): boolean => typeof input === 'string' && values.includes(input)
  const keys = (input: Record<string, unknown>, allowed: readonly string[]) => Object.keys(input).every((key) => allowed.includes(key))
  if (!object(value) || value.version !== 1) return fail()
  if (value.phase === 'definition') {
    if (!keys(value, ['version', 'phase', 'toolVersion', 'effect', 'extensionProvider']) ||
        !(value.toolVersion === null || text(value.toolVersion)) ||
        !(value.effect === null || member(value.effect, ['read', 'write', 'execute']))) return fail()
    const provider = value.extensionProvider
    if (provider !== null && (!object(provider) || !keys(provider, ['kind', 'extensionId', 'toolId', 'effect']) ||
        provider.kind !== 'extension' || !text(provider.extensionId) || !text(provider.toolId) ||
        !member(provider.effect, ['read', 'write', 'execute']) ||
        value.effect !== null && value.effect !== provider.effect)) return fail()
  } else if (value.phase === 'dispatch') {
    if (!keys(value, ['version', 'phase', 'mcp'])) return fail()
    const mcp = value.mcp
    if (mcp !== null && (!object(mcp) || !keys(mcp, ['serverId', 'credentialVersion', 'configFingerprint']) ||
        !text(mcp.serverId) || !Number.isSafeInteger(mcp.credentialVersion) || Number(mcp.credentialVersion) < 0 ||
        !text(mcp.configFingerprint))) return fail()
  } else if (value.phase === 'authorization') {
    const decision = value.decision
    if (!keys(value, ['version', 'phase', 'decision']) || !object(decision) ||
        !keys(decision, ['requestHash', 'mode', 'action', 'source', 'reasons', 'rulesVersion', 'approvalId']) ||
        !text(decision.requestHash) || !member(decision.mode, ['auto', 'full']) ||
        !member(decision.action, ['allow', 'ask', 'deny']) ||
        !member(decision.source, ['auto_mode', 'full_mode', 'tool_policy', 'human_approval', 'hard_constraint']) ||
        !Array.isArray(decision.reasons) || !decision.reasons.every(text) ||
        decision.rulesVersion !== undefined && !text(decision.rulesVersion) ||
        decision.approvalId !== undefined && !text(decision.approvalId)) return fail()
  } else return fail()
  return value as ToolExecutionContext
}
