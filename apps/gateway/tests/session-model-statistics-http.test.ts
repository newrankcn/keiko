import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildKeikoSessionKey, DEFAULT_AGENT_LIMITS, NOOP_TELEMETRY,
  type ConversationReadSnapshot, type Session, type SessionStore, type TraceQueryPort,
} from '@keiko/protocol'
import { getGatewayHttpError } from '@keiko/protocol/gateway'
import { emptyModelStatistics, ModelStatisticsAccumulator } from '../src/infrastructure/telemetry/model-statistics.js'
import { SystemTelemetry } from '../src/infrastructure/telemetry/service.js'
import { TelemetryStorageClient } from '../src/infrastructure/telemetry/storage-client.js'
import { buildServer, type ServerDependencies } from '../src/transport/http/server.js'

const session: Session = {
  id: 'session-1', agentId: 'other', projectId: null, sessionKey: buildKeikoSessionKey('other', 'stats'),
  mode: 'normal', status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
}
const snapshot: ConversationReadSnapshot = {
  session, contextWindow: 16_000, activeRunId: null, nextCursor: 'older', currentTaskGroup: null, runs: [],
  inputQueue: { sessionId: session.id, revision: 1, pausedReason: null, inputs: [], activeRunId: null },
}
const statistics = emptyModelStatistics()
statistics.contextUsage.contextTokens = 1_250
statistics.contextUsage.measurement = 'usage'
statistics.contextUsage.modelCalls = 1
statistics.performance.averageFirstTokenMs = 250
const token = 'test-gateway-token'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function setup() {
  const getSession = vi.fn<SessionStore['getSession']>().mockImplementation(async (id) => id === session.id ? session : null)
  const getConversationSnapshot = vi.fn<SessionStore['getConversationSnapshot']>().mockResolvedValue(snapshot)
  const sessionStatistics = vi.fn<TraceQueryPort['sessionStatistics']>().mockResolvedValue(statistics)
  const telemetry = { ...NOOP_TELEMETRY, sessionStatistics, startSpan: vi.fn(NOOP_TELEMETRY.startSpan) }
  const app = await buildServer({
    store: { getSession, getConversationSnapshot } as unknown as SessionStore,
    runtime: {} as ServerDependencies['runtime'], workspaceService: {} as ServerDependencies['workspaceService'],
    agentConfig: { id: 'main', modelId: 'provider/model', workspace: '/workspace', accessMode: 'auto', limits: DEFAULT_AGENT_LIMITS },
    gatewayToken: token, telemetry: telemetry as unknown as ServerDependencies['telemetry'],
  })
  const get = (suffix: string, id = session.id, authenticated = true) => app.inject({
    method: 'GET', url: `/v1/sessions/${id}/${suffix}`, ...(authenticated ? { headers: { authorization: `Bearer ${token}` } } : {}),
  })
  return { app, get, getSession, getConversationSnapshot, sessionStatistics, telemetry }
}

describe('会话统计 HTTP', () => {
  it('验证鉴权和会话归属，不读取对话页，也不为统计读取自身采集 Span', async () => {
    const { app, get, getSession, getConversationSnapshot, sessionStatistics, telemetry } = await setup()
    try {
      expect((await get('model-statistics', session.id, false)).statusCode).toBe(401)
      expect(getSession).not.toHaveBeenCalled()
      const missing = await get('model-statistics', 'missing')
      expect(missing.statusCode).toBe(404)
      expect(missing.json()).toMatchObject({ code: getGatewayHttpError('SESSION_NOT_FOUND').code })
      expect(sessionStatistics).not.toHaveBeenCalled()

      const response = await get('model-statistics?agentId=main')
      expect(response.statusCode).toBe(200)
      expect(response.headers['cache-control']).toBe('no-store')
      expect(response.json()).toEqual({ code: 0, msg: 'success', data: { sessionId: session.id, ...statistics } })
      expect(sessionStatistics).toHaveBeenCalledExactlyOnceWith('other', session.id, { throwOnError: true })
      expect(getConversationSnapshot).not.toHaveBeenCalled()
      expect(telemetry.startSpan).not.toHaveBeenCalled()
    } finally { await app.close() }
  })

  it('显式跳过聚合只保留配置窗口；旧请求默认仍返回统计', async () => {
    const { app, get, getConversationSnapshot, sessionStatistics } = await setup()
    try {
      const skipped = await get('conversation?before=older&limit=1&includeStatistics=false')
      expect(skipped.statusCode).toBe(200)
      expect(skipped.json()).toMatchObject({ code: 0, data: { statisticsIncluded: false,
        contextUsage: { ...emptyModelStatistics().contextUsage, contextWindow: snapshot.contextWindow },
        performance: emptyModelStatistics().performance } })
      expect(getConversationSnapshot).toHaveBeenCalledExactlyOnceWith(session.id, 'older', 1)
      expect(sessionStatistics).not.toHaveBeenCalled()
      expect((await get('conversation?includeStatistics=0')).statusCode).toBe(400)
      expect(getConversationSnapshot).toHaveBeenCalledTimes(1)

      for (const path of ['conversation', 'conversation?includeStatistics=true']) {
        const included = (await get(path)).json().data
        expect(included).not.toHaveProperty('statisticsIncluded')
        expect(included.contextUsage).toEqual({ ...statistics.contextUsage, contextWindow: snapshot.contextWindow })
        expect(included.performance).toEqual(statistics.performance)
      }
      expect(sessionStatistics.mock.calls).toEqual([[session.agentId, session.id], [session.agentId, session.id]])
    } finally { await app.close() }
  })

  it('区分 503 与正常无样本，普通快照仍可用', async () => {
    const { app, get, sessionStatistics } = await setup()
    try {
      sessionStatistics.mockImplementation(async (_agentId, _sessionId, options) => {
        if (options?.throwOnError) throw Object.assign(new Error('TELEMETRY_BUSY'), { code: 'TELEMETRY_BUSY' })
        return emptyModelStatistics()
      })
      const busy = await get('model-statistics')
      expect(busy.statusCode).toBe(503)
      expect(busy.json()).toMatchObject({ code: getGatewayHttpError('TELEMETRY_BUSY').code })
      const regular = await get('conversation')
      expect(regular.statusCode).toBe(200)
      expect(regular.json()).toMatchObject({ code: 0, data: { contextUsage: { modelCalls: 0, contextTokens: null } } })

      sessionStatistics.mockRejectedValueOnce(Object.assign(new Error('TELEMETRY_UNAVAILABLE'), { code: 'TELEMETRY_UNAVAILABLE' }))
      const unavailable = await get('model-statistics')
      expect(unavailable.statusCode).toBe(503)
      expect(unavailable.json()).toMatchObject({ code: getGatewayHttpError('TELEMETRY_UNAVAILABLE').code })
      sessionStatistics.mockResolvedValueOnce(emptyModelStatistics())
      const empty = await get('model-statistics')
      expect(empty.statusCode).toBe(200)
      expect(empty.json()).toMatchObject({ code: 0, data: { sessionId: session.id, ...emptyModelStatistics() } })
    } finally { await app.close() }
  })
})

it('观测读取把本会话已经结束但未写入的 Span 交给原聚合路径，默认故障仍降级为空', async () => {
  vi.useFakeTimers()
  vi.spyOn(TelemetryStorageClient.prototype, 'start').mockResolvedValue(undefined)
  const request = vi.spyOn(TelemetryStorageClient.prototype, 'request').mockResolvedValue(undefined)
  const telemetry = new SystemTelemetry({ file: 'unused.sqlite', enabled: true, historyDays: 7,
    version: 'test', instanceId: 'test-instance', diagnostic: vi.fn() })
  try {
    const observe = (sessionId: string) => telemetry.startSpan('keiko.model.request', { scope: '@keiko/pi-runtime', attributes: {
      'keiko.agent.id': session.agentId, 'keiko.session.id': sessionId, 'keiko.model.finish_reason': 'stop',
      'keiko.model.first_token_ms': 250, 'keiko.model.total_tokens': 1_250,
    } })
    observe(session.id).end()
    observe('unrelated').end()
    const active = observe(session.id)
    request.mockImplementationOnce(async (_operation, input) => {
      const { memory } = input as { memory: Parameters<ModelStatisticsAccumulator['add']>[0][] }
      expect(memory).toHaveLength(1)
      const accumulator = new ModelStatisticsAccumulator(session.agentId, session.id)
      accumulator.add(memory[0]!)
      return accumulator.finish()
    })
    await expect(telemetry.sessionStatistics(session.agentId, session.id, { throwOnError: true })).resolves.toEqual(statistics)
    expect(request.mock.calls.map(([operation]) => operation)).toEqual(['sessionStatistics'])
    active.end()

    request.mockRejectedValueOnce(Object.assign(new Error('TELEMETRY_BUSY'), { code: 'TELEMETRY_BUSY' }))
    await expect(telemetry.sessionStatistics(session.agentId, session.id, { throwOnError: true })).rejects.toMatchObject({ code: 'TELEMETRY_BUSY' })
    request.mockRejectedValueOnce(new Error('Worker stopped'))
    await expect(telemetry.sessionStatistics(session.agentId, session.id, { throwOnError: true })).rejects.toMatchObject({ code: 'TELEMETRY_UNAVAILABLE' })
    request.mockRejectedValueOnce(new Error('Worker stopped'))
    await expect(telemetry.sessionStatistics(session.agentId, session.id)).resolves.toEqual(emptyModelStatistics())
  } finally { await telemetry.close() }
})
