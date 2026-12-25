import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { buildKeikoSessionKey, type Session, type SessionInputSnapshot, type SessionStore, type TaskRuntime } from '@keiko/protocol'
import { getGatewayHttpError, type StartRunRequest } from '@keiko/protocol/gateway'
import type { SessionInputService } from '../src/infrastructure/session-input-service.js'
import { registerGatewayResponses } from '../src/transport/http/response.js'
import { registerRunRoutes } from '../src/transport/http/routes/runs.js'
import { registerSessionInputRoutes } from '../src/transport/http/routes/session-inputs.js'

const session: Session = { id: 'sess_submission', agentId: 'main', projectId: null,
  sessionKey: buildKeikoSessionKey('main', 'submission'), mode: 'normal', revision: '1', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' }
const run = { runId: 'run_1', sessionId: session.id, status: 'pending' } as const
const queue: SessionInputSnapshot = { sessionId: session.id, revision: 2, activeRunId: null, pausedReason: null, inputs: [] }
const key = 'submit-once'
const inputRef = '1'
const imageId = 'img_00000000-0000-4000-8000-000000000001'
const reference = { id: 'ref_1', content: '  引用原文\n', comment: '补充验收条件。\n  保留缩进。' }
const contentCases = [
  { name: '仅图片', attachmentIds: [imageId] },
  { name: '仅批注引用', references: [reference] },
  { name: '图片与批注引用', attachmentIds: [imageId], references: [reference] },
]

/** 使用真实 HTTP 路由和请求解析；运行时与队列服务替身只用于观察实际交接的输入。 */
function setup() {
  const app = Fastify()
  registerGatewayResponses(app)
  const store = { getSession: vi.fn<SessionStore['getSession']>().mockResolvedValue(session),
    assertSessionUsable: vi.fn<SessionStore['assertSessionUsable']>().mockResolvedValue(undefined) } as unknown as SessionStore
  const start = vi.fn<TaskRuntime['start']>().mockResolvedValue(run)
  const submit = vi.fn<SessionInputService['submit']>().mockResolvedValue(inputRef)
  const snapshot = vi.fn<SessionInputService['snapshot']>().mockResolvedValue(queue)
  registerRunRoutes(app, { store, runtime: { start } as unknown as TaskRuntime })
  registerSessionInputRoutes(app, { submit, snapshot } as unknown as SessionInputService, store)
  const post = (route: 'runs' | 'inputs', payload: StartRunRequest) => app.inject({
    method: 'POST', url: `/v1/sessions/${session.id}/${route}`, payload, headers: { 'idempotency-key': key },
  })
  return { app, post, start, submit }
}

describe.each([
  { name: '直接发送', route: 'runs' },
  { name: '排队发送', route: 'inputs' },
] as const)('对话 HTTP：$name', ({ route }) => {
  it.each(contentCases)('接受空正文：$name', async ({ attachmentIds, references }) => {
    const { app, post, start, submit } = setup()
    try {
      const response = await post(route, { input: '', attachmentIds, references })
      expect(response.statusCode).toBe(202)
      const content = { input: '', attachmentIds: attachmentIds ?? [], references: references ?? [] }
      if (route === 'runs') {
        expect(response.json()).toMatchObject({ code: 0, data: { run } })
        expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...content, sessionId: session.id, idempotencyKey: key }))
      } else {
        expect(response.json()).toMatchObject({ code: 0, data: { inputRef } })
        expect(submit).toHaveBeenCalledExactlyOnceWith(session.id, content, key, undefined)
      }
    } finally { await app.close() }
  })

  it.each([
    { name: '空字符串', payload: { input: '' } },
    { name: '只有空白', payload: { input: ' \n\t', attachmentIds: [], references: [] } },
  ])('拒绝没有图片和引用的消息：$name', async ({ payload }) => {
    const { app, post, start, submit } = setup()
    try {
      const response = await post(route, payload)
      const error = getGatewayHttpError('INVALID_ARGUMENTS')
      expect(response.statusCode).toBe(400)
      expect(response.json()).toMatchObject({ code: error.code })
      expect(start).not.toHaveBeenCalled()
      expect(submit).not.toHaveBeenCalled()
    } finally { await app.close() }
  })
})
