import { Socket } from 'node:net'
import Database from 'better-sqlite3'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildKeikoSessionKey,
  DEFAULT_AGENT_LIMITS,
  type Message,
  type Run,
  type RunEvent,
  type Session,
  type SessionInputSnapshot,
} from '@keiko/protocol'
import {
  EVENT_STREAM_PROTOCOL,
  EVENT_STREAM_TICKET_PREFIX,
  type BrowserStateView,
  type EventStreamServerMessage,
} from '@keiko/protocol/gateway'
import { createGatewayTokenPrincipal } from '../src/infrastructure/rbac/auth-service.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { SqliteConversationEntries } from '../src/infrastructure/database/sqlite-conversation-entries.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { StorageFacade } from '../src/infrastructure/database/storage-facade.js'
import type { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import { PiConversationStore } from '@keiko/pi-runtime'
import { buildServer, type ServerDependencies } from '../src/transport/http/server.js'

const apps: FastifyInstance[] = []
const sockets: Socket[] = []
const dbs: Database.Database[] = []
const origin = 'http://127.0.0.1:16270'
const authorization = 'Bearer test-admin'

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const app of apps.splice(0)) await app.close()
  for (const db of dbs.splice(0)) db.close()
  vi.restoreAllMocks()
})

function sampleBrowserState(status: BrowserStateView['status'] = 'stopped'): BrowserStateView {
  return {
    status,
    restrictions: 'unverified',
    videoBackend: 'selkies',
    environment: null,
    install: {
      status: 'idle', source: 'china', customSourceConfigured: false, supported: true,
      targetVersion: null, targetBytes: null, installedVersion: null, progress: null,
      downloadedBytes: null, totalBytes: null, errorCode: null,
    },
    selection: { browserId: null },
    owner: { kind: 'idle', epoch: 1 },
    page: { epoch: 1, viewport: null },
    viewerCount: 0,
  }
}

/** 构造真实内存 SQLite 存储与 Fastify 服务，校验控制面多路复用 WS 全链路行为。 */
async function createEventStreamFixture(options?: {
  hasBrowserView?: boolean
  withBrowser?: boolean
  withInputs?: boolean
}) {
  const globalDb = new Database(':memory:')
  const agentDb = new Database(':memory:')
  dbs.push(globalDb, agentDb)
  migrateStorage(globalDb, 'global')
  migrateStorage(agentDb, 'agent')
  agentDb.pragma('foreign_keys = ON')

  const globalStore = {
    getDatabase: () => globalDb,
    getProject: async () => null,
  } as unknown as SqliteGlobalStore
  const manager = {
    listDatabases: () => [{ agentId: 'main' }],
    getDatabase: (agentId: string) => {
      if (agentId !== 'main') throw new Error(`Unknown agent: ${agentId}`)
      return agentDb
    },
    assertAvailable: (agentId: string) => {
      if (agentId !== 'main') throw new Error(`Unknown agent: ${agentId}`)
    },
    isOpen: (agentId: string) => agentId === 'main',
    isBlocked: () => false,
  } as unknown as import('../src/infrastructure/database/agent-store-manager.js').AgentStoreManager

  const facadeRef: { current?: StorageFacade } = {}
  const entries = new SqliteConversationEntries(manager, (agentId, notice) => {
    facadeRef.current?.notifyEventsCommitted(agentId, notice)
  })
  const content = new PiConversationStore(entries)
  const facade = new StorageFacade(
    globalStore,
    manager,
    new StorageCoordinator(),
    () => false,
    undefined,
    () => false,
    content,
  )
  facadeRef.current = facade
  const deletions = new Map<string, import('@keiko/protocol').SessionDeleteArgs>()
  facade.installSessionDeletions({
    find: (id) => deletions.get(id) ?? null,
    list: (agentId) => [...deletions.values()].filter((item) => item.agentId === agentId),
    prepare: (session, source, now) => {
      const args: import('@keiko/protocol').SessionDeleteArgs = {
        operationId: `del-${session.id}`,
        sessionId: session.id,
        agentId: session.agentId,
        sessionKey: session.sessionKey,
        session: {
          sessionKey: session.sessionKey,
          createdAt: session.createdAt,
        },
        creationKeyHashes: [],
        source,
        deletedAt: now,
      } as unknown as import('@keiko/protocol').SessionDeleteArgs
      deletions.set(session.id, args)
      return args
    },
    assertCreationKeyUnused: () => undefined,
  })

  const principal = createGatewayTokenPrincipal()
  if (options?.hasBrowserView === false) {
    principal.isAdmin = false
    principal.permissions = ['chat:write']
    principal.permissionSet = new Set(['chat:write'])
  }

  let tokenActive = true
  const authService = {
    authenticateBearerToken: (token: string) => (token === 'test-admin' && tokenActive ? principal : null),
    logout: vi.fn(() => { tokenActive = false }),
  }

  const browserListeners = new Set<(state: BrowserStateView) => void>()
  let browserState = sampleBrowserState('stopped')
  const managedBrowser = options?.withBrowser === false ? undefined : {
    get state() { return browserState },
    subscribe(listener: (state: BrowserStateView) => void) {
      browserListeners.add(listener)
      return () => browserListeners.delete(listener)
    },
    beginDrain: vi.fn(),
    disconnectAuthentication: vi.fn(),
  }

  let inputQueueRevision = 1
  const inputsService = options?.withInputs === false ? undefined : {
    snapshot: vi.fn(async (sessionId: string): Promise<SessionInputSnapshot> => ({
      sessionId,
      revision: inputQueueRevision,
      pausedReason: null,
      activeRunId: null,
      inputs: [],
    })),
  }

  const app = await buildServer({
    gatewayToken: 'test-admin',
    allowLocalBrowserDevelopmentOrigins: true,
    authService: authService as unknown as ServerDependencies['authService'],
    store: facade,
    inputs: inputsService as unknown as ServerDependencies['inputs'],
    managedBrowser: managedBrowser as unknown as ServerDependencies['managedBrowser'],
    workspaceService: { resolveWorkingDirectory: (dir: string) => dir } as unknown as ServerDependencies['workspaceService'],
    runtime: {} as ServerDependencies['runtime'],
    agentConfig: { id: 'main', workspace: '/agent', accessMode: 'auto' } as ServerDependencies['agentConfig'],
  })
  apps.push(app)

  const issueTicket = (headers: Record<string, string> = { authorization, origin }, payload?: unknown) =>
    app.inject({
      method: 'POST',
      url: '/v1/events/tickets',
      headers,
      ...(payload !== undefined ? { payload } : {}),
    })

  const getTicket = async () => {
    const res = await issueTicket()
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    return res.json().data.ticket as string
  }

  const connect = async (ticketValue: string, sourceOrigin = origin) => {
    const messages: EventStreamServerMessage[] = []
    let closeCode: number | null = null
    const socket = new Socket()
    sockets.push(socket)
    const ws = await app.injectWS('/v1/streams/events', {
      socket,
      headers: {
        origin: sourceOrigin,
        'sec-websocket-protocol': `${EVENT_STREAM_PROTOCOL}, ${EVENT_STREAM_TICKET_PREFIX}${ticketValue}`,
      },
    }, {
      onInit(conn) {
        conn.on('message', (data) => messages.push(JSON.parse(data.toString()) as EventStreamServerMessage))
        conn.on('close', (code) => { closeCode = code })
      },
    })
    return {
      ws,
      messages,
      get closeCode() { return closeCode },
      send(payload: unknown) { ws.send(JSON.stringify(payload)) },
    }
  }

  const createSession = async (id: string, title: string | null = null): Promise<Session> => {
    const session: Session = {
      id,
      sessionKey: buildKeikoSessionKey('main', `route-${id}`),
      agentId: 'main',
      projectId: null,
      workDirectory: null,
      modelId: null,
      thinkingLevel: null,
      title,
      mode: 'normal',
      createdAt: new Date(Date.parse('2026-01-01T00:00:00.000Z') + dbs.length * 1000).toISOString(),
      status: 'active',
      permissionMode: null,
      revision: '1',
    }
    return facade.createSession(session)
  }

  const startRun = async (session: Session, runId: string, createdAt: string): Promise<Run> => {
    const execution = {
      version: 1 as const,
      baseSessionKey: session.sessionKey,
      runtimeKey: session.sessionKey,
      origin: { kind: 'local' as const },
    }
    const run: Run = {
      id: runId,
      sessionId: session.id,
      agentId: session.agentId,
      input: `hello ${runId}`,
      status: 'running',
      modelTurns: 0,
      execution,
      createdAt,
      updatedAt: createdAt,
      result: null,
      errorReason: null,
    }
    const userMessage: Message = {
      id: `msg-${runId}`,
      sessionId: session.id,
      runId,
      role: 'user',
      content: run.input,
      createdAt,
    }
    const createdEvent: RunEvent = {
      runId,
      seq: 1,
      type: 'run.created',
      timestamp: createdAt,
      data: { runId, sessionId: session.id },
    }
    return facade.createRunAtomic({
      run,
      config: {
        agentId: session.agentId,
        modelId: 'openai/gpt-5',
        modelConfigFingerprint: 'fp-test',
        systemPrompt: '',
        accessPolicy: { mode: 'auto' },
        workingDirectory: {
          workDirectory: null,
          resolvedPath: '/agent',
          canonicalPath: '/agent',
          source: 'agent',
        },
        resourceAccess: { mode: 'auto', allowedRoots: ['/agent'] },
        toolVersions: {},
        execution,
        limits: DEFAULT_AGENT_LIMITS,
      } as unknown as import('@keiko/protocol').RunExecutionConfig,
      userMessage,
      createdEvent,
    })
  }

  return {
    app,
    facade,
    inputsService,
    principal,
    issueTicket,
    getTicket,
    connect,
    createSession,
    startRun,
    setBrowserState(next: BrowserStateView) {
      browserState = next
      for (const listener of browserListeners) listener(next)
    },
    bumpInputQueue() {
      inputQueueRevision++
      facade.notifyEventsCommitted('main', { affectsOverview: false, sessionIds: null })
    },
  }
}

describe('控制面多路复用 WebSocket（/v1/events/tickets + /v1/streams/events）', () => {
  it('严格校验票据鉴权、来源绑定与单次消费，并支持登出即时踢线', async () => {
    const fx = await createEventStreamFixture()

    expect((await fx.issueTicket({ origin })).statusCode).toBe(401)
    expect((await fx.issueTicket({ authorization, origin: 'https://evil.example' })).statusCode).toBe(403)
    expect((await fx.issueTicket({ authorization, origin }, { extra: 1 })).statusCode).toBe(400)

    const ticket = await fx.getTicket()
    // 跨 Origin 握手拒绝
    await expect(fx.connect(ticket, 'http://localhost:16270')).rejects.toThrow('Unexpected server response: 401')

    const client = await fx.connect(ticket)
    await vi.waitFor(() => expect(client.messages).toContainEqual({ type: 'ready' }))
    // 单次消费，重放旧票据拒绝
    await expect(fx.connect(ticket)).rejects.toThrow('Unexpected server response: 401')

    // 登出后服务端立刻以 4001 断开活跃 WS
    const logoutRes = await fx.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { authorization, origin },
      payload: {},
    })
    expect(logoutRes.statusCode).toBe(200)
    await vi.waitFor(() => expect(client.closeCode).toBe(4001))
  })

  it('单条连接同时复用概览、会话与浏览器状态频道，单频道错误不中断其他频道', async () => {
    const fx = await createEventStreamFixture({ hasBrowserView: false })
    const session = await fx.createSession('sess-1', '初始标题')

    const client = await fx.connect(await fx.getTicket())
    await vi.waitFor(() => expect(client.messages).toContainEqual({ type: 'ready' }))

    // 同时订阅概览、有效会话、不存在会话、无权限的浏览器状态
    client.send({ type: 'subscribe', subId: 'ov', channel: 'sessions.overview' })
    client.send({ type: 'subscribe', subId: 's1', channel: 'session', sessionId: session.id })
    client.send({ type: 'subscribe', subId: 'missing', channel: 'session', sessionId: 'no-such-session' })
    client.send({ type: 'subscribe', subId: 'bad-cursor', channel: 'session', sessionId: session.id, afterId: 'not-a-number' })
    client.send({ type: 'subscribe', subId: 'br', channel: 'browser.status' })

    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 'ov', event: 'overview.snapshot',
        data: expect.objectContaining({ index: 0, done: true }),
      }))
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 's1', event: 'session.snapshot',
        data: expect.objectContaining({ sessionId: session.id, latestRecordId: '0' }),
      }))
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'channel.error', subId: 'missing', code: 'SESSION_NOT_FOUND',
      }))
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'channel.error', subId: 'bad-cursor', code: 'INVALID_ARGUMENTS',
      }))
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'channel.error', subId: 'br', code: 'PERMISSION_DENIED',
      }))
    })

    // 其他频道依然保持活跃，更新标题立即推送到 ov
    await fx.facade.updateSession(session.id, { title: '重命名后标题' })
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 'ov', event: 'overview.changed',
        data: expect.objectContaining({ session: expect.objectContaining({ id: session.id, title: '重命名后标题' }) }),
      }))
    })
  })

  it('跨 Run 持续推流不断线、高频 text_delta 不唤醒概览、支持 afterId 续读与删会话清理', async () => {
    const fx = await createEventStreamFixture()
    const session = await fx.createSession('sess-stream', '流式会话')

    const overviewSpy = vi.fn()
    const unsubOverviewSpy = fx.facade.subscribeOverviewChanges(overviewSpy)

    const client = await fx.connect(await fx.getTicket())
    await vi.waitFor(() => expect(client.messages).toContainEqual({ type: 'ready' }))
    client.send({ type: 'subscribe', subId: 'ov', channel: 'sessions.overview' })
    client.send({ type: 'subscribe', subId: 's1', channel: 'session', sessionId: session.id })
    client.send({ type: 'subscribe', subId: 'br', channel: 'browser.status' })

    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({ type: 'event', subId: 's1', event: 'session.snapshot' }))
      expect(client.messages).toContainEqual(expect.objectContaining({ type: 'event', subId: 'br', event: 'browser.state' }))
    })

    // 启动 Run #1 并连续写入高频 text_delta，验证概览不被 delta 唤醒
    const run1 = await fx.startRun(session, 'run-1', '2026-01-01T00:01:00.000Z')
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 's1', event: 'run.event',
        data: expect.objectContaining({ runId: run1.id, type: 'run.created' }),
      }))
    })

    overviewSpy.mockClear()
    await fx.facade.appendEvents([
      { runId: run1.id, seq: 0, type: 'model.text_delta', timestamp: '2026-01-01T00:01:01.000Z', data: { delta: '你好' } },
      { runId: run1.id, seq: 0, type: 'model.text_delta', timestamp: '2026-01-01T00:01:02.000Z', data: { delta: '世界' } },
    ])
    await vi.waitFor(() => {
      const deltas = client.messages.filter((m) => m.type === 'event' && m.subId === 's1' && m.event === 'run.event' && m.data.type === 'model.text_delta')
      expect(deltas).toHaveLength(2)
    })
    expect(overviewSpy).not.toHaveBeenCalled()

    // 完成 Run #1，验证同一连接继续接收 Run #2 事件（终态不断流）
    await fx.facade.transitionRunStatus({
      runId: run1.id,
      fromStatuses: ['running'],
      toStatus: 'completed',
      event: { runId: run1.id, seq: 0, type: 'run.completed', timestamp: '2026-01-01T00:01:03.000Z', data: { output: '你好世界' } },
    })
    const run2 = await fx.startRun(session, 'run-2', '2026-01-01T00:02:00.000Z')
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 's1', event: 'run.event',
        data: expect.objectContaining({ runId: run2.id, type: 'run.created' }),
      }))
    })

    // 校验 GET /conversation 返回最新 latestRecordId，并用旧游标重订实现精确断点续读
    const convRes = await fx.app.inject({
      method: 'GET',
      url: `/v1/sessions/${session.id}/conversation`,
      headers: { authorization, origin },
    })
    expect(convRes.statusCode).toBe(200)
    const latestRecordId = convRes.json().data.latestRecordId as string
    expect(BigInt(latestRecordId)).toBeGreaterThan(0n)

    const allRunEvents = client.messages.filter(
      (m): m is Extract<EventStreamServerMessage, { type: 'event'; event: 'run.event' }> =>
        m.type === 'event' && m.subId === 's1' && m.event === 'run.event',
    )
    const midCursor = allRunEvents[1]!.cursor
    client.send({ type: 'subscribe', subId: 'replay', channel: 'session', sessionId: session.id, afterId: midCursor })
    await vi.waitFor(() => {
      const replayed = client.messages.filter(
        (m): m is Extract<EventStreamServerMessage, { type: 'event'; event: 'run.event' }> =>
          m.type === 'event' && m.subId === 'replay' && m.event === 'run.event',
      )
      expect(replayed.map((item) => item.cursor)).toEqual(allRunEvents.slice(2).map((item) => item.cursor))
    })

    // 校验队列快照与浏览器状态推送
    fx.bumpInputQueue()
    fx.setBrowserState(sampleBrowserState('running'))
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 's1', event: 'session.inputs',
        data: expect.objectContaining({ revision: 2 }),
      }))
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 'br', event: 'browser.state',
        data: expect.objectContaining({ status: 'running' }),
      }))
    })

    // 结束 Run #2 并删除会话：概览推送 overview.removed，会话频道推送 session.deleted
    await fx.facade.transitionRunStatus({
      runId: run2.id,
      fromStatuses: ['running'],
      toStatus: 'completed',
      event: { runId: run2.id, seq: 0, type: 'run.completed', timestamp: '2026-01-01T00:02:05.000Z', data: { output: 'done' } },
    })
    await fx.facade.deleteSession(session.id)
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual({
        type: 'event', subId: 'ov', event: 'overview.removed', data: { sessionId: session.id },
      })
      expect(client.messages).toContainEqual({
        type: 'event', subId: 's1', event: 'session.deleted', data: { sessionId: session.id },
      })
    })
    unsubOverviewSpy()
  })

  it('旧 SSE 端点保留兼容并输出规范反代无缓冲响应头', async () => {
    const fx = await createEventStreamFixture()
    const session = await fx.createSession('sess-sse', '兼容测试')
    const run = await fx.startRun(session, 'run-sse', '2026-01-01T00:03:00.000Z')
    await fx.facade.transitionRunStatus({
      runId: run.id,
      fromStatuses: ['running'],
      toStatus: 'completed',
      event: { runId: run.id, seq: 0, type: 'run.completed', timestamp: '2026-01-01T00:03:01.000Z', data: { output: 'ok' } },
    })

    const res = await fx.app.inject({
      method: 'GET',
      url: `/v1/runs/${run.id}/events?after=0`,
      headers: { authorization, origin, accept: 'text/event-stream' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8')
    expect(res.headers['cache-control']).toBe('no-cache, no-transform')
    expect(res.headers['x-accel-buffering']).toBe('no')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.body).toContain('event: run.completed')
  })

  it('纯流式 delta 批次仅触发事件增量拉取，不重查 session、inputQueue 或 currentTaskGroup', async () => {
    const fx = await createEventStreamFixture()
    const session = await fx.createSession('sess-delta-fast', 'Delta 快路径')
    const client = await fx.connect(await fx.getTicket())
    await vi.waitFor(() => expect(client.messages).toContainEqual({ type: 'ready' }))

    client.send({ type: 'subscribe', subId: 's1', channel: 'session', sessionId: session.id })
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({ type: 'event', subId: 's1', event: 'session.snapshot' }))
    })

    const run = await fx.startRun(session, 'run-delta', '2026-01-01T00:05:00.000Z')
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 's1', event: 'run.event',
        data: expect.objectContaining({ runId: run.id, type: 'run.created' }),
      }))
    })

    const getSessionSpy = vi.spyOn(fx.facade, 'getSession')
    const getTaskGroupSpy = vi.spyOn(fx.facade, 'getCurrentTaskGroup')
    fx.inputsService?.snapshot.mockClear()

    // 连续推送纯 text_delta 与 reasoning_delta 批次
    await fx.facade.appendEvents([
      { runId: run.id, seq: 0, type: 'model.reasoning_delta', timestamp: '2026-01-01T00:05:01.000Z', data: { delta: '思考' } },
      { runId: run.id, seq: 0, type: 'model.text_delta', timestamp: '2026-01-01T00:05:02.000Z', data: { delta: '回答' } },
    ])

    await vi.waitFor(() => {
      const deltaEvents = client.messages.filter(
        (m) => m.type === 'event' && m.subId === 's1' && m.event === 'run.event' &&
          (m.data.type === 'model.reasoning_delta' || m.data.type === 'model.text_delta'),
      )
      expect(deltaEvents).toHaveLength(2)
    })

    expect(fx.inputsService?.snapshot).not.toHaveBeenCalled()
    expect(getSessionSpy).not.toHaveBeenCalled()
    expect(getTaskGroupSpy).not.toHaveBeenCalled()

    // 非 delta 变更仍须同步控制面（队列快照与会话状态）
    fx.bumpInputQueue()
    await vi.waitFor(() => {
      expect(client.messages).toContainEqual(expect.objectContaining({
        type: 'event', subId: 's1', event: 'session.inputs',
        data: expect.objectContaining({ revision: 2 }),
      }))
    })
    expect(fx.inputsService?.snapshot).toHaveBeenCalledTimes(1)
    expect(getSessionSpy).toHaveBeenCalledTimes(1)
    expect(getTaskGroupSpy).toHaveBeenCalledTimes(1)
  })
})
