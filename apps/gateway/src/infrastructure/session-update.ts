import { parseSessionExecutionSettings, normalizeSessionTitle, isSessionMode, isAccessMode, type Session, type SessionStore } from '@keiko/protocol'

/** HTTP 与 Extension 共用会话偏好校验；未提交字段保留，空更新拒绝。 */
export async function updateSessionSettings(
  store: SessionStore,
  sessionId: string,
  input: unknown,
  expectedRevision?: string,
): Promise<Session | null> {
  const body = input as { title?: unknown; workDirectory?: unknown; modelId?: unknown; thinkingLevel?: unknown; mode?: unknown; permissionMode?: unknown } | undefined
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length ||
      Object.keys(body).some((key) => !['title', 'workDirectory', 'modelId', 'thinkingLevel', 'mode', 'permissionMode'].includes(key)) ||
      body.mode !== undefined && !isSessionMode(body.mode) ||
      body.permissionMode != null && !isAccessMode(body.permissionMode) ||
      body.title !== undefined && body.title !== null && typeof body.title !== 'string' ||
      body.workDirectory !== undefined && body.workDirectory !== null &&
        (typeof body.workDirectory !== 'string' || !body.workDirectory || body.workDirectory.length > 4096 || body.workDirectory.includes('\0'))) {
    throw Object.assign(new Error('Invalid Session settings'), { code: 'INVALID_ARGUMENTS' })
  }
  return store.updateSession(sessionId, {
    ...parseSessionExecutionSettings(body),
    ...(body.title !== undefined ? { title: normalizeSessionTitle(body.title as string | null, 120) } : {}),
    ...(body.workDirectory !== undefined ? { workDirectory: body.workDirectory as string | null } : {}),
    ...(body.mode !== undefined ? { mode: body.mode as NonNullable<Session['mode']> } : {}),
    ...(body.permissionMode !== undefined ? { permissionMode: body.permissionMode as Session['permissionMode'] } : {}),
  }, expectedRevision)
}
