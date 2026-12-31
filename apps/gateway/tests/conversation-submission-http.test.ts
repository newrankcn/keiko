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
  { name: '仅文件', attachmentIds: ['fil_' + crypto.randomUUID()] },
  { name: 'XML、截图、日志', attachmentIds: ['fil_' + crypto.randomUUID(), imageId, 'fil_' + crypto.randomUUID()] },
  { name: '仅批注引用', references: [reference] },
  { name: '图片与批注引用', attachmentIds: [imageId], references: [reference] },
]

/** 使用真实 HTTP 路由和请求解析；运行时与队列服务替身只用于观察实际交接的输入。 */
function setup() {
  const app = Fastify()
  registerGatewayResponses(app)
  const store = { getSession: vi.fn<SessionStore['getSession']>().mockResolvedValue(session),
    getRun: vi.fn().mockResolvedValue({ id: run.runId, sessionId: session.id }),
    assertSessionUsable: vi.fn<SessionStore['assertSessionUsable']>().mockResolvedValue(undefined) } as unknown as SessionStore
  const start = vi.fn<TaskRuntime['start']>().mockResolvedValue(run)
  const reopen = vi.fn<TaskRuntime['reopen']>().mockResolvedValue(run)
  const submit = vi.fn<SessionInputService['submit']>().mockResolvedValue(inputRef)
  const edit = vi.fn<SessionInputService['edit']>().mockResolvedValue(undefined)
  const snapshot = vi.fn<SessionInputService['snapshot']>().mockResolvedValue(queue)
  registerRunRoutes(app, { store, runtime: { start, reopen } as unknown as TaskRuntime })
  registerSessionInputRoutes(app, { submit, snapshot, edit } as unknown as SessionInputService, store)
  const post = (route: 'runs' | 'inputs', payload: StartRunRequest) => app.inject({
    method: 'POST', url: `/v1/sessions/${session.id}/${route}`, payload, headers: { 'idempotency-key': key },
  })
  const replace = (route: 'runs' | 'inputs', payload: StartRunRequest) => app.inject({
    method: 'POST', headers: { 'idempotency-key': key },
    url: route === 'runs' ? `/v1/runs/${run.runId}/input` : `/v1/sessions/${session.id}/inputs/${inputRef}`,
    payload: route === 'runs' ? payload : { ...payload, revision: 2 },
  })
  return { app, post, replace, start, submit, reopen, edit }
}

describe.each([
  { name: '直接发送', route: 'runs' },
  { name: '排队发送', route: 'inputs' },
] as const)('对话 HTTP：$name', ({ route }) => {
  it('接收和编辑均按未裁剪的正文校验位置，保留同位置顺序和命令边界', async () => {
    const { app, post, replace, start, submit, reopen, edit } = setup()
    try {
      const input = '  🐋/plan 任务\n '
      const commandSpans = [{ start: 4, end: 9 }]
      const references = [0, 4, 4, 9, input.length].map((offset, i) => ({ ...reference, id: `r_${i}`, offset }))
      const payload = { input, references, commandSpans, attachmentIds: [] }
      expect((await post(route, payload)).statusCode).toBe(202)
      expect((await replace(route, payload)).statusCode).toBe(route === 'runs' ? 202 : 200)
      if (route === 'runs') {
        expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...payload, allowExplicitFullAccess: false }))
        expect(reopen).toHaveBeenCalledExactlyOnceWith(run.runId, { ...payload, kind: 'edit', idempotencyKey: key }, { allowExplicitFullAccess: false })
      } else {
        expect(submit).toHaveBeenCalledExactlyOnceWith(session.id, payload, key, undefined)
        expect(edit).toHaveBeenCalledExactlyOnceWith(session.id, inputRef, 2, payload, undefined)
      }
    } finally { await app.close() }
  })

  it('非法位置在交给运行时或队列前即被拒绝，不丢弃位置后重试', async () => {
    const { app, post, replace, start, submit, reopen, edit } = setup()
    try {
      for (const offset of [1, 3, 99]) {
        const payload = { input: '🐋/plan 任务', commandSpans: [{ start: 2, end: 7 }], references: [{ ...reference, offset }] }
        for (const send of [post, replace]) {
          const response = await send(route, payload)
          expect(response.statusCode).toBe(400)
          expect(response.json()).toMatchObject({ code: getGatewayHttpError('INVALID_ARGUMENTS').code })
        }
      }
      for (const handler of [start, submit, reopen, edit]) expect(handler).not.toHaveBeenCalled()
    } finally { await app.close() }
  })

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
  ])('拒绝没有附件和引用的消息：$name', async ({ payload }) => {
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
