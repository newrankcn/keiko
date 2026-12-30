import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Socket } from 'node:net'
import { EVENT_STREAM_PROTOCOL, EVENT_STREAM_TICKET_PREFIX, type EventStreamServerMessage } from '@keiko/protocol/gateway'
import {
  buildAutomationSessionKey,
  type AgentCatalog,
  type AgentConfig,
  type Project,
  type Run,
  type RunHandle,
  type Session,
  type SessionDeleteArgs,
  type StartRunInput,
  type TaskRuntime,
} from '@keiko/protocol'
import { PiConversationStore, PiTaskRuntime } from '@keiko/pi-runtime'
import { WorkspaceService } from '@keiko/workspace'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { SqliteConversationEntries } from '../src/infrastructure/database/sqlite-conversation-entries.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { StorageFacade } from '../src/infrastructure/database/storage-facade.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { SessionInputService } from '../src/infrastructure/session-input-service.js'
import type { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import type { AgentStoreManager } from '../src/infrastructure/database/agent-store-manager.js'
import { RbacStore } from '../src/infrastructure/rbac/rbac-store.js'
import { AuthService } from '../src/infrastructure/rbac/auth-service.js'
import { AutomationStore } from '../src/infrastructure/automations/automation-store.js'
import { AutomationService } from '../src/infrastructure/automations/automation-service.js'
import { AutomationSchedulerWorker } from '../src/infrastructure/automations/automation-scheduler-worker.js'
import { buildServer } from '../src/transport/http/server.js'

const GATEWAY_TOKEN = 'test-automation-gateway-token-123456'
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

async function createHttpFixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-auto-http-')))
  const projectDir = path.join(dir, 'proj-a')
  fs.mkdirSync(projectDir, { recursive: true })

  const globalDb = new Database(':memory:')
  const mainAgentDb = new Database(':memory:')
  const fullAgentDb = new Database(':memory:')
  migrateStorage(globalDb, 'global')
  migrateStorage(mainAgentDb, 'agent')
  migrateStorage(fullAgentDb, 'agent')
  mainAgentDb.pragma('foreign_keys = ON')
  fullAgentDb.pragma('foreign_keys = ON')

  const projects = new Map<string, Project>()
  const globalStore = {
    getDatabase: () => globalDb,
    createProject: async (project: Project) => {
      const saved = { ...project, revision: '1' }
      projects.set(saved.id, saved)
      return saved
    },
    getProject: async (id: string) => projects.get(id) ?? null,
    listProjects: async () => [...projects.values()],
    updateProject: async () => null,
    deleteProject: async (id: string) => projects.delete(id),
  } as unknown as SqliteGlobalStore

  const manager = {
    listDatabases: () => [{ agentId: 'main' }, { agentId: 'full-agent' }],
    getDatabase: (agentId: string) => (agentId === 'full-agent' ? fullAgentDb : mainAgentDb),
    assertAvailable: () => undefined,
    isOpen: () => true,
    isBlocked: () => false,
  } as unknown as AgentStoreManager

  const entries = new SqliteConversationEntries(manager, () => undefined)
  const content = new PiConversationStore(entries)
  const activeExecutors = new Set<string>()
  const coordinator = new StorageCoordinator()
  let followupRuntime: PiTaskRuntime | undefined
  const facade = new StorageFacade(
    globalStore,
    manager,
    coordinator,
    (sessionId) => activeExecutors.has(sessionId) || Boolean(followupRuntime?.isSessionActive(sessionId)),
    undefined,
    (sessionId) => Boolean(followupRuntime?.isSessionPreparing(sessionId)),
    content,
  )
  const deletions = new Map<string, SessionDeleteArgs>()
  facade.installSessionDeletions({
    find: (id) => deletions.get(id) ?? null,
    list: () => [...deletions.values()],
    prepare: (session: Session, source, now) => {
      const args: SessionDeleteArgs = {
        operationId: `del-${session.id}`,
        sessionId: session.id,
        agentId: session.agentId,
        sessionKey: session.sessionKey,
        session: { sessionKey: session.sessionKey, createdAt: session.createdAt },
        creationKeyHashes: [],
        source,
        deletedAt: now,
      }
      deletions.set(session.id, args)
      return args
    },
    discard: (id) => { deletions.delete(id) },
    schedule: () => undefined,
  })

  const rbacStore = new RbacStore(globalDb)
  const authService = new AuthService({
    store: rbacStore,
    instanceId: 'inst-auto-http',
    gatewayToken: GATEWAY_TOKEN,
  })
  const adminBoot = await authService.bootstrapAdmin({
    username: 'admin',
    nickname: 'Admin',
    password: 'Password123!',
  })
  const autoRole = rbacStore.createRole({
    id: 'auto_operator',
    name: '自动化操作员',
    permissions: ['automation:manage', 'chat:write', 'chat:approve'],
  })
  const operatorUser = await authService.createUser({
    username: 'operator',
    nickname: 'Operator',
    password: 'Password123!',
    roleIds: [autoRole.id],
  })
  const operatorLogin = await authService.login('operator', 'Password123!')

  const autoAgent: AgentConfig = {
    id: 'main',
    name: 'Main Auto Agent',
    modelId: 'openai/gpt-5',
    workspace: dir,
    accessMode: 'auto',
  }
  const fullAgent: AgentConfig = {
    id: 'full-agent',
    name: 'Full Access Agent',
    modelId: 'openai/gpt-5',
    workspace: dir,
    accessMode: 'full',
  }
  const agentsMap = new Map<string, AgentConfig>([
    [autoAgent.id, autoAgent],
    [fullAgent.id, fullAgent],
  ])
  const agents: AgentCatalog = {
    get: (id) => agentsMap.get(id),
    has: (id) => agentsMap.has(id),
    values: () => agentsMap.values(),
  }

  const workspaceService = new WorkspaceService({ excludedRoots: [] })
  let prepareFollowup: (() => Promise<void>) | undefined
  function renewRuntime() {
    type RuntimeArgs = ConstructorParameters<typeof PiTaskRuntime>
    followupRuntime = new PiTaskRuntime(facade, {
      get: () => undefined, getNames: () => [], getVersions: () => ({}), snapshotExtensions: async () => [],
    } as unknown as RuntimeArgs[1], workspaceService, agents, {} as RuntimeArgs[4], {
      hasModel: () => true, getModelConfigFingerprint: () => 'fp', getContextWindow: () => 2048,
      resolve: async () => {
        await prepareFollowup?.()
        return { model: { id: 'gpt-5', input: ['text'], reasoning: false } }
      },
    } as unknown as RuntimeArgs[5])
    // 使用真实 Runtime 受理、回执与配置准备；让测试掌握执行段何时结束，不请求模型。
    vi.spyOn(followupRuntime as unknown as { spawn: () => Promise<void> }, 'spawn').mockResolvedValue(undefined)
  }
  renewRuntime()
  let holdOriginalExecutor = false
  let runCounter = 0
  const runtime = {
    start: async (input: StartRunInput): Promise<RunHandle> => {
      if (input.execution.origin.kind === 'local') return followupRuntime!.start(input)
      const session = await facade.getSession(input.sessionId)
      if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
      const runId = input.runId ?? `run_${++runCounter}`
      const existing = await facade.getRun(runId)
      if (existing) {
        return { runId: existing.id, sessionId: existing.sessionId, status: existing.status, createdAt: existing.createdAt }
      }
      const now = new Date().toISOString()
      const run: Run = {
        id: runId,
        sessionId: session.id,
        agentId: session.agentId,
        status: 'completed',
        input: input.input,
        execution: input.execution,
        modelTurns: 1,
        createdAt: now,
        updatedAt: now,
        result: `done:${input.input}`,
        errorReason: null,
      }
      await facade.createRunAtomic({
        run,
        config: {
          agentId: session.agentId,
          modelId: 'openai/gpt-5',
          modelConfigFingerprint: 'fp',
          systemPrompt: '',
          accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
          workingDirectory: { path: dir, workDirectory: null },
          resourceAccess: { version: 2, allowedRoots: [dir], autoAllowedRoots: [dir], excludedRoots: [], excludedRootExceptions: [], enabledTools: [], toolPolicy: {} },
          toolVersions: {},
          execution: input.execution,
          limits: { maxModelTurns: 0, toolTimeoutMs: 30_000, approvalTimeoutMs: 60_000 },
        },
        userMessage: {
          id: `msg_${runId}`,
          sessionId: session.id,
          runId,
          recordId: '0',
          role: 'user',
          content: input.input,
          createdAt: now,
        },
        createdEvent: {
          runId,
          seq: 1,
          type: 'run.created',
          timestamp: now,
          data: {
            runId,
            sessionId: session.id,
            ...(input.execution.origin.kind === 'automation' ? {
              automation: {
                automationId: input.execution.origin.automationId,
                triggerId: input.execution.origin.triggerId,
                source: input.execution.origin.source,
              },
            } : {}),
          },
        },
      })
      if (holdOriginalExecutor) activeExecutors.add(session.id)
      return { runId, sessionId: session.id, status: 'completed', createdAt: now }
    },
    reopen: (...args: Parameters<TaskRuntime['reopen']>) => followupRuntime!.reopen(...args),
    cancel: async (runId: string): Promise<RunHandle> => {
      const r = await facade.getRun(runId)
      return { runId, sessionId: r?.sessionId ?? '', status: 'cancelled', createdAt: r?.createdAt ?? new Date().toISOString() }
    },
  } as unknown as TaskRuntime

  const automationStore = new AutomationStore(globalDb)
  const automationService = new AutomationService({
    store: automationStore,
    rbacStore,
    sessionStore: facade,
    agents,
    defaultAgentId: 'main',
    runtime,
    readOriginalRun: (session, runId) => facade.readAutomationRunState(session, runId),
    assertSessionsDeletable: (sessionIds) => facade.assertAutomationSessionsDeletable(sessionIds),
    syncSessionTitle: (sessionId, title) => facade.syncAutomationSessionTitle(sessionId, title),
    isModelAvailable: () => true,
  })
  const worker = new AutomationSchedulerWorker({
    store: automationStore,
    service: automationService,
    sessionStore: facade,
    runtime,
    isSessionExecutorActive: async (sessionId) => activeExecutors.has(sessionId),
  })
  facade.setAutomationGuards({
    assertProjectDeletable: (projectId) => automationService.assertProjectDeletable(projectId),
    prepareSessionDeletion: (sessionId, sessionKey) => automationService.prepareAutomationSessionDeletion(sessionId, sessionKey),
    assertFollowupAdmission: (session, operatorId, mode) => automationService.assertFollowupAdmission(session, operatorId, mode),
  })

  const inputs = new SessionInputService(manager, facade, coordinator, content, () => runtime,
    (sessionId) => activeExecutors.has(sessionId), () => undefined)
  const server = await buildServer({
    store: facade,
    workspaceService,
    inputs,
    runtime,
    agentConfig: autoAgent,
    agents,
    authService,
    gatewayToken: GATEWAY_TOKEN,
    requireAuth: true,
    automations: automationService,
  })

  cleanups.push(async () => {
    await server.close()
    globalDb.close()
    mainAgentDb.close()
    fullAgentDb.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const operatorPrincipal = authService.authenticateBearerToken(operatorLogin.token)!

  return {
    server,
    mainAgentDb,
    authService,
    activeExecutors,
    renewRuntime,
    holdOriginalExecutor: (hold: boolean) => { holdOriginalExecutor = hold },
    setPrepareFollowup: (prepare?: () => Promise<void>) => { prepareFollowup = prepare },
    projectDir,
    facade,
    globalStore,
    rbacStore,
    automationStore,
    automationService,
    worker,
    adminToken: adminBoot.token,
    operatorToken: operatorLogin.token,
    operatorPrincipal,
    operatorUser,
    autoAgent,
    fullAgent,
  }
}

async function runIsolated(fx: Awaited<ReturnType<typeof createHttpFixture>>, ruleId?: string) {
  if (!ruleId) {
    const create = await fx.server.inject({ method: 'POST', url: '/v1/automations', headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: { title: '独立巡检', description: '输出巡检结果', sessionMode: 'isolated',
        schedule: { kind: 'interval', every: 10, unit: 'minute' }, timeZone: 'UTC' } })
    expect(create.statusCode).toBe(201)
    ruleId = create.json().data.automation.id as string
  }
  const { log } = await fx.automationService.runNow(fx.operatorPrincipal, ruleId)
  await fx.worker.tick()
  await fx.worker.tick()
  const execution = fx.automationStore.getLog(log.id)!
  expect(execution.sessionId).toBeTruthy()
  expect(execution.runId).toBeTruthy()
  return { ruleId, log: execution, sessionId: execution.sessionId!, runId: execution.runId! }
}

function sendFollowup(fx: Awaited<ReturnType<typeof createHttpFixture>>, sessionId: string, key: string, payload: object, token = fx.operatorToken) {
  return fx.server.inject({ method: 'POST', url: `/v1/sessions/${sessionId}/runs`,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': key }, payload })
}

describe('Automation HTTP lifecycle, RBAC, deletion guards, and recovery', () => {
  it('blocks gateway-token with 403 AUTOMATION_REAL_USER_REQUIRED and enforces chat:full_access for full agents', async () => {
    const fx = await createHttpFixture()

    // gateway-token 禁止访问自动化管理路由
    const gwResp = await fx.server.inject({
      method: 'GET',
      url: '/v1/automations',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
    })
    expect(gwResp.statusCode).toBe(403)
    expect(gwResp.json<{ code: number }>().code).toBe(52712)

    // 缺少 chat:full_access 的操作员无法在 Full 模式 Agent 上创建自动化
    const deniedFull = await fx.server.inject({
      method: 'POST',
      url: '/v1/automations',
      headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: {
        title: '高危定时任务',
        description: '需要 Full 权限',
        agentId: 'full-agent',
        schedule: { kind: 'interval', every: 30, unit: 'minute' },
        timeZone: 'Asia/Shanghai',
      },
    })
    expect(deniedFull.statusCode).toBe(403)

    // 管理员（具备 chat:full_access）可以创建
    const okFull = await fx.server.inject({
      method: 'POST',
      url: '/v1/automations',
      headers: { authorization: `Bearer ${fx.adminToken}` },
      payload: {
        title: '管理员 Full 任务',
        description: '允许创建',
        agentId: 'full-agent',
        schedule: { kind: 'interval', every: 30, unit: 'minute' },
        timeZone: 'Asia/Shanghai',
      },
    })
    expect(okFull.statusCode).toBe(201)
  })

  it('runs reuse & isolated modes, projects channel=automation, blocks normal chat on automation session, and enforces deletion guards', async () => {
    const fx = await createHttpFixture()

    // 注册项目
    const project = await fx.globalStore.createProject({
      id: 'prj_auto_1',
      name: '巡检项目',
      directory: fx.projectDir,
      additionalDirectories: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    // 1. 创建 reuse 规则（关联项目）
    const createResp = await fx.server.inject({
      method: 'POST',
      url: '/v1/automations',
      headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: {
        title: '每日巡检',
        description: '第一轮任务指令',
        agentId: 'main',
        projectId: project.id,
        sessionMode: 'reuse',
        schedule: { kind: 'cron', expression: '0 9 * * *' },
        timeZone: 'Asia/Shanghai',
        initialStatus: 'enabled',
      },
    })
    expect(createResp.statusCode).toBe(201)
    const auto = createResp.json<{ data: { automation: { id: string; revision: string } } }>().data.automation

    // 立即运行第 1 轮并派发
    const run1Resp = await fx.server.inject({
      method: 'POST',
      url: `/v1/automations/${auto.id}/run-now`,
      headers: { authorization: `Bearer ${fx.operatorToken}` },
    })
    expect(run1Resp.statusCode).toBe(202)
    await fx.worker.tick()
    await fx.worker.tick()

    // 校验会话列表投影 channel = 'automation' 且 capabilities.isAutomation = true
    const sessionsResp = await fx.server.inject({
      method: 'GET',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${fx.operatorToken}` },
    })
    expect(sessionsResp.statusCode).toBe(200)
    const sessions = sessionsResp.json<{ data: { sessions: Array<{ id: string; channel?: string | null; capabilities: { isAutomation?: boolean; canStartRun: boolean; automationId?: string } }> } }>().data.sessions
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.channel).toBe('automation')
    expect(sessions[0]!.capabilities).toMatchObject({
      canStartRun: false,
      isAutomation: true,
      automationId: auto.id,
    })
    const reuseSessionId = sessions[0]!.id

    // 普通聊天与会话编辑接口拒绝自动化专属会话
    const normalRunResp = await fx.server.inject({
      method: 'POST',
      url: `/v1/sessions/${reuseSessionId}/runs`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'idempotency-key': 'k1' },
      payload: { input: '偷跑普通聊天' },
    })
    expect(normalRunResp.statusCode).toBeGreaterThanOrEqual(400)

    const updateSessionResp = await fx.server.inject({
      method: 'POST',
      url: `/v1/sessions/${reuseSessionId}`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'if-match': '"1"' },
      payload: { title: '试图篡改标题' },
    })
    expect(updateSessionResp.statusCode).toBe(400)

    // 删项目联防：关联自动化时拦截返回 409 PROJECT_IN_USE
    const delProjBlocked = await fx.server.inject({
      method: 'DELETE',
      url: `/v1/projects/${project.id}`,
      headers: { authorization: `Bearer ${fx.adminToken}`, 'if-match': '"1"' },
    })
    expect(delProjBlocked.statusCode).toBe(409)

    // 启用态下手动删除专属会话被拦截
    const delSessBlocked = await fx.server.inject({
      method: 'DELETE',
      url: `/v1/sessions/${reuseSessionId}`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'if-match': '"1"' },
    })
    expect(delSessBlocked.statusCode).toBe(409)

    // 暂停后可经 DELETE /v1/automations/:id 一键清理规则、日志与专属会话，并解除项目删除阻塞
    const pauseResp = await fx.server.inject({
      method: 'POST',
      url: `/v1/automations/${auto.id}/pause`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'if-match': `"${auto.revision}"` },
    })
    expect(pauseResp.statusCode).toBe(200)
    const pausedAuto = pauseResp.json<{ data: { automation: { revision: string } } }>().data.automation
    const delAutoResp = await fx.server.inject({
      method: 'DELETE',
      url: `/v1/automations/${auto.id}`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'if-match': `"${pausedAuto.revision}"` },
    })
    expect(delAutoResp.statusCode).toBe(200)
    expect(await fx.facade.getSession(reuseSessionId)).toBeNull()

    const delProjOk = await fx.server.inject({
      method: 'DELETE',
      url: `/v1/projects/${project.id}`,
      headers: { authorization: `Bearer ${fx.adminToken}`, 'if-match': '"1"' },
    })
    expect(delProjOk.statusCode).toBe(200)

    // 2. isolated 模式（不指定项目 projectId = null）：两轮生成两个独立 Session
    const isoCreate = await fx.server.inject({
      method: 'POST',
      url: '/v1/automations',
      headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: {
        title: '独立输出任务',
        description: '无项目独立会话',
        agentId: 'main',
        projectId: null,
        sessionMode: 'isolated',
        schedule: { kind: 'interval', every: 10, unit: 'minute' },
        timeZone: 'UTC',
      },
    })
    expect(isoCreate.statusCode).toBe(201)
    const isoId = isoCreate.json<{ data: { automation: { id: string } } }>().data.automation.id

    await fx.server.inject({ method: 'POST', url: `/v1/automations/${isoId}/run-now`, headers: { authorization: `Bearer ${fx.operatorToken}` } })
    await fx.worker.tick()
    await fx.worker.tick()
    await fx.server.inject({ method: 'POST', url: `/v1/automations/${isoId}/run-now`, headers: { authorization: `Bearer ${fx.operatorToken}` } })
    await fx.worker.tick()
    await fx.worker.tick()

    const isoLogs = fx.automationStore.listLogsPage(isoId).logs
    expect(isoLogs).toHaveLength(2)
    expect(isoLogs[0]!.sessionId).not.toBe(isoLogs[1]!.sessionId)
    expect(isoLogs[0]!.runId).not.toBe(isoLogs[1]!.runId)
  })

  it('unlocks the same live session only after the scheduler settles its original Run', async () => {
    const fx = await createHttpFixture()
    fx.holdOriginalExecutor(true)
    const original = await runIsolated(fx)
    expect(original.log.status).toBe('running')
    expect((await fx.facade.getRun(original.runId))?.status).toBe('completed')
    expect((await sendFollowup(fx, original.sessionId, 'too-soon', { input: '还能补充什么？' })).statusCode).toBe(409)

    const ticket = await fx.server.inject({ method: 'POST', url: '/v1/events/tickets', headers: { authorization: `Bearer ${fx.operatorToken}` } })
    expect(ticket.statusCode).toBe(200)
    const socket = new Socket()
    const events: EventStreamServerMessage[] = []
    const ws = await fx.server.injectWS('/v1/streams/events', {
      socket, headers: { 'sec-websocket-protocol': `${EVENT_STREAM_PROTOCOL}, ${EVENT_STREAM_TICKET_PREFIX}${ticket.json().data.ticket}` },
    }, { onInit(conn) { conn.on('message', (data) => events.push(JSON.parse(data.toString()))) } })
    cleanups.push(() => { ws.terminate(); socket.destroy() })
    ws.send(JSON.stringify({ type: 'subscribe', subId: 'this-session', channel: 'session', sessionId: original.sessionId }))
    ws.send(JSON.stringify({ type: 'subscribe', subId: 'overview', channel: 'sessions.overview' }))
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: 'session.snapshot',
      data: expect.objectContaining({ capabilities: expect.objectContaining({ canStartRun: false, automationFollowup: 'not_ready' }) }) })))
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: 'overview.snapshot' })))

    fx.activeExecutors.delete(original.sessionId)
    await fx.worker.tick()
    expect(fx.automationStore.getLog(original.log.id)?.status).toBe('completed')
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: 'session.state',
      data: expect.objectContaining({ capabilities: expect.objectContaining({ canStartRun: false, automationFollowup: 'ready' }) }) })))
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: 'overview.changed',
      data: expect.objectContaining({ session: expect.objectContaining({ id: original.sessionId,
        capabilities: expect.objectContaining({ canStartRun: false, automationFollowup: 'ready' }) }) }) })))
  })

  it('admits one pure-text local Run and replays only the authorized operator receipt across a fresh runtime', async () => {
    const fx = await createHttpFixture()
    const original = await runIsolated(fx)
    const text = { input: '请解释巡检结果。' }
    expect(original.log.status).toBe('completed')
    expect((await sendFollowup(fx, original.sessionId, 'token', text, GATEWAY_TOKEN)).statusCode).toBe(403)
    await fx.authService.createUser({ username: 'other', nickname: 'Other', password: 'Password123!', roleIds: ['auto_operator'] })
    const otherToken = (await fx.authService.login('other', 'Password123!')).token
    expect((await sendFollowup(fx, original.sessionId, 'not-owner', text, otherToken)).statusCode).toBe(403)
    fx.autoAgent.accessMode = 'full'
    expect((await sendFollowup(fx, original.sessionId, 'no-full', text)).statusCode).toBe(403)
    fx.autoAgent.accessMode = 'auto'
    for (const payload of [{ input: '/plan 立即切换' }, { input: '/compact' }, { ...text, attachmentIds: [] }, { ...text, commandSpans: [] }]) {
      expect((await sendFollowup(fx, original.sessionId, 'invalid', payload)).statusCode).toBe(400)
    }

    const queue = new SqliteSessionInputs(fx.mainAgentDb)
    const staleRef = fx.mainAgentDb.transaction(() => queue.enqueue(original.sessionId, { input: '旧错误入队', attachmentIds: [] }, 'old'))()
    const invalidQueue = await fx.server.inject({ method: 'POST', url: `/v1/sessions/${original.sessionId}/inputs`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'idempotency-key': 'no-queue' }, payload: text })
    expect(invalidQueue.statusCode).toBe(400)

    const responses = await Promise.all(['first', 'second'].map((key) => sendFollowup(fx, original.sessionId, key, text)))
    expect(responses.map((response) => response.statusCode).sort()).toEqual([202, 409])
    const index = responses.findIndex((response) => response.statusCode === 202)
    const key = ['first', 'second'][index]!
    const localRunId: string = responses[index]!.json().data.run.runId
    expect(localRunId).not.toBe(original.runId)
    expect(queue.get(staleRef).record.state).toBe('queued')
    fx.renewRuntime()
    const retry = await sendFollowup(fx, original.sessionId, key, text)
    expect(retry.statusCode).toBe(202)
    expect(retry.json().data.run.runId).toBe(localRunId)
    expect((await sendFollowup(fx, original.sessionId, key, text, fx.adminToken)).statusCode).toBe(409)
    expect((await sendFollowup(fx, original.sessionId, key, { input: '与原请求不同' })).statusCode).toBe(409)
    expect(await fx.facade.getRun(localRunId)).toMatchObject({ sessionId: original.sessionId,
      execution: { origin: { kind: 'local' } }, input: text.input })
    const snapshot = await fx.facade.getConversationSnapshot(original.sessionId)
    expect(snapshot?.runs.map(({ run }) => [run.id, run.execution.origin.kind])).toEqual([
      [original.runId, 'automation'], [localRunId, 'local'],
    ])
    expect((await fx.server.inject({ method: 'POST', url: `/v1/runs/${localRunId}/continue`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'idempotency-key': 'no-reopen' } })).statusCode).toBe(409)
    const next = await runIsolated(fx, original.ruleId)
    expect(next.sessionId).not.toBe(original.sessionId)
    expect((await fx.facade.getConversationSnapshot(next.sessionId))?.runs.map(({ run }) => run.id)).toEqual([next.runId])
    expect(fx.automationStore.getLog(original.log.id)).toEqual(original.log)

    // 错误归属的回执不能用来把没有自动化字段的 Run 误认成人工输入。
    fx.mainAgentDb.prepare("UPDATE run_events SET session_id = ? WHERE run_id = ? AND type = 'session.run_submission'").run(next.sessionId, localRunId)
    await expect(fx.facade.getRun(localRunId)).rejects.toMatchObject({ code: 'STORAGE_CONSISTENCY_ERROR' })
    await expect(fx.facade.getConversationSnapshot(original.sessionId)).rejects.toMatchObject({ code: 'STORAGE_CONSISTENCY_ERROR' })
    fx.mainAgentDb.prepare("UPDATE run_events SET session_id = ? WHERE run_id = ? AND type = 'session.run_submission'").run(original.sessionId, localRunId)
    fx.mainAgentDb.prepare("UPDATE run_events SET data = json_remove(data, '$.automation') WHERE run_id = ? AND type = 'run.created'").run(original.runId)
    await expect(fx.facade.getRun(original.runId)).rejects.toMatchObject({ code: 'STORAGE_CONSISTENCY_ERROR' })
    await expect(fx.facade.getConversationSnapshot(original.sessionId)).rejects.toMatchObject({ code: 'STORAGE_CONSISTENCY_ERROR' })
    const unavailable = await fx.server.inject({ method: 'GET', url: '/v1/sessions', headers: { authorization: `Bearer ${fx.operatorToken}` } })
    expect(unavailable.json().data.sessions).toContainEqual(expect.objectContaining({ id: original.sessionId,
      capabilities: expect.objectContaining({ automationFollowup: 'needs_review' }) }))
  })

  it('rejects rule deletion before touching any history while a followup is preparing, active, or exiting', async () => {
    const fx = await createHttpFixture()
    const first = await runIsolated(fx)
    const second = await runIsolated(fx, first.ruleId)
    const sessionIds = fx.automationStore.listSessionIdsForAutomation(first.ruleId)
    const sessionId = sessionIds.at(-1)!
    const revision = fx.automationStore.get(first.ruleId)!.revision
    const remove = () => fx.server.inject({ method: 'DELETE', url: `/v1/automations/${first.ruleId}`,
      headers: { authorization: `Bearer ${fx.operatorToken}`, 'if-match': `"${revision}"` } })
    const stillAllPresent = async () => {
      for (const id of sessionIds) expect(await fx.facade.getSession(id)).not.toBeNull()
    }

    let entered!: () => void
    let release!: () => void
    const preparing = new Promise<void>((resolve) => { entered = resolve })
    const released = new Promise<void>((resolve) => { release = resolve })
    fx.setPrepareFollowup(async () => { entered(); await released })
    const pending = sendFollowup(fx, sessionId, 'prepared', { input: '追问' })
    await Promise.race([preparing, pending.then((response) => { throw new Error(response.body) })])
    try {
      expect((await remove()).statusCode).toBe(409)
      await stillAllPresent()
    } finally { release() }
    const committed = await pending
    expect(committed.statusCode).toBe(202)
    expect((await remove()).statusCode).toBe(409)
    await stillAllPresent()
    const localRunId = committed.json().data.run.runId as string
    await fx.facade.transitionRunStatus({ runId: localRunId, fromStatuses: ['pending'], toStatus: 'cancelled' })
    fx.activeExecutors.add(sessionId)
    expect((await remove()).statusCode).toBe(409)
    await stillAllPresent()
    fx.activeExecutors.clear()

    const preflight = fx.facade.assertAutomationSessionsDeletable.bind(fx.facade)
    const checking = new Promise<void>((resolve) => { entered = resolve })
    const proceed = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(fx.facade, 'assertAutomationSessionsDeletable').mockImplementationOnce(async (ids) => { entered(); await proceed; await preflight(ids) })
    const deleting = remove()
    await Promise.race([checking, deleting.then((response) => { throw new Error(response.body) })])
    try { expect((await sendFollowup(fx, second.sessionId, 'during-delete', { input: '不应受理' })).statusCode).toBe(409) }
    finally { release() }
    expect((await deleting).statusCode).toBe(200)
    for (const id of sessionIds) expect(await fx.facade.getSession(id)).toBeNull()
    expect(await fx.facade.getRun(localRunId)).toBeNull()
  })

  it('reconciles preallocated runId without duplication and pauses enabled automations on full backup restore', async () => {
    const fx = await createHttpFixture()

    const createResp = await fx.server.inject({
      method: 'POST',
      url: '/v1/automations',
      headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: {
        title: '备份恢复防重测试',
        description: '执行指令',
        agentId: 'main',
        schedule: { kind: 'interval', every: 15, unit: 'minute' },
        timeZone: 'UTC',
        initialStatus: 'enabled',
      },
    })
    const autoId = createResp.json<{ data: { automation: { id: string } } }>().data.automation.id

    // 模拟已登记 queued 且已预分配 session_id / run_id，且 Agent 库已写完该 Run 终态，但全局尚未回写 running/completed 时崩溃
    const manual = await fx.automationService.runNow(fx.operatorPrincipal, autoId)
    const preSessionId = 'sess_prealloc_1'
    const preRunId = 'run_prealloc_1'
    fx.automationStore.preallocateLogTargets(manual.log.id, preSessionId, preRunId)

    // Agent 库已存在该 Session 与 completed Run
    const sessionKey = buildAutomationSessionKey('main', autoId)
    await fx.facade.getOrCreateSessionByKey({
      sessionKey,
      session: {
        id: preSessionId,
        sessionKey,
        agentId: 'main',
        projectId: null,
        title: '备份恢复防重测试',
        mode: 'normal',
        createdAt: new Date().toISOString(),
        status: 'active',
        permissionMode: null,
      },
    })
    const now = new Date().toISOString()
    await fx.facade.createRunAtomic({
      run: {
        id: preRunId,
        sessionId: preSessionId,
        agentId: 'main',
        status: 'completed',
        input: '执行指令',
        execution: {
          version: 1,
          baseSessionKey: sessionKey,
          runtimeKey: sessionKey,
          origin: { kind: 'automation', automationId: autoId, triggerId: manual.log.id, source: 'manual' },
        },
        modelTurns: 1,
        createdAt: now,
        updatedAt: now,
        result: 'ok',
        errorReason: null,
      },
      config: {
        agentId: 'main',
        modelId: 'openai/gpt-5',
        modelConfigFingerprint: 'fp',
        systemPrompt: '',
        accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
        workingDirectory: { path: null, workDirectory: null },
        resourceAccess: { version: 2, allowedRoots: [], autoAllowedRoots: [], excludedRoots: [], excludedRootExceptions: [], enabledTools: [], toolPolicy: {} },
        toolVersions: {},
        execution: {
          version: 1,
          baseSessionKey: sessionKey,
          runtimeKey: sessionKey,
          origin: { kind: 'automation', automationId: autoId, triggerId: manual.log.id, source: 'manual' },
        },
        limits: { maxModelTurns: 0, toolTimeoutMs: 30_000, approvalTimeoutMs: 60_000 },
      },
      createdEvent: {
        runId: preRunId,
        seq: 1,
        type: 'run.created',
        timestamp: now,
        data: { runId: preRunId, sessionId: preSessionId, automation: { automationId: autoId, triggerId: manual.log.id, source: 'manual' } },
      },
      userMessage: {
        id: `msg_${preRunId}`,
        sessionId: preSessionId,
        runId: preRunId,
        recordId: '0',
        role: 'user',
        content: '执行指令',
        createdAt: now,
      },
    })

    // 启动对账应识别已有 Run 终态并直接收口为 completed，不重跑、不新建 Run
    await fx.worker.reconcileOnStartup(false)
    expect(fx.automationStore.getLog(manual.log.id)!.status).toBe('completed')

    // 模拟全量备份恢复启动：规则应暂停为 BACKUP_RESTORED，在途日志标为 needs_review
    await fx.automationService.runNow(fx.operatorPrincipal, autoId)
    await fx.worker.reconcileOnStartup(true)
    const afterBackup = fx.automationStore.get(autoId)!
    expect(afterBackup.status).toBe('paused')
    expect(afterBackup.statusReason).toBe('BACKUP_RESTORED')
    expect(afterBackup.nextRunAt).toBeNull()
    expect(fx.automationStore.getLatestLog(autoId)!.status).toBe('needs_review')
  })
})
