import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { buildChannelSessionKey, buildKeikoSessionKey, DEFAULT_AGENT_LIMITS, type AccessMode, type Session, type SessionPlanPort, type SessionStore, type TaskRuntime } from '@keiko/protocol'
import { getGatewayHttpError, type ImplementSessionPlanResponse } from '@keiko/protocol/gateway'
import { registerGatewayResponses } from '../src/transport/http/response.js'
import { registerRunRoutes } from '../src/transport/http/routes/runs.js'

const id = 'sess_plan'
const planId = 'plan_abcdef01-1234-4567-8abc-0123456789ab'
const expectedRevision = 'a'.repeat(64)
const url = `/v1/sessions/${id}/plans/${planId}/implement`
const local: Session = { id, agentId: 'main', projectId: null, sessionKey: buildKeikoSessionKey('main', 'plan-submit'),
  mode: 'plan', revision: '4', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' }
const handle = { runId: 'run_1', sessionId: id, status: 'pending' as const }

function setup(session = local, accessMode: AccessMode = 'auto') {
  const app = Fastify()
  const registeredPermission = vi.fn()
  app.addHook('onRoute', (route) => {
    if (route.url === '/v1/sessions/:sessionId/plans/:planId/implement') registeredPermission(route.config?.requiredPermission)
  })
  registerGatewayResponses(app)
  const readSession = vi.fn<SessionStore['getSession']>().mockResolvedValue(session)
  const start = vi.fn<TaskRuntime['start']>().mockResolvedValue(handle)
  const planService: SessionPlanPort = { get: vi.fn(), list: vi.fn(), write: vi.fn() }
  registerRunRoutes(app, {
    store: { getSession: readSession, assertSessionUsable: vi.fn(async () => undefined) } as unknown as SessionStore,
    runtime: { start } as unknown as TaskRuntime,
    plans: planService,
    agentConfig: { id: 'main', modelId: 'test/model', accessMode, limits: DEFAULT_AGENT_LIMITS },
  })
  const post = (payload: Record<string, unknown> = { expectedRevision }, headers: Record<string, string> = { 'idempotency-key': 'once' }) =>
    app.inject({ method: 'POST', url, payload, headers })
  return { app, readSession, start, post, registeredPermission }
}

describe('方案实施 HTTP 入口', () => {
  it.each(['auto', 'full'] as const)('继承 %s 时可委托 Runtime 固化执行目标，不传聊天正文', async (accessMode) => {
    const { app, post, readSession, start, registeredPermission } = setup(local, accessMode)
    try {
      expect(registeredPermission).toHaveBeenCalledExactlyOnceWith('chat:write')
      const normal: Session = { ...local, mode: 'normal', revision: '5' }
      readSession.mockResolvedValueOnce(local).mockResolvedValueOnce(normal)
      const response = await post()
      expect(response.statusCode).toBe(202)
      expect(response.json<{ data: ImplementSessionPlanResponse }>().data).toEqual({ run: handle, session: normal })
      expect(start).toHaveBeenCalledExactlyOnceWith({ sessionId: id, input: '', planImplementation: { planId, revision: expectedRevision },
        execution: { version: 1, origin: { kind: 'local' }, runtimeKey: local.sessionKey, baseSessionKey: local.sessionKey },
        idempotencyKey: 'once', allowExplicitFullAccess: false })
    } finally { await app.close() }
  })

  it('无幂等键、非法修订或注入聊天正文均不提交', async () => {
    const { app, post, start } = setup()
    try {
      const requests = [post({ expectedRevision }, {}), post({ expectedRevision: '错误' }), post({ expectedRevision, input: '伪造消息' })]
      for (const response of await Promise.all(requests)) expect(response.statusCode).toBe(400)
      expect(start).not.toHaveBeenCalled()
    } finally { await app.close() }
  })

  it.each([
    { session: { ...local, permissionMode: 'full' as const }, code: 'PERMISSION_DENIED' },
    { session: { ...local, sessionKey: buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acct',
      peer: { kind: 'direct', id: 'peer' }, dmScope: 'per-account-channel-peer' }) }, code: 'SESSION_CHANNEL_MISMATCH' },
  ])('禁止未授权或非本地会话实施：$code', async ({ session, code }) => {
    const { app, post, start } = setup(session)
    try {
      const response = await post()
      const error = getGatewayHttpError(code)
      expect(response.statusCode).toBe(error.status)
      expect(response.json().code).toBe(error.code)
      expect(start).not.toHaveBeenCalled()
    } finally { await app.close() }
  })

  it.each(['PLAN_NOT_FOUND', 'PLAN_VERSION_CONFLICT', 'WORKSPACE_BUSY'])('保留运行时准入错误 %s', async (code) => {
    const { app, post, start } = setup()
    try {
      start.mockRejectedValueOnce(Object.assign(new Error(code), { code }))
      const response = await post()
      const error = getGatewayHttpError(code)
      expect(response.statusCode).toBe(error.status)
      expect(response.json().code).toBe(error.code)
    } finally { await app.close() }
  })
})
