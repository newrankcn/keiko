import { stringifyStorageJson } from './sqlite-value-validation.js'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { TOOL_EXECUTION_CONTEXT_TYPE, parseToolExecutionContext,
  type SessionStore, type ToolExecutionContext, type ToolInvocationRecord } from '@keiko/protocol'
import { assertStoredRecord, insertStoredRecord } from './sqlite-record-validation.js'

type InvocationInput = Parameters<SessionStore['recordToolInvocation']>[0]

/** 来源检查只接受完整原生 Assistant 中唯一的工具声明。 */
function toolOriginPredicate(alias: string, callId: string): string {
  return `(json_extract(${alias}.data, '$.type') = 'message'
    AND json_extract(${alias}.data, '$.message.role') = 'assistant'
    AND coalesce(json_extract(${alias}.data, '$.message.stopReason'), '') NOT IN ('error', 'aborted')
    AND (SELECT count(*) FROM json_each(${alias}.data, '$.message.content') c
      WHERE json_extract(c.value, '$.type') = 'toolCall' AND json_extract(c.value, '$.id') = ${callId}) = 1)`
}

/** 仅从已提交的 Assistant 提交引用定位来源，不能扫描时间邻近记录猜测。 */
const TOOL_COMMITTED_ORIGINS_SQL = `SELECT DISTINCT b.id FROM run_events e
  JOIN run_events source ON source.id = CAST(json_extract(e.data, '$.messageCommit.sourceRef') AS INTEGER)
  JOIN run_events b ON b.id = coalesce(CAST(json_extract(source.data, '$.data.reference') AS INTEGER), source.id)
  WHERE e.session_id = @sessionId AND e.run_id = @runId AND e.type = 'message.committed' AND json_extract(e.data, '$.messageCommit.role') = 'assistant'
    AND EXISTS (SELECT 1 FROM json_each(e.data, '$.messageCommit.toolNames') names WHERE names.key = @toolCallId)
    AND b.run_id = @runId AND b.session_id = @sessionId AND b.entry_id IS NOT NULL
    AND ${toolOriginPredicate('b', '@toolCallId')}`

/** 查询层的内部 JSON 槽；必须经 Protocol 解析，不把未校验 JSON 当作执行许可。 */
export interface ToolContextSelection {
  definitionContext: string | null
  dispatchContext: string | null
  authorizationContext: string | null
}

/** 从定点关联投影当前工具调用契约，运行时无需依赖物理表中的供应方专用列。 */
export function projectToolContexts(row: ToolContextSelection): Pick<ToolInvocationRecord,
  'toolVersion' | 'effect' | 'extensionProvider' | 'mcpServerId' | 'mcpCredentialVersion' | 'mcpConfigFingerprint' | 'authorization'> {
  const definition = row.definitionContext ? parseToolExecutionContext(JSON.parse(row.definitionContext)) : null
  const dispatch = row.dispatchContext ? parseToolExecutionContext(JSON.parse(row.dispatchContext)) : null
  const authorization = row.authorizationContext ? parseToolExecutionContext(JSON.parse(row.authorizationContext)) : null
  if (definition?.phase !== 'definition' || dispatch && dispatch.phase !== 'dispatch' ||
      authorization && authorization.phase !== 'authorization') throw consistencyError('Tool context phase is missing or mismatched')
  return {
    toolVersion: definition.toolVersion, effect: definition.effect, extensionProvider: definition.extensionProvider,
    mcpServerId: dispatch?.mcp?.serverId ?? null,
    mcpCredentialVersion: dispatch?.mcp?.credentialVersion ?? null,
    mcpConfigFingerprint: dispatch?.mcp?.configFingerprint ?? null,
    authorization: authorization?.decision ?? undefined,
  }
}

/** 来源来自原始输入或正式 Assistant 提交；必须唯一，不以最新消息或相近时间推断。 */
export function resolveToolOrigin(db: Database.Database, runId: string, sessionId: string, toolCallId: string, inputRef: string): string {
  const direct = db.prepare(`SELECT CAST(b.id AS TEXT) AS eventId FROM run_events b
    WHERE b.id = CAST(@inputRef AS INTEGER) AND b.entry_id IS NOT NULL AND b.run_id = @runId
      AND b.session_id = @sessionId AND ${toolOriginPredicate('b', '@toolCallId')}`)
    .get({ runId, sessionId, toolCallId, inputRef }) as { eventId: string } | undefined
  if (direct) return direct.eventId
  const rows = db.prepare(`SELECT CAST(id AS TEXT) AS eventId FROM (${TOOL_COMMITTED_ORIGINS_SQL}) LIMIT 2`)
    .all({ runId, sessionId, toolCallId }) as Array<{ eventId: string }>
  if (rows.length !== 1) throw consistencyError(`Tool call has no unambiguous Assistant origin: ${toolCallId}`)
  return rows[0]!.eventId
}

/** 定义首次补齐、不可变分发身份和授权变化都参与调用方现有的同一 SQLite 事务。 */
export function recordToolContexts(db: Database.Database, sessionId: string, invocationId: string, record: InvocationInput, timestamp: string): void {
  if (!db.inTransaction) throw consistencyError('Tool context requires the invocation transaction')
  const read = (phase: ToolExecutionContext['phase']) => {
    const rows = db.prepare(`SELECT CAST(id AS TEXT) AS id, data FROM run_events
      WHERE tool_invocation_id = ? AND session_id = ? AND type = ? ORDER BY id DESC LIMIT ?`)
      .all(invocationId, sessionId, `tool.execution_context.${phase}`, phase === 'authorization' ? 1 : 2) as { id: string; data: string }[]
    if (phase !== 'authorization' && rows.length > 1) throw consistencyError('Tool context identity is duplicated')
    const row = rows[0]
    if (!row) return null
    const context = parseToolExecutionContext(JSON.parse(row.data))
    if (context.phase !== phase) throw consistencyError('Stored tool context has another phase')
    return { ...row, context }
  }
  const append = (context: ToolExecutionContext) => {
    const envelope = { sessionId, runId: record.runId, toolInvocationId: invocationId, seq: null,
      type: TOOL_EXECUTION_CONTEXT_TYPE, timestamp, data: context }
    insertStoredRecord(db, envelope)
  }
  const prior = read('definition')
  const definition = prior?.context
  if (definition && definition.phase !== 'definition') throw consistencyError('Invalid tool definition context')
  const incoming = { toolVersion: record.toolVersion ?? null,
    effect: record.effect ?? record.extensionProvider?.effect ?? null, extensionProvider: record.extensionProvider ?? null }
  for (const key of ['toolVersion', 'effect', 'extensionProvider'] as const) {
    if (definition?.[key] != null && incoming[key] != null && !isDeepStrictEqual(definition[key], incoming[key])) {
      throw conflict('Tool definition context changed')
    }
  }
  const fixed = parseToolExecutionContext({ version: 1, phase: 'definition',
    toolVersion: definition?.toolVersion ?? incoming.toolVersion,
    effect: definition?.effect ?? incoming.effect, extensionProvider: definition?.extensionProvider ?? incoming.extensionProvider })
  if (!prior) append(fixed)
  else if (!isDeepStrictEqual(definition, fixed)) {
    assertStoredRecord(db, { sessionId, runId: record.runId, toolInvocationId: invocationId, seq: null,
      type: TOOL_EXECUTION_CONTEXT_TYPE, timestamp, data: fixed }, prior.id)
    db.prepare('UPDATE run_events SET data = ? WHERE id = CAST(? AS INTEGER)').run(stringifyStorageJson(fixed), prior.id)
  }
  if (record.status === 'running') {
    const hasMcp = record.mcpServerId != null || record.mcpCredentialVersion != null || record.mcpConfigFingerprint != null
    const dispatch = parseToolExecutionContext({ version: 1, phase: 'dispatch', mcp: hasMcp ? {
      serverId: record.mcpServerId, credentialVersion: record.mcpCredentialVersion, configFingerprint: record.mcpConfigFingerprint,
    } : null })
    const existing = read('dispatch')
    if (existing && !isDeepStrictEqual(existing.context, dispatch)) throw conflict('Tool dispatch identity changed')
    if (!existing) append(dispatch)
  }
  if (record.authorization) {
    const authorization = parseToolExecutionContext({ version: 1, phase: 'authorization', decision: record.authorization })
    if (!isDeepStrictEqual(read('authorization')?.context, authorization)) append(authorization)
  }
}

function consistencyError(message: string): Error {
  return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' })
}

function conflict(message: string): Error {
  return Object.assign(new Error(message), { code: 'TOOL_CALL_CONFLICT' })
}
