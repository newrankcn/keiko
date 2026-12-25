import { afterEach, expect, it, vi } from 'vitest'
import { getGatewayHttpError } from '@keiko/protocol/gateway'
import { KeikoGatewayClient } from '../src/index.js'

const client = new KeikoGatewayClient({ baseUrl: 'http://127.0.0.1:16369/workbench', token: 'test-token' })
afterEach(() => vi.restoreAllMocks())

it('独立统计接口传递会话标识、鉴权与取消信号，快照的统计选项按原值编码', async () => {
  const sessionId = 'session/1'
  const statistics = { sessionId, contextUsage: { contextTokens: 600 }, performance: { averageFirstTokenMs: 500 } }
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data: statistics }))
    .mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data: { sessionId, statisticsIncluded: false } }))
  const { signal } = new AbortController()
  await expect(client.getSessionModelStatistics(sessionId, signal)).resolves.toEqual(statistics)
  await client.getConversation(sessionId, { before: 'older+page', limit: 2, includeStatistics: false }, signal)

  const [modelStatistics, conversation] = fetch.mock.calls.map(([url]) => new URL(String(url)))
  expect(modelStatistics?.pathname).toBe('/workbench/v1/sessions/session%2F1/model-statistics')
  expect(modelStatistics?.search).toBe('')
  expect(conversation?.pathname).toBe('/workbench/v1/sessions/session%2F1/conversation')
  expect(Object.fromEntries(conversation!.searchParams)).toEqual({ before: 'older+page', limit: '2', includeStatistics: 'false' })
  for (const [, request] of fetch.mock.calls) {
    expect(request?.signal).toBe(signal)
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer test-token')
  }
})

it.each(['TELEMETRY_BUSY', 'TELEMETRY_UNAVAILABLE', 'ROUTE_NOT_FOUND'])('保留统计接口错误码 %s', async (code) => {
  const error = getGatewayHttpError(code)
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(
    { code: error.code, msg: error.message, data: null }, { status: error.status },
  ))
  await expect(client.getSessionModelStatistics('session-1')).rejects.toMatchObject({ code, status: error.status })
})
