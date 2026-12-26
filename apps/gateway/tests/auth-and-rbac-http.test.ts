import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { request as httpRequest, type ClientRequest } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccessMode, AgentCatalog, AgentConfig, Session, SessionStore, TaskRuntime } from '@keiko/protocol'
import {
  BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX, FILE_MANAGER_UPLOAD_MAX_BYTES, GATEWAY_ERROR_CODES,
  isValidUserId, type BrowserStateView, type BrowserStreamTicket, type LoginResponse, type ModelProviderView, type PermissionCode,
} from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { GatewayCredentialStore } from '../src/infrastructure/gateway-credentials.js'
import { loadOrCreateGatewayInstanceId } from '../src/infrastructure/gateway-identity.js'
import { StorageInstanceLock } from '../src/infrastructure/instance-lock.js'
import { AuthService } from '../src/infrastructure/rbac/auth-service.js'
import { RbacStore } from '../src/infrastructure/rbac/rbac-store.js'
import { SettingsManager } from '../src/infrastructure/settings-manager.js'
import { initializeStorageDirectories, resolveStoragePaths } from '../src/infrastructure/storage-path.js'
import type { GitCommitService } from '../src/infrastructure/git-commit-service.js'
import type { ModelProviderService } from '../src/infrastructure/model-provider-service.js'
import type { SessionInputService } from '../src/infrastructure/session-input-service.js'
import type { VaultService } from '../src/infrastructure/vault-service.js'
import { buildServer } from '../src/transport/http/server.js'
import { isWebUiRequest } from '../src/transport/http/web-ui.js'
import { createManagedBrowserFixture } from './fixtures/managed-browser.js'

const GATEWAY_TOKEN = 'test-super-gateway-token-1234567890'

function createFakeDeps(options: {
  allowGatewayTokenWebLogin?: boolean
  persistDisableGatewayTokenWebLogin?: () => void
  sessionTtlHours?: number
} = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-rbac-http-')))
  // 业务表使用内存库以消除 CI 虚拟盘 fsync 抖动；dir 仍保留供工作区排除目录与文件管理器路由测试使用。
  const db = new Database(':memory:')
  migrateStorage(db, 'global')
  const rbacStore = new RbacStore(db)
  const authService = new AuthService({
    store: rbacStore,
    instanceId: 'inst-rbac-test',
    gatewayToken: GATEWAY_TOKEN,
    allowGatewayTokenWebLogin: options.allowGatewayTokenWebLogin,
    persistDisableGatewayTokenWebLogin: options.persistDisableGatewayTokenWebLogin,
    sessionTtlHours: options.sessionTtlHours,
  })

  const sessions = new Map<string, Session>()
  const runs = new Map<string, { id: string; sessionId: string; status: string }>()
  let runSeq = 0
  const secretDir = path.join(dir, 'secret-data')
  fs.mkdirSync(secretDir, { recursive: true })
  fs.writeFileSync(path.join(secretDir, 'gateway-token'), GATEWAY_TOKEN, 'utf8')
  const agentConfig: AgentConfig = {
    id: 'main',
    name: 'Main Agent',
    modelId: 'openai/gpt-5',
    workspace: dir,
    accessMode: 'auto',
    systemPrompt: '',
    maxModelTurns: 0,
    toolTimeoutMs: 30_000,
    approvalTimeoutMs: 60_000,
  }
  const fullAgentConfig: AgentConfig = {
    ...agentConfig,
    id: 'full-agent',
    name: 'Full Agent',
    accessMode: 'full',
  }
  const agentMap = new Map<string, AgentConfig>([
    [agentConfig.id, agentConfig],
    [fullAgentConfig.id, fullAgentConfig],
  ])
  const agents = {
    get: (id: string) => agentMap.get(id),
    has: (id: string) => agentMap.has(id),
    list: () => [...agentMap.values()],
  } as unknown as AgentCatalog

  const store = {
    listSessions: async () => [...sessions.values()],
    listSessionSummaries: async () => [],
    getSession: async (id: string) => sessions.get(id) ?? null,
    getSessionByKey: async () => null,
    getSessionByCreationKey: async () => null,
    getOrCreateSessionByKey: async (input: { session: Session }) => {
      const saved = { ...input.session, revision: '1' }
      sessions.set(saved.id, saved)
      return { session: saved, created: true }
    },
    getActiveRunBySession: async () => null,
    getRun: async (id: string) => runs.get(id) ?? null,
    createSession: async (session: Session) => {
      const saved = { ...session, revision: '1' }
      sessions.set(saved.id, saved)
      return saved
    },
    updateSession: async (id: string, patch: Partial<Session>) => {
      const current = sessions.get(id)
      if (!current) return null
      const updated = { ...current, ...patch, revision: String(Number(current.revision ?? 1) + 1) }
      sessions.set(id, updated)
      return updated
    },
    deleteSession: async (id: string) => sessions.delete(id),
    listProjects: async () => [],
    getProject: async () => null,
    createProject: async () => { throw new Error('unused') },
    updateProject: async () => null,
    deleteProject: async () => false,
    assertSessionUsable: async () => undefined,
  } as unknown as SessionStore

  const providers: ModelProviderView[] = [
    {
      id: 'openai',
      name: 'OpenAI',
      api: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
      hasApiKey: true,
      apiKey: 'sk-secret-value-should-be-redacted',
      models: [],
    },
  ]

  const modelProviderService = {
    listProviders: () => providers,
    getThinkingDefaults: () => ({ recognized: false, thinkingLevels: [], defaultThinkingLevel: 'off' }),
  } as unknown as ModelProviderService

  const workspaceService = {
    resolveWorkingDirectory: (p: string, mode: AccessMode = 'auto') => {
      const resolved = fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p)
      if (mode !== 'full' && (resolved === secretDir || resolved.startsWith(`${secretDir}${path.sep}`))) {
        throw Object.assign(new Error('Directory is excluded'), { code: 'PATH_ESCAPE' })
      }
      return resolved
    },
    getResourceAccessScope: () => ({ excludedRoots: [secretDir] }),
  } as unknown as WorkspaceService

  const vault = {
    getView: () => ({
      initialized: true,
      unlocked: false,
      items: [{
        id: 'vault_1',
        name: 'prod-secret',
        description: '生产密钥',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }],
    }),
    lock: () => ({ initialized: true, unlocked: false, items: [] }),
  } as unknown as VaultService

  const runtime = {
    start: async (input: { sessionId: string }) => {
      const id = `run_test_${++runSeq}`
      const run = { id, sessionId: input.sessionId, status: 'pending' }
      runs.set(id, run)
      return run
    },
    resume: async (runId: string) => {
      const existing = runs.get(runId)
      return existing ? { ...existing, status: 'running' } : { id: runId, status: 'running' }
    },
  } as unknown as TaskRuntime

  const inputs = {
    snapshot: async (sessionId: string) => ({ sessionId, revision: 1, activeRunId: null, pausedReason: null, inputs: [] }),
    submit: vi.fn(async () => 'input_test_1'),
    replyTargets: vi.fn(async () => []),
    edit: async () => undefined,
    cancel: async () => undefined,
    steer: async () => undefined,
    resumeQueue: async () => undefined,
  } as unknown as SessionInputService

  const gitCommits = {
    changes: async () => ({
      repository: 'root',
      hasHead: true,
      branch: 'main',
      remotes: ['origin'],
      upstream: 'origin/main',
      upstreamRemote: 'origin',
      ahead: 0,
      behind: 0,
      hasStagedChanges: false,
      hasUnstagedChanges: false,
      hasConflicts: false,
      totalFiles: 0,
      truncated: false,
      additions: 0,
      deletions: 0,
      files: [],
    }),
    diff: async (_directory: string, file: string) => ({ path: file, patch: '', binary: false, truncated: false }),
    commit: async (_directory: string, input: { message: string }) => ({
      hash: '1234567890abcdef1234567890abcdef12345678',
      shortHash: '1234567890ab',
      branch: 'main',
      message: input.message,
    }),
    push: async () => ({ branch: 'main', remote: 'origin', upstream: 'origin/main' }),
    generateMessage: async () => 'chore: update',
  } as unknown as GitCommitService

  return {
    dir,
    secretDir,
    db,
    rbacStore,
    authService,
    serverDeps: {
      store,
      workspaceService,
      runtime,
      inputs,
      gitCommits,
      agentConfig,
      agents,
      vault,
      gatewayToken: GATEWAY_TOKEN,
      requireAuth: true,
      authService,
      modelProviderService,
    },
  }
}

function browserProtocols(ticket: BrowserStreamTicket): string[] {
  return [BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX + ticket.ticket]
}

function rejectedBrowserUpgrade(url: string, ticket: BrowserStreamTicket, origin?: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      agent: false,
      signal: AbortSignal.timeout(3000),
      headers: {
        ...(origin ? { origin } : {}), upgrade: 'websocket', connection: 'Upgrade',
        'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-version': '13',
        'sec-websocket-protocol': browserProtocols(ticket).join(', '),
      },
    }, response => {
      response.resume()
      if (response.headers.connection !== 'close') return reject(new Error('Rejected WebSocket connections must close'))
      resolve(response.statusCode)
    })
    request.once('upgrade', (_response, socket) => {
      socket.destroy()
      reject(new Error('Expected WebSocket upgrade rejection'))
    })
    request.once('error', error => reject(new Error(`Browser upgrade rejection returned no HTTP response (${new URL(url).pathname}, Origin ${origin ?? 'absent'})`, { cause: error })))
    request.end()
  })
}

function browserStatusReader(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  return async (): Promise<BrowserStateView | undefined> => {
    for (;;) {
      const end = pending.indexOf('\n\n')
      if (end >= 0) {
        const event = pending.slice(0, end)
        pending = pending.slice(end + 2)
        const prefix = 'event: state\ndata: '
        if (event.startsWith(prefix)) return JSON.parse(event.slice(prefix.length)) as BrowserStateView
        continue
      }
      const chunk = await reader.read()
      if (chunk.done) return undefined
      pending += chunk.value
    }
  }
}

function openBrowserSocket(url: string, ticket: BrowserStreamTicket, origin: string) {
  const socket = new WebSocket(url, { protocols: browserProtocols(ticket), headers: { origin } })
  const opened = Promise.withResolvers<void>()
  const closed = new Promise<void>(resolve => socket.addEventListener('close', () => resolve(), { once: true }))
  socket.addEventListener('open', () => opened.resolve(), { once: true })
  socket.addEventListener('error', () => opened.reject(new Error('WebSocket handshake failed')), { once: true })
  return { socket, opened: opened.promise, closed }
}

describe('HTTP authentication, JWT lifecycle & RBAC enforcement', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.()
  })

  it('declares explicit auth/permission config on every registered /v1/* route', async () => {
    const env = createFakeDeps()
    const missingConfigRoutes: string[] = []
    const app = await buildServer(env.serverDeps, (created) => {
      created.addHook('onRoute', (route) => {
        const routePath = route.routePath || route.url
        if (!routePath.startsWith('/v1/')) return
        const config = route.config as {
          publicAuth?: boolean
          publicExtensionAsset?: boolean
          authenticatedOnly?: boolean
          requiredPermission?: unknown
        } | undefined
        if (!config?.publicAuth && !config?.publicExtensionAsset && !config?.authenticatedOnly && !config?.requiredPermission) {
          missingConfigRoutes.push(`${String(route.method)} ${routePath}`)
        }
      })
    })
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })
    await app.ready()
    expect(missingConfigRoutes).toEqual([])
  })

  it('网络访问保存只改 publicUrl，按修订和管理员权限控制并在新进程生效', async () => {
    const env = createFakeDeps()
    cleanups.push(() => { env.db.close(); fs.rmSync(env.dir, { recursive: true, force: true }) })
    const file = path.join(env.dir, 'keiko.json')
    const original = { version: 1, companion: { layout: 'compact' }, gateway: {
      bind: 'loopback', port: 16369, controlUi: { allowedOrigins: ['https://extra.example.test'] },
    } }
    fs.writeFileSync(file, JSON.stringify(original))
    const settings = new SettingsManager(file)
    const createServer = async (managed = false) => {
      const app = await buildServer({ ...env.serverDeps, gatewayAccessManagement: { settings, managed },
        gatewayAccess: managed ? { publicUrl: 'https://managed.example.test' } : settings.loadSettings().gateway,
      })
      cleanups.push(() => app.close())
      return app
    }
    const app = await createServer()
    const admin = await env.authService.bootstrapAdmin({ username: 'admin', nickname: '管理员', password: 'AdminPassword123!' }, 'system:gateway')
    const createAccount = async (username: string, permission: PermissionCode) => {
      const role = env.authService.createRole({ name: username, permissions: [permission] }, admin.principal.userId)
      const password = 'AccountPassword123!'
      await env.authService.createUser({ username, nickname: username, password, roleIds: [role.id] }, admin.principal.userId)
      return `Bearer ${(await env.authService.login(username, password)).token}`
    }
    const systemManager = await createAccount('ops', 'system:manage')
    const mcpManager = await createAccount('mcp', 'mcp:manage')
    const authorization = `Bearer ${GATEWAY_TOKEN}`
    const url = '/v1/system/gateway-access'
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url, headers: { authorization: mcpManager } })).statusCode).toBe(403)
    const initial = await app.inject({ method: 'GET', url, headers: { authorization: systemManager } })
    expect(initial.json().data).toMatchObject({ managed: false, restartRequired: false,
      saved: { publicUrl: null, basePath: '/', explicitBasePath: null }, effective: { publicUrl: null, basePath: '/' },
    })
    const tag = initial.headers.etag as string
    expect(tag).toBe(`"${initial.json().data.revision}"`)
    expect((await app.inject({ method: 'PUT', url, headers: { authorization: systemManager, 'if-match': tag },
      payload: { publicUrl: 'https://keiko.example.test/keiko' },
    })).statusCode).toBe(403)
    const update = (payload: object, revision?: string) => app.inject({ method: 'PUT', url, headers: {
      authorization, ...(revision ? { 'if-match': revision } : {}),
    }, payload })
    expect((await update({ publicUrl: null })).statusCode).toBe(428)
    expect((await update({ publicUrl: null, basePath: '/extra' }, tag)).statusCode).toBe(400)
    expect((await update({ publicUrl: 'https://keiko.example.test/keiko/../other' }, tag)).statusCode).toBe(400)

    const publicUrl = 'https://keiko.example.test/keiko'
    const saved = await update({ publicUrl: `${publicUrl}/` }, tag)
    expect(saved.statusCode).toBe(200)
    expect(saved.json().data).toMatchObject({ restartRequired: true, saved: { publicUrl, basePath: '/keiko', explicitBasePath: null },
      effective: { publicUrl: null, basePath: '/' },
    })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...original, gateway: { ...original.gateway, publicUrl } })
    expect((await update({ publicUrl: null }, tag)).statusCode).toBe(409)
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200)
    expect((await app.inject({ url: '/keiko/health' })).statusCode).toBe(404)

    const restarted = await createServer()
    const newUrl = `/keiko${url}`
    const current = await restarted.inject({ url: newUrl, headers: { authorization } })
    expect(current.json().data).toMatchObject({ restartRequired: false, effective: { basePath: '/keiko', publicUrl } })
    expect((await restarted.inject({ url: '/health' })).statusCode).toBe(404)
    for (const origin of ['https://keiko.example.test', 'https://extra.example.test']) {
      const health = await restarted.inject({ url: '/keiko/health', headers: { origin } })
      expect(health.statusCode).toBe(200)
      expect(health.headers['access-control-allow-origin']).toBe(origin)
    }
    expect((await restarted.inject({ url: '/keiko/health', headers: { origin: 'https://other.example.test' } })).statusCode).toBe(403)
    const cleared = await restarted.inject({ method: 'PUT', url: newUrl, headers: { authorization, 'if-match': current.headers.etag as string }, payload: { publicUrl: null } })
    expect(cleared.json().data).toMatchObject({ restartRequired: true, saved: { publicUrl: null, basePath: '/' }, effective: { publicUrl, basePath: '/keiko' } })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(original)

    const managed = await createServer(true)
    const override = await managed.inject({ url, headers: { authorization } })
    expect(override.json().data).toMatchObject({ managed: true, restartRequired: false,
      saved: { publicUrl: null }, effective: { publicUrl: 'https://managed.example.test', basePath: '/' },
    })
    expect((await managed.inject({ method: 'PUT', url, headers: { authorization, 'if-match': override.headers.etag as string }, payload: { publicUrl } })).statusCode).toBe(403)
  })

  it('enforces managed-browser RBAC and Origin-bound tickets with the publicUrl-derived prefix', async () => {
    const env = createFakeDeps()
    const prefix = '/tools/keiko'
    const origin = 'https://console.example'
    const otherOrigin = 'https://another.example'
    const fixture = createManagedBrowserFixture({})
    cleanups.push(() => { env.db.close(); fs.rmSync(env.dir, { recursive: true, force: true }) })
    const app = await buildServer({ ...env.serverDeps, managedBrowser: fixture.browser, gatewayAccess: {
      publicUrl: origin + prefix, controlUi: { allowedOrigins: [otherOrigin] },
    } })
    cleanups.push(async () => { await app.close(); await fixture.browser.stop(); fixture.dispose() })
    const address = await app.listen({ host: '127.0.0.1', port: 0 })
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
    cleanups.push(() => controller.abort())
    const http = (name: string) => `${address}${prefix}/v1/browser/${name}`
    const ws = http('stream').replace(/^http:/, 'ws:')
    const request = (
      name: string, method: 'GET' | 'POST' | 'PUT', token: string, payload?: object, requestOrigin?: string,
    ) => app.inject({
      method, url: `${prefix}/v1/browser/${name}`, payload,
      headers: { authorization: `Bearer ${token}`, 'x-keiko-client': 'web', ...(requestOrigin === undefined ? {} : { origin: requestOrigin }) },
    })
    const admin = await env.authService.bootstrapAdmin({ username: 'admin', nickname: '管理员', password: 'AdminPassword123!' }, 'system:gateway')
    const account = async (username: string, permissions: PermissionCode[]) => {
      const role = env.authService.createRole({ name: username, permissions }, admin.principal.userId)
      await env.authService.createUser({ username, nickname: username, password: 'BrowserPassword123!', roleIds: [role.id] }, admin.principal.userId)
      return { role, login: await env.authService.login(username, 'BrowserPassword123!') }
    }
    const observer = await account('observer', ['browser:view'])
    const operator = await account('operator', ['browser:view', 'browser:operate'])
    const writeOnly = await account('writeonly', ['browser:operate'])
    const issue = async (login: LoginResponse, input: object) => {
      const reply = await request('tickets', 'POST', login.token, input, origin)
      expect(reply.statusCode).toBe(200)
      expect(reply.headers['cache-control']).toBe('no-store')
      return reply.json().data as BrowserStreamTicket
    }
    const view = { purpose: 'stream', mode: 'view', clientId: 'viewer-window' }
    const control = { purpose: 'stream', mode: 'control', clientId: 'operator-window' }

    const status = await app.inject({ method: 'GET', url: `${prefix}/v1/gateway/status`, headers: { authorization: `Bearer ${admin.token}` } })
    expect(status.json().data.capabilities).toContain('managed-browser')
    expect((await app.inject({ method: 'GET', url: '/v1/browser/status' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: `${prefix}/v1/browser/status` })).statusCode).toBe(401)
    expect((await request('status', 'GET', writeOnly.login.token)).statusCode).toBe(403)
    expect((await request('open', 'POST', observer.login.token)).statusCode).toBe(403)
    expect((await request('detect', 'POST', observer.login.token)).json().data.status).toBe('stopped')
    expect((await request('selection', 'PUT', observer.login.token, { browserId: 'chrome' })).statusCode).toBe(403)
    expect((await request('install', 'POST', observer.login.token, { source: 'china' })).statusCode).toBe(403)
    expect((await request('install/cancel', 'POST', observer.login.token)).statusCode).toBe(403)
    expect((await request('install', 'DELETE', observer.login.token)).statusCode).toBe(403)
    expect((await request('install', 'POST', operator.login.token, { source: 'invalid' })).statusCode).toBe(400)
    expect((await request('selection', 'PUT', operator.login.token, { browserId: 'chrome' })).statusCode).toBe(200)
    expect(fixture.launch).not.toHaveBeenCalled()
    expect((await request('tickets', 'POST', observer.login.token, view)).statusCode).toBe(403)
    expect((await request('open', 'POST', operator.login.token)).json().data.status).toBe('running')

    const events = await fetch(http('events'), { signal, headers: { authorization: `Bearer ${observer.login.token}`, origin } })
    expect(events.headers.get('access-control-allow-origin')).toBe(origin)
    expect(events.headers.get('content-type')).toContain('text/event-stream')
    const nextStatus = browserStatusReader(events)
    const snapshot = await nextStatus()
    expect(snapshot).toMatchObject({ status: 'running', viewerCount: 0, page: { viewport: { width: 1280, height: 800 } } })

    const original = await issue(observer.login, view)
    expect(await rejectedBrowserUpgrade(http('stream'), original)).toBe(403)
    expect(await rejectedBrowserUpgrade(http('stream'), original, otherOrigin)).toBe(401)
    expect(await rejectedBrowserUpgrade(http('stream'), original, origin)).toBe(401)
    const shared = await issue(observer.login, view)
    const secondFixture = createManagedBrowserFixture({})
    const second = await buildServer({ ...env.serverDeps, requireAuth: true, managedBrowser: secondFixture.browser,
      gatewayAccess: { controlUi: { allowedOrigins: [origin] } },
    })
    cleanups.push(async () => { await second.close(); await secondFixture.browser.stop(); secondFixture.dispose() })
    const secondAddress = await second.listen({ host: '127.0.0.1', port: 0 })
    const rootHttp = (name: string) => `${secondAddress}/v1/browser/${name}`
    const rootOpen = await second.inject({ method: 'POST', url: '/v1/browser/open', headers: { authorization: `Bearer ${admin.token}` } })
    expect(rootOpen.statusCode).toBe(200)
    expect(await rejectedBrowserUpgrade(rootHttp('stream'), shared, origin)).toBe(401)

    const rootHeaders = { authorization: `Bearer ${observer.login.token}`, origin: secondAddress }
    const rootEvents = await fetch(rootHttp('events'), { signal, headers: rootHeaders })
    expect(rootEvents.headers.get('content-type')).toContain('text/event-stream')
    expect(await browserStatusReader(rootEvents)()).toMatchObject({ status: 'running', viewerCount: 0 })
    const rootTicket = (origin: string) => fetch(rootHttp('tickets'), {
      method: 'POST', signal, headers: { ...rootHeaders, origin, 'content-type': 'application/json' }, body: JSON.stringify(view),
    })
    const wrongPort = await rootTicket(address)
    expect(wrongPort.status).toBe(403)
    await wrongPort.json()
    const rootTicketReply = await rootTicket(secondAddress)
    expect(rootTicketReply.status).toBe(200)
    const rootViewer = openBrowserSocket(rootHttp('stream').replace(/^http:/, 'ws:'), (await rootTicketReply.json()).data, secondAddress)
    cleanups.push(() => rootViewer.socket.close())
    await rootViewer.opened
    expect(rootViewer.socket.protocol).toBe(BROWSER_STREAM_PROTOCOL)
    rootViewer.socket.close()
    await rootViewer.closed

    const viewer = openBrowserSocket(ws, shared, origin)
    cleanups.push(() => viewer.socket.close())
    await viewer.opened
    expect(viewer.socket.protocol).toBe(BROWSER_STREAM_PROTOCOL)
    const pageEpoch = snapshot!.page.epoch
    expect(await rejectedBrowserUpgrade(http('stream'), shared, origin)).toBe(401)

    const lease = await request('takeover', 'POST', operator.login.token, { clientId: control.clientId })
    const leaseEpoch = lease.json().data.leaseEpoch as number
    expect((await request('takeover', 'POST', operator.login.token, { clientId: 'other-window' })).statusCode).toBe(409)
    const write = await issue(operator.login, { ...control, leaseEpoch })
    const writer = openBrowserSocket(ws, write, origin)
    cleanups.push(() => writer.socket.close())
    await writer.opened
    expect(fixture.browser.state.viewerCount).toBe(2)

    const sendText = (socket: WebSocket, text: string, epoch = pageEpoch) => socket.send(JSON.stringify({
      pageEpoch: epoch, action: { kind: 'text', text },
    }))
    const stale = Promise.withResolvers<string>()
    // 控制连接同时会收到 stats 等下行文本消息，需按类型过滤出本次过期代际的错误响应。
    writer.socket.addEventListener('message', e => {
      if (typeof e.data !== 'string') return
      let message: { type?: string }
      try { message = JSON.parse(e.data) as { type?: string } } catch { return }
      if (message.type === 'error') stale.resolve(e.data)
    })
    sendText(writer.socket, '旧页面', pageEpoch + 1)
    expect(JSON.parse(await stale.promise)).toMatchObject({ type: 'error', code: 'BROWSER_PAGE_CHANGED' })
    sendText(writer.socket, '中文纯文本')
    await vi.waitFor(() => expect(fixture.inputCommands).toContain('co,end,中文纯文本'))
    sendText(viewer.socket, '只读连接不得输入')
    await viewer.closed
    expect(fixture.inputCommands.filter(command => command.startsWith('co,end,'))).toHaveLength(1)

    env.authService.updateRole(operator.role.id, { permissions: ['browser:view'] }, undefined, admin.principal.userId)
    await writer.closed
    expect(fixture.browser.state.owner.kind).toBe('idle')
    expect((await request('takeover', 'POST', operator.login.token, { clientId: control.clientId })).statusCode).toBe(403)

    const after = await issue(observer.login, view)
    const finalViewer = openBrowserSocket(ws, after, origin)
    cleanups.push(() => finalViewer.socket.close())
    await finalViewer.opened
    const pending = await issue(observer.login, view)
    const logout = await app.inject({ method: 'POST', url: `${prefix}/v1/auth/logout`,
      headers: { authorization: `Bearer ${observer.login.token}` }, payload: {} })
    expect(logout.statusCode).toBe(200)
    await finalViewer.closed
    expect(await rejectedBrowserUpgrade(http('stream'), pending, origin)).toBe(401)
    while (await nextStatus().catch(() => undefined)) { /* 读完收口前已发的快照。 */ }
    expect(signal.aborted).toBe(false)
    expect(fixture.browser.state.viewerCount).toBe(0)
    const stopped = await request('stop', 'POST', admin.token)
    expect(stopped.json().data.status).toBe('stopped')
  })

  // 注入请求使用固定监听端口，不需要启动 HTTP 监听器。
  async function setupBootstrapServer() {
    const env = createFakeDeps()
    const app = await buildServer({
      ...env.serverDeps,
      gatewayAccess: { basePath: '/keiko', controlUi: { allowedOrigins: ['https://console.example'] } },
      getGatewayStatus: () => ({
        instanceId: 'inst-rbac-test', pid: process.pid, version: '0.2.20', protocolVersion: 3,
        host: '127.0.0.1', port: 16369, state: 'ready', startedAt: new Date(0).toISOString(),
        dataRoot: env.dir, homeDirectory: env.dir, executable: process.execPath, capabilities: ['user-auth'],
      }),
    })
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })
    const headers = { host: '127.0.0.1:16369', origin: 'http://127.0.0.1:16369', 'x-keiko-client': 'web' }
    const payload = { username: 'admin', nickname: '管理员', password: 'AdminPassword123' }
    const bootstrap = (requestHeaders: Record<string, string>, remoteAddress = '127.0.0.1', account = payload) =>
      app.inject({ method: 'POST', url: '/keiko/v1/auth/bootstrap', headers: requestHeaders, remoteAddress, payload: account })
    return { app, headers, payload, bootstrap, store: env.rbacStore }
  }

  it('allows only one concurrent local bootstrap, issuing a usable admin JWT without a Gateway Token', async () => {
    const { app, headers, payload, bootstrap, store } = await setupBootstrapServer()
    const me = (token?: string) => app.inject({
      method: 'GET', url: '/keiko/v1/auth/me', headers: token ? { ...headers, authorization: 'Bearer ' + token } : headers,
    })
    expect((await me()).statusCode).toBe(401)
    const weak = await bootstrap(headers, '127.0.0.1', { ...payload, password: 'short' })
    expect(weak.statusCode).toBe(400)
    expect(weak.json().code).toBe(52315)
    const results = await Promise.all([
      bootstrap(headers),
      bootstrap(headers, '127.0.0.1', { ...payload, username: 'second' }),
    ])
    expect(results.map(result => result.statusCode).sort()).toEqual([201, 409])
    expect(results.find(result => result.statusCode === 409)!.json().code).toBe(52305)
    const login = results.find(result => result.statusCode === 201)!.json().data as LoginResponse
    expect(login.principal).toMatchObject({ kind: 'user', isAdmin: true })
    expect((await me(login.token)).json().data.principal).toEqual(login.principal)
    expect((await me()).statusCode).toBe(401)
    expect((await bootstrap(headers)).statusCode).toBe(409)
    expect((await bootstrap({ ...headers, authorization: 'Bearer ' + login.token })).statusCode).toBe(403)
    expect(store.countUsers()).toBe(1)
  })

  it('allows remote unauthenticated bootstrap across CORS and proxies while validating any supplied bearer', async () => {
    const { app, headers, bootstrap, store } = await setupBootstrapServer()
    const remote = '192.0.2.10'
    const remoteHeaders = {
      ...headers,
      host: 'gateway.example:16369',
      origin: 'https://untrusted.example',
      'x-forwarded-for': remote,
      forwarded: 'for=' + remote,
    }
    const preflight = await app.inject({
      method: 'OPTIONS', url: '/keiko/v1/auth/bootstrap', remoteAddress: remote,
      headers: {
        host: 'gateway.example:16369', origin: 'https://untrusted.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-keiko-client',
      },
    })
    expect(preflight.statusCode).toBe(204)
    expect(preflight.headers['access-control-allow-origin']).toBe('https://untrusted.example')

    const created = await bootstrap(remoteHeaders, remote)
    expect(created.statusCode).toBe(201)
    expect(store.countUsers()).toBe(1)
    expect((await bootstrap(remoteHeaders, remote)).statusCode).toBe(409)
    expect((await bootstrap({ ...headers, authorization: 'Bearer invalid' }, remote)).statusCode).toBe(401)
    expect((await app.inject({
      method: 'GET', url: '/keiko/v1/auth/me',
      headers: { host: 'gateway.example:16369', origin: 'https://console.example', 'x-keiko-client': 'web' },
      remoteAddress: remote,
    })).statusCode).toBe(401)

    const originless = await setupBootstrapServer()
    const originlessResult = await originless.bootstrap(
      { host: 'remote.gateway.example:16369', 'x-forwarded-for': remote }, remote,
    )
    expect(originlessResult.statusCode).toBe(201)
  })

  it('issues renewed JWT with the configured sessionTtlHours', async () => {
    const env = createFakeDeps({ sessionTtlHours: 1 })
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })
    const boot = await app.inject({
      method: 'POST',
      url: '/v1/auth/bootstrap',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { username: 'admin', nickname: '管理员', password: 'AdminPassword123' },
    })
    expect(boot.statusCode).toBe(201)
    const before = Date.now()
    const renew = await app.inject({
      method: 'POST',
      url: '/v1/auth/session/renew',
      headers: { authorization: `Bearer ${boot.json().data.token as string}`, 'x-keiko-client': 'web' },
      payload: {},
    })
    expect(renew.statusCode).toBe(200)
    const expiresAt = Date.parse(renew.json().data.expiresAt as string)
    expect(expiresAt).toBeGreaterThan(before + 59 * 60 * 1000)
    expect(expiresAt).toBeLessThan(Date.now() + 61 * 60 * 1000)
  })

  it('supports bootstrap, HS256 JWT login, immediate revocation, API key redaction, and full_access guard', async () => {
    const env = createFakeDeps()
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })

    // 1. 未初始化初始态（默认关闭 Web 端 Gateway Token 应急登录）
    const modeBefore = await app.inject({ method: 'GET', url: '/v1/auth/mode' })
    expect(modeBefore.statusCode).toBe(200)
    expect(modeBefore.json().data).toEqual({
      initialized: false,
      allowGatewayTokenWebLogin: false,
      instanceId: 'inst-rbac-test',
    })

    // 2. 使用 gateway-token 初始化首个 admin（系统自动生成 usr_ 用户 ID）
    const bootRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/bootstrap',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { username: 'admin', nickname: '主管理员', password: 'AdminPassword123' },
    })
    expect(bootRes.statusCode).toBe(201)
    expect(isValidUserId(bootRes.json().data.principal.userId)).toBe(true)
    const adminJwt = bootRes.json().data.token as string
    expect(adminJwt.split('.')).toHaveLength(3)

    // 3. 管理员创建自定义角色（含 chat:write，不含 chat:full_access 与 provider:manage）与普通成员
    const roleRes = await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '受限开发', description: '仅对话', permissions: ['chat:write'] },
    })
    expect(roleRes.statusCode).toBe(201)
    const customRoleId = roleRes.json().data.role.id as string

    const createUserRes = await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: {
        username: 'dev01',
        nickname: '研发一号 🚀',
        password: 'DevPassword123',
        roleIds: [customRoleId],
      },
    })
    expect(createUserRes.statusCode).toBe(201)
    const devUserId = createUserRes.json().data.user.id as string
    expect(isValidUserId(devUserId)).toBe(true)

    // 4. 仅支持用户名登录（忽略大小写），传入 userId 必须被拒绝
    const loginByUserId = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: devUserId, password: 'DevPassword123' },
    })
    expect(loginByUserId.statusCode).toBe(401)

    const loginByUsername = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'dev01', password: 'DevPassword123' },
    })
    expect(loginByUsername.statusCode).toBe(200)
    const devJwt = loginByUsername.json().data.token as string

    const loginByUpperUsername = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'DEV01', password: 'DevPassword123' },
    })
    expect(loginByUpperUsername.statusCode).toBe(200)

    // 5. 普通成员读取模型供应商时，必须脱敏剥离明文 apiKey；管理员仍可见
    const devProviders = await app.inject({
      method: 'GET',
      url: '/v1/model-providers',
      headers: { authorization: `Bearer ${devJwt}` },
    })
    expect(devProviders.statusCode).toBe(200)
    expect(devProviders.json().data.providers[0].hasApiKey).toBe(true)
    expect(devProviders.json().data.providers[0].apiKey).toBeUndefined()

    const adminProviders = await app.inject({
      method: 'GET',
      url: '/v1/model-providers',
      headers: { authorization: `Bearer ${adminJwt}` },
    })
    expect(adminProviders.statusCode).toBe(200)
    expect(adminProviders.json().data.providers[0].apiKey).toBe('sk-secret-value-should-be-redacted')

    // 6. 普通成员无权访问 RBAC 管理接口（403 PERMISSION_DENIED）
    const forbiddenRbac = await app.inject({
      method: 'GET',
      url: '/v1/users',
      headers: { authorization: `Bearer ${devJwt}` },
    })
    expect(forbiddenRbac.statusCode).toBe(403)
    expect(forbiddenRbac.json().code).toBe(52301)

    // 7. 普通成员无 chat:full_access，创建 permissionMode='full' 会话被 403 拦截；创建 auto 会话成功
    const fullSessionRes = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${devJwt}` },
      payload: { agentId: 'main', permissionMode: 'full' },
    })
    expect(fullSessionRes.statusCode).toBe(403)

    const autoSessionRes = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${devJwt}` },
      payload: { agentId: 'main', permissionMode: 'auto' },
    })
    expect(autoSessionRes.statusCode).toBe(201)

    // 8. 修改密码返回新 JWT，旧 JWT 立即失效
    const changePwdRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/password',
      headers: { authorization: `Bearer ${devJwt}` },
      payload: { currentPassword: 'DevPassword123', newPassword: 'NewDevPassword456' },
    })
    expect(changePwdRes.statusCode).toBe(200)
    const refreshedJwt = changePwdRes.json().data.token as string

    const staleMe = await app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${devJwt}` },
    })
    expect(staleMe.statusCode).toBe(401)

    const freshMe = await app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${refreshedJwt}` },
    })
    expect(freshMe.statusCode).toBe(200)
    expect(freshMe.json().data.principal.userId).toBe(devUserId)

    // 9. 用户 JWT 可在有效期内续期；Gateway Token 不参与续期；旧 JWT 改密后不可续期
    const renewRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/session/renew',
      headers: { authorization: `Bearer ${refreshedJwt}`, 'x-keiko-client': 'web' },
      payload: {},
    })
    expect(renewRes.statusCode).toBe(200)
    expect(renewRes.headers['cache-control']).toBe('no-store')
    const renewedJwt = renewRes.json().data.token as string
    expect(renewedJwt).not.toBe(refreshedJwt)
    expect(Number.isFinite(Date.parse(renewRes.json().data.expiresAt as string))).toBe(true)
    expect((await app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${renewedJwt}` },
    })).statusCode).toBe(200)

    const staleRenewRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/session/renew',
      headers: { authorization: `Bearer ${devJwt}` },
      payload: {},
    })
    expect(staleRenewRes.statusCode).toBe(401)
    expect(staleRenewRes.json().code).toBe(50102)

    const gatewayTokenRenew = await app.inject({
      method: 'POST',
      url: '/v1/auth/session/renew',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: {},
    })
    expect(gatewayTokenRenew.statusCode).toBe(400)

    const invalidBodyRenew = await app.inject({
      method: 'POST',
      url: '/v1/auth/session/renew',
      headers: { authorization: `Bearer ${renewedJwt}` },
      payload: { unexpected: true },
    })
    expect(invalidBodyRenew.statusCode).toBe(400)

    // 10. 管理员强制下线后，最新 JWT 也立即失效且不能续期
    const revokeRes = await app.inject({
      method: 'POST',
      url: `/v1/users/${devUserId}/revoke-sessions`,
      headers: { authorization: `Bearer ${adminJwt}` },
    })
    expect(revokeRes.statusCode).toBe(200)

    const revokedMe = await app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${refreshedJwt}` },
    })
    expect(revokedMe.statusCode).toBe(401)
    expect((await app.inject({
      method: 'POST',
      url: '/v1/auth/session/renew',
      headers: { authorization: `Bearer ${renewedJwt}` },
      payload: {},
    })).statusCode).toBe(401)
  })

  it('blocks web gateway-token access by default (allowGatewayTokenWebLogin defaults to false) while allowing loopback non-web CLI and removes browser-authorization routes', async () => {
    const env = createFakeDeps()
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })

    expect((await app.inject({ method: 'GET', url: '/v1/auth/mode' })).json().data).toEqual({
      initialized: false,
      allowGatewayTokenWebLogin: false,
      instanceId: 'inst-rbac-test',
    })

    // 已下线的桌面自动配对端点返回 404
    expect((await app.inject({
      method: 'POST',
      url: '/v1/gateway/browser-authorizations',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'cli' },
    })).statusCode).toBe(404)
    expect((await app.inject({
      method: 'POST',
      url: '/v1/gateway/browser-authorizations/redeem',
      payload: { code: 'a'.repeat(43) },
    })).statusCode).toBe(404)

    // 初始化首个管理员（无 Token 建号）
    const bootRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/bootstrap',
      payload: { username: 'admin', nickname: '管理员', password: 'AdminPassword123' },
    })
    expect(bootRes.statusCode).toBe(201)

    // 默认配置下，初始化后 Web 客户端携带 gateway-token 被拒 401
    const webAttempt = await app.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'web' },
    })
    expect(webAttempt.statusCode).toBe(401)
    expect(webAttempt.json().code).toBe(50102)

    // 本机回环 CLI 客户端仍可用 gateway-token
    const cliAttempt = await app.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'cli' },
    })
    expect(cliAttempt.statusCode).toBe(200)
    expect(GATEWAY_ERROR_CODES.PERMISSION_DENIED).toBe('PERMISSION_DENIED')
  })

  it('blocks P0-1 directory/file-preview full bypass, P1-1 Agent full inheritance bypass, and allows P1-3 vault status read', async () => {
    const env = createFakeDeps()
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })

    const bootRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/bootstrap',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { username: 'admin', nickname: '管理员', password: 'AdminPassword123' },
    })
    expect(bootRes.statusCode).toBe(201)
    const adminJwt = bootRes.json().data.token as string

    // 创建零权限 viewer 和仅 chat:write + chat:approve 的 member
    const createViewer = await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'viewer01', nickname: '只读访客', password: 'ViewerPassword123', roleIds: ['viewer'] },
    })
    expect(createViewer.statusCode).toBe(201)

    const createMember = await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'member01', nickname: '普通成员', password: 'MemberPassword123', roleIds: ['member'] },
    })
    expect(createMember.statusCode).toBe(201)

    const viewerJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'viewer01', password: 'ViewerPassword123' },
    })).json().data.token as string

    const memberJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'member01', password: 'MemberPassword123' },
    })).json().data.token as string

    // P0-1a: viewer 显式传 permissionMode=full 读取敏感目录被 403 拦截
    const previewExplicitFull = await app.inject({
      method: 'GET',
      url: `/v1/system/file-preview?agentId=main&directory=${encodeURIComponent(env.secretDir)}&path=gateway-token&permissionMode=full`,
      headers: { authorization: `Bearer ${viewerJwt}` },
    })
    expect(previewExplicitFull.statusCode).toBe(403)
    expect(previewExplicitFull.json().code).toBe(52301)

    const dirExplicitFull = await app.inject({
      method: 'GET',
      url: `/v1/system/directories?agentId=main&path=${encodeURIComponent(env.secretDir)}&permissionMode=full`,
      headers: { authorization: `Bearer ${viewerJwt}` },
    })
    expect(dirExplicitFull.statusCode).toBe(403)

    // P0-1b: viewer 试图借助 accessMode=full 的 Agent 省略 permissionMode 读取敏感目录时，自动降级为 auto 并命中排除目录 PATH_ESCAPE 拦截
    const previewInheritedFull = await app.inject({
      method: 'GET',
      url: `/v1/system/file-preview?agentId=full-agent&directory=${encodeURIComponent(env.secretDir)}&path=gateway-token`,
      headers: { authorization: `Bearer ${viewerJwt}` },
    })
    expect(previewInheritedFull.statusCode).toBe(400)
    expect(previewInheritedFull.body).not.toContain(GATEWAY_TOKEN)

    // P0-1c: 管理员（含 chat:full_access）显式 full 访问仍正常工作
    const adminPreviewFull = await app.inject({
      method: 'GET',
      url: `/v1/system/file-preview?agentId=main&directory=${encodeURIComponent(env.secretDir)}&path=gateway-token&permissionMode=full`,
      headers: { authorization: `Bearer ${adminJwt}` },
    })
    expect(adminPreviewFull.statusCode).toBe(200)

    // P1-1a: member 无 chat:full_access，省略 permissionMode 或传 null 绑定 full-agent 均被 403 拦截
    const inheritCreateOmitted = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${memberJwt}` },
      payload: { agentId: 'full-agent' },
    })
    expect(inheritCreateOmitted.statusCode).toBe(403)
    expect(inheritCreateOmitted.json().code).toBe(52301)

    const inheritCreateNull = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${memberJwt}` },
      payload: { agentId: 'full-agent', permissionMode: null },
    })
    expect(inheritCreateNull.statusCode).toBe(403)

    // P1-1b: member 显式指定 permissionMode=auto 创建会话允许，但后续置 null 恢复继承 full-agent 被 403 拦截
    const explicitAutoCreate = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${memberJwt}` },
      payload: { agentId: 'full-agent', permissionMode: 'auto' },
    })
    expect(explicitAutoCreate.statusCode).toBe(201)
    const memberSessionId = explicitAutoCreate.json().data.session.id as string

    // 仅有 chat:write 可在 Web 续聊，附带同步目标需要额外授权，来源只取认证主体。
    const targetsUrl = '/v1/sessions/chan-session/reply-targets'
    expect((await app.inject({ method: 'GET', url: targetsUrl, headers: { authorization: `Bearer ${memberJwt}` } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: targetsUrl, headers: { authorization: `Bearer ${adminJwt}` } })).statusCode).toBe(200)
    const submit = (jwt: string, payload: Record<string, string>) => app.inject({
      method: 'POST', url: '/v1/sessions/chan-session/inputs', payload,
      headers: { authorization: `Bearer ${jwt}`, 'idempotency-key': 'web-1' },
    })
    expect((await submit(memberJwt, { input: '继续', targetInboxId: 'in-1' })).statusCode).toBe(403)
    expect((await submit(memberJwt, { input: '继续' })).statusCode).toBe(202)
    expect((await submit(adminJwt, { input: '继续', operatorId: 'other' })).statusCode).toBe(400)
    expect((await submit(adminJwt, { input: '继续', targetInboxId: 'in-1' })).statusCode).toBe(202)
    expect(env.serverDeps.inputs.submit).toHaveBeenLastCalledWith('chan-session', expect.objectContaining({ input: '继续' }), 'web-1',
      { kind: 'web', operatorId: bootRes.json<{ data: LoginResponse }>().data.principal.userId, targetInboxId: 'in-1' })

    const revertToInherit = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${memberSessionId}`,
      headers: { authorization: `Bearer ${memberJwt}` },
      payload: { permissionMode: null },
    })
    expect(revertToInherit.statusCode).toBe(403)

    // P1-1c: 管理员创建的 full-agent 继承会话，无 chat:full_access 的 member 无法直接发起 Run、恢复 Run 或恢复输入队列
    const adminFullSession = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { agentId: 'full-agent' },
    })
    expect(adminFullSession.statusCode).toBe(201)
    const adminFullSessionId = adminFullSession.json().data.session.id as string

    const memberRunOnFull = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${adminFullSessionId}/runs`,
      headers: { authorization: `Bearer ${memberJwt}`, 'idempotency-key': 'idem-full-run-1' },
      payload: { input: 'hello' },
    })
    expect(memberRunOnFull.statusCode).toBe(403)
    expect(memberRunOnFull.json().code).toBe(52301)

    const adminRunOnFull = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${adminFullSessionId}/runs`,
      headers: { authorization: `Bearer ${adminJwt}`, 'idempotency-key': 'idem-full-run-admin-1' },
      payload: { input: 'hello' },
    })
    expect(adminRunOnFull.statusCode).toBe(202)
    const adminFullRunId = adminRunOnFull.json().data.run.id as string

    const memberResumeRunOnFull = await app.inject({
      method: 'POST',
      url: `/v1/runs/${adminFullRunId}/resume`,
      headers: { authorization: `Bearer ${memberJwt}` },
    })
    expect(memberResumeRunOnFull.statusCode).toBe(403)
    expect(memberResumeRunOnFull.json().code).toBe(52301)

    const adminResumeRunOnFull = await app.inject({
      method: 'POST',
      url: `/v1/runs/${adminFullRunId}/resume`,
      headers: { authorization: `Bearer ${adminJwt}` },
    })
    expect(adminResumeRunOnFull.statusCode).toBe(200)

    const memberResumeInputsOnFull = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${adminFullSessionId}/inputs/resume`,
      headers: { authorization: `Bearer ${memberJwt}` },
    })
    expect(memberResumeInputsOnFull.statusCode).toBe(403)
    expect(memberResumeInputsOnFull.json().code).toBe(52301)

    const adminResumeInputsOnFull = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${adminFullSessionId}/inputs/resume`,
      headers: { authorization: `Bearer ${adminJwt}` },
    })
    expect(adminResumeInputsOnFull.statusCode).toBe(200)

    // P1-3: member 可读取保险库初始化/解锁状态（审批流必需），但不暴露 items 列表且写操作仍 403
    const memberVaultView = await app.inject({
      method: 'GET',
      url: '/v1/vault',
      headers: { authorization: `Bearer ${memberJwt}` },
    })
    expect(memberVaultView.statusCode).toBe(200)
    expect(memberVaultView.json().data.vault).toEqual({
      initialized: true,
      unlocked: false,
      items: [],
    })

    const memberVaultLock = await app.inject({
      method: 'POST',
      url: '/v1/vault/lock',
      headers: { authorization: `Bearer ${memberJwt}` },
    })
    expect(memberVaultLock.statusCode).toBe(403)

    const adminVaultView = await app.inject({
      method: 'GET',
      url: '/v1/vault',
      headers: { authorization: `Bearer ${adminJwt}` },
    })
    expect(adminVaultView.statusCode).toBe(200)
    expect(adminVaultView.json().data.vault.items).toHaveLength(1)
  })

  it('enforces P1-2 login rate limits across case variants, resists bucket flooding, and caps per-IP spraying', async () => {
    const db = new Database(':memory:')
    migrateStorage(db, 'global')
    const rbacStore = new RbacStore(db)
    const authService = new AuthService({
      store: rbacStore,
      instanceId: 'inst-rate-test',
      gatewayToken: GATEWAY_TOKEN,
      rateLimit: {
        windowMs: 15 * 60 * 1000,
        maxAccountFailures: 3,
        maxIpFailures: 6,
        maxBuckets: 4,
      },
    })
    cleanups.push(() => {
      db.close()
    })

    const booted = await authService.bootstrapAdmin(
      { username: 'rootadmin', nickname: '管理员', password: 'AdminPassword123' },
      'system:gateway',
    )
    const adminUserId = booted.principal.userId

    // 1. 同一来源 IP 下，同一账号不同大小写交替失败 3 次即触发「IP+账号」锁定，但其他来源 IP 不受跨 IP 锁号影响
    await expect(authService.login('rootadmin', 'wrong-1', '10.0.0.1')).rejects.toMatchObject({ code: GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS })
    await expect(authService.login('ROOTADMIN', 'wrong-2', '10.0.0.1')).rejects.toMatchObject({ code: GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS })
    await expect(authService.login('RootAdmin', 'wrong-3', '10.0.0.1')).rejects.toMatchObject({ code: GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS })
    await expect(authService.login('rootadmin', 'AdminPassword123', '10.0.0.1')).rejects.toMatchObject({ code: GATEWAY_ERROR_CODES.AUTH_RATE_LIMITED })
    await expect(authService.login('rootadmin', 'AdminPassword123', '10.0.0.2')).resolves.toMatchObject({
      principal: { userId: adminUserId },
    })

    // 2. 桶洪泛（远超 maxBuckets=4 的噪声账号失败）无法淘汰已锁定桶
    for (let i = 0; i < 12; i += 1) {
      await expect(authService.login(`ghost${i}`, 'bad', `10.1.0.${i + 1}`)).rejects.toMatchObject({
        code: GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS,
      })
    }
    await expect(authService.login('rootadmin', 'AdminPassword123', '10.0.0.1')).rejects.toMatchObject({
      code: GATEWAY_ERROR_CODES.AUTH_RATE_LIMITED,
    })

    // 3. 单 IP 密码喷洒聚合上限：同一 IP 对 6 个不同不存在账号各失败 1 次后，第 7 次直接触发 IP 限流
    for (let i = 0; i < 6; i += 1) {
      await expect(authService.login(`spray${i}`, 'bad', '10.0.0.99')).rejects.toMatchObject({
        code: GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS,
      })
    }
    await expect(authService.login('rootadmin', 'AdminPassword123', '10.0.0.99')).rejects.toMatchObject({
      code: GATEWAY_ERROR_CODES.AUTH_RATE_LIMITED,
    })
  })

  it('exposes /setup as a public Web UI page route without requiring bearer auth', async () => {
    expect(isWebUiRequest('GET', '/setup')).toBe(true)
    expect(isWebUiRequest('HEAD', '/setup')).toBe(true)
    expect(isWebUiRequest('POST', '/setup')).toBe(false)

    const env = createFakeDeps()
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })

    const response = await app.inject({ method: 'GET', url: '/setup' })
    expect(response.statusCode).not.toBe(401)
    expect(response.statusCode).not.toBe(404)
  })

  it('decouples file_manager:read / file_manager:write from git:write and removes workspace:write', async () => {
    const env = createFakeDeps()
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })

    const bootRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/bootstrap',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { username: 'admin', nickname: '管理员', password: 'AdminPassword123' },
    })
    expect(bootRes.statusCode).toBe(201)
    const adminJwt = bootRes.json().data.token as string

    // /v1/gateway/status 返回宿主机用户主目录 homeDirectory
    const statusRes = await app.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${adminJwt}` },
    })
    expect(statusRes.statusCode).toBe(200)
    expect(typeof statusRes.json().data.homeDirectory).toBe('string')
    expect((statusRes.json().data.homeDirectory as string).length).toBeGreaterThan(0)

    // 旧权限码 workspace:write 已移除，创建角色时必须拒绝
    const legacyRoleRes = await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '旧工作区写角色', permissions: ['workspace:write'] },
    })
    expect(legacyRoleRes.statusCode).toBe(400)

    const fmReadRoleRes = await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '文件只读员', permissions: ['file_manager:read'] },
    })
    expect(fmReadRoleRes.statusCode).toBe(201)
    const fmReadRoleId = fmReadRoleRes.json().data.role.id as string

    const fmWriteRoleRes = await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '文件管理员', permissions: ['file_manager:write'] },
    })
    expect(fmWriteRoleRes.statusCode).toBe(201)
    const fmWriteRoleId = fmWriteRoleRes.json().data.role.id as string

    const gitRoleRes = await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '仅 Git 提交', permissions: ['git:write'] },
    })
    expect(gitRoleRes.statusCode).toBe(201)
    const gitRoleId = gitRoleRes.json().data.role.id as string

    await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'fmreader', nickname: '文件只读', password: 'ReaderPassword123', roleIds: [fmReadRoleId] },
    })
    await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'editor01', nickname: '文件编辑员', password: 'EditorPassword123', roleIds: [fmWriteRoleId] },
    })
    await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'committer01', nickname: 'Git 提交员', password: 'CommitterPassword123', roleIds: [gitRoleId] },
    })

    const readerJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'fmreader', password: 'ReaderPassword123' },
    })).json().data.token as string

    const editorJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'editor01', password: 'EditorPassword123' },
    })).json().data.token as string

    const committerJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'committer01', password: 'CommitterPassword123' },
    })).json().data.token as string

    // 仅含 file_manager:read：可读取任意目录（含原 excludedRoots 内的 secretDir），但写操作返回 403
    const readerTree = await app.inject({
      method: 'GET',
      url: `/v1/file-manager/tree?root=${encodeURIComponent(env.secretDir)}`,
      headers: { authorization: `Bearer ${readerJwt}` },
    })
    expect(readerTree.statusCode).toBe(200)
    expect(readerTree.json().data.parentDirectory).toBe(env.dir)
    expect(readerTree.json().data.entries.some((entry: { name: string }) => entry.name === 'gateway-token')).toBe(true)

    const readerWriteDenied = await app.inject({
      method: 'PUT',
      url: '/v1/file-manager/content',
      headers: { authorization: `Bearer ${readerJwt}`, 'if-none-match': '*' },
      payload: { root: env.dir, path: 'denied.txt', content: 'no' },
    })
    expect(readerWriteDenied.statusCode).toBe(403)
    expect(readerWriteDenied.json().code).toBe(52301)

    const uploadUrl = `/v1/file-manager/uploads?${new URLSearchParams({ root: env.dir, path: 'photo' })}`
    const uploadHeaders = { 'content-type': 'application/octet-stream', 'if-none-match': '*' }
    const readerUpload = await app.inject({
      method: 'POST', url: uploadUrl, headers: { ...uploadHeaders, authorization: `Bearer ${readerJwt}` },
      payload: Buffer.alloc(FILE_MANAGER_UPLOAD_MAX_BYTES + 1),
    })
    expect(readerUpload.statusCode).toBe(403)
    expect(readerUpload.json().code).toBe(52301)
    expect(fs.existsSync(path.join(env.dir, 'photo'))).toBe(false)

    // 仅含 file_manager:write：读写文件管理器与根目录修改全部放行，Git 写操作全部返回 403
    const editorReadTree = await app.inject({
      method: 'GET',
      url: `/v1/file-manager/tree?root=${encodeURIComponent(env.dir)}`,
      headers: { authorization: `Bearer ${editorJwt}` },
    })
    expect(editorReadTree.statusCode).toBe(200)

    const editorWriteFile = await app.inject({
      method: 'PUT',
      url: '/v1/file-manager/content',
      headers: { authorization: `Bearer ${editorJwt}`, 'if-none-match': '*' },
      payload: { root: env.dir, path: 'hello.txt', content: 'hi' },
    })
    expect(editorWriteFile.statusCode).toBe(201)
    const editorUpload = await app.inject({
      method: 'POST', url: uploadUrl, headers: { ...uploadHeaders, authorization: `Bearer ${editorJwt}` }, payload: Buffer.of(0xff, 0),
    })
    expect(editorUpload.statusCode).toBe(201)
    expect(editorUpload.json().data).toMatchObject({ name: 'photo', size: 2, overwritten: false })
    expect(fs.readFileSync(path.join(env.dir, 'photo'))).toEqual(Buffer.of(0xff, 0))

    // 支持直接重命名和删除根目录本身（path: ""）
    const rootToModify = path.join(env.dir, 'modifiable-root')
    fs.mkdirSync(rootToModify)
    const renameRootRes = await app.inject({
      method: 'POST',
      url: '/v1/file-manager/rename',
      headers: { authorization: `Bearer ${editorJwt}` },
      payload: { root: rootToModify, path: '', newPath: 'renamed-root' },
    })
    expect(renameRootRes.statusCode).toBe(200)
    const renamedRootPath = renameRootRes.json().data.path as string
    expect(renamedRootPath).toBe(path.join(env.dir, 'renamed-root'))

    const deleteRootRes = await app.inject({
      method: 'DELETE',
      url: `/v1/file-manager/entry?root=${encodeURIComponent(renamedRootPath)}&path=&recursive=true`,
      headers: { authorization: `Bearer ${editorJwt}` },
    })
    expect(deleteRootRes.statusCode).toBe(200)
    expect(fs.existsSync(renamedRootPath)).toBe(false)

    for (const [url, payload] of [
      ['/v1/system/git-commit', { agentId: 'main', path: env.dir, message: 'feat: test', includeUnstaged: true }],
      ['/v1/system/git-push', { agentId: 'main', path: env.dir, remote: null }],
      ['/v1/system/git-commit-message', { agentId: 'main', path: env.dir, includeUnstaged: true }],
    ] as const) {
      const denied = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${editorJwt}` },
        payload,
      })
      expect(denied.statusCode).toBe(403)
      expect(denied.json().code).toBe(52301)
    }

    // 仅含 git:write：文件管理器读与写全部返回 403，Git 写操作全部放行
    const committerReadTree = await app.inject({
      method: 'GET',
      url: `/v1/file-manager/tree?root=${encodeURIComponent(env.dir)}`,
      headers: { authorization: `Bearer ${committerJwt}` },
    })
    expect(committerReadTree.statusCode).toBe(403)
    expect(committerReadTree.json().code).toBe(52301)

    const committerWriteFile = await app.inject({
      method: 'PUT',
      url: '/v1/file-manager/content',
      headers: { authorization: `Bearer ${committerJwt}`, 'if-none-match': '*' },
      payload: { root: env.dir, path: 'blocked.txt', content: 'no' },
    })
    expect(committerWriteFile.statusCode).toBe(403)
    expect(committerWriteFile.json().code).toBe(52301)

    const commitRes = await app.inject({
      method: 'POST',
      url: '/v1/system/git-commit',
      headers: { authorization: `Bearer ${committerJwt}` },
      payload: { agentId: 'main', path: env.dir, message: 'feat: test', includeUnstaged: true },
    })
    expect(commitRes.statusCode).toBe(200)

    const pushRes = await app.inject({
      method: 'POST',
      url: '/v1/system/git-push',
      headers: { authorization: `Bearer ${committerJwt}` },
      payload: { agentId: 'main', path: env.dir, remote: null },
    })
    expect(pushRes.statusCode).toBe(200)

    const messageRes = await app.inject({
      method: 'POST',
      url: '/v1/system/git-commit-message',
      headers: { authorization: `Bearer ${committerJwt}` },
      payload: { agentId: 'main', path: env.dir, includeUnstaged: true },
    })
    expect(messageRes.statusCode).toBe(200)
  })

  it('在基础路径下校验上传条件头、媒体类型与精确的二进制正文上限', async () => {
    const env = createFakeDeps()
    const app = await buildServer({ ...env.serverDeps, gatewayAccess: { basePath: '/workbench' } })
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })
    const directory = 'uploads'
    fs.mkdirSync(path.join(env.dir, directory))
    const url = (relative: string) => `/workbench/v1/file-manager/uploads?${new URLSearchParams({ root: env.dir, directory, path: relative })}`
    const headers = { 'content-type': 'application/octet-stream', 'if-none-match': '*', authorization: `Bearer ${GATEWAY_TOKEN}` }
    const empty = Buffer.alloc(0)

    const unauthenticated = await app.inject({ method: 'POST', url: url('unauthenticated'), payload: empty, headers: { ...headers, authorization: '' } })
    expect(unauthenticated.statusCode).toBe(401)
    const wrongType = await app.inject({ method: 'POST', url: url('wrong-type'), payload: 'not interpreted', headers: { ...headers, 'content-type': 'text/plain' } })
    expect(wrongType.statusCode).toBe(415)
    const missingType = await app.inject({ method: 'POST', url: url('missing-type'), headers: { authorization: headers.authorization, 'if-none-match': '*' } })
    expect(missingType.statusCode).toBe(415)
    const noCondition = await app.inject({ method: 'POST', url: url('no-condition'), payload: empty, headers: { authorization: headers.authorization, 'content-type': headers['content-type'] } })
    expect(noCondition.statusCode).toBe(428)
    for (const suffix of ['&path=duplicate', '&overwrite=true', '&directory=duplicate']) {
      const invalid = await app.inject({ method: 'POST', url: url('invalid') + suffix, payload: empty, headers })
      expect(invalid.statusCode).toBe(400)
    }
    const both = await app.inject({ method: 'POST', url: url('both'), payload: empty, headers: { ...headers, 'if-match': '"bad"' } })
    expect(both.statusCode).toBe(400)

    const emptyResult = await app.inject({ method: 'POST', url: url('empty'), payload: empty, headers })
    expect(emptyResult.statusCode).toBe(201)
    expect(emptyResult.headers['cache-control']).toBe('no-store')
    expect(emptyResult.json().data).toMatchObject({ size: 0, relativePath: 'uploads/empty' })

    const full = Buffer.alloc(FILE_MANAGER_UPLOAD_MAX_BYTES, 0xff)
    const boundary = await app.inject({ method: 'POST', url: url('full'), payload: full, headers })
    expect(boundary.statusCode).toBe(201)
    expect(boundary.json().data.size).toBe(FILE_MANAGER_UPLOAD_MAX_BYTES)
    expect(fs.readFileSync(path.join(env.dir, directory, 'full')).equals(full)).toBe(true)

    const large = await app.inject({ method: 'POST', url: url('unused/oversized'), payload: Buffer.alloc(full.length + 1), headers })
    expect(large.statusCode).toBe(413)
    expect(large.json()).toMatchObject({ code: 50418, msg: expect.stringContaining('10 MiB') })
    const chunked = await app.inject({ method: 'POST', url: url('unused/chunked'), payload: Readable.from([full, Buffer.of(1)]), headers })
    expect(chunked.statusCode).toBe(413)
    expect(chunked.json().code).toBe(50418)

    const sameName = await app.inject({ method: 'POST', url: url('full'), payload: Buffer.of(1), headers })
    expect(sameName.statusCode).toBe(409)
    expect(sameName.json()).toMatchObject({ code: 50414, data: { currentRevision: expect.any(String) } })
    const replaced = await app.inject({ method: 'POST', url: url('full'), payload: Buffer.of(1), headers: {
      authorization: headers.authorization, 'content-type': headers['content-type'], 'if-match': `"${sameName.json().data.currentRevision}"`,
    } })
    expect(replaced.statusCode).toBe(200)
    expect(replaced.json().data).toMatchObject({ overwritten: true, size: 1 })
    expect(fs.readFileSync(path.join(env.dir, directory, 'full'))).toEqual(Buffer.of(1))
    expect(fs.readdirSync(path.join(env.dir, directory)).sort()).toEqual(['empty', 'full'])
  })

  it('正文接收满额不写盘，超时后回收名额和未完成正文', async () => {
    const env = createFakeDeps()
    const admitted: Array<() => void> = []
    const app = await buildServer(env.serverDeps, (server) => {
      server.addHook('preParsing', async (request, _reply, payload) => {
        if (request.routeOptions.config.gatewayRoutePath === '/v1/file-manager/uploads') admitted.shift()?.()
        return payload
      })
    })
    const streams: PassThrough[] = []
    const pending: Array<Promise<unknown>> = []
    cleanups.push(async () => {
      vi.useRealTimers()
      for (const stream of streams) stream.end()
      await Promise.allSettled(pending)
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })
    await app.ready()
    const url = (relative: string) => `/v1/file-manager/uploads?${new URLSearchParams({ root: env.dir, path: relative })}`
    const headers = { 'content-type': 'application/octet-stream', 'if-none-match': '*', authorization: `Bearer ${GATEWAY_TOKEN}` }
    const target = path.join(env.dir, 'same')
    fs.writeFileSync(target, 'old')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const start = (relative: string) => {
      const payload = new PassThrough()
      streams.push(payload)
      const entered = new Promise<void>((resolve) => admitted.push(resolve))
      const response = app.inject({ method: 'POST', url: url(relative), headers, payload }).then((result) => result)
      pending.push(response)
      payload.write(Buffer.of(1))
      return { entered, response }
    }
    const uploads = ['same', 'incomplete/file', 'third'].map(start)
    await Promise.all(uploads.map(({ entered }) => entered))
    const busy = await app.inject({ method: 'POST', url: url('busy/file'), headers, payload: Buffer.of(2) })
    expect(busy.statusCode).toBe(503)
    expect(busy.json().code).toBe(50419)
    expect(fs.readdirSync(env.dir).sort()).toEqual(['same', 'secret-data'])
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    for (const { response } of uploads) {
      const result = await response
      expect(result.statusCode).toBe(408)
      expect(result.headers.connection).toBe('close')
      expect(result.json().code).toBe(50007)
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
    expect(fs.readdirSync(env.dir).sort()).toEqual(['same', 'secret-data'])
    const recovered = await app.inject({ method: 'POST', url: url('recovered'), headers, payload: Buffer.of(3) })
    expect(recovered.statusCode).toBe(201)
  })

  it('真实 HTTP 连接中断后回收接收名额，不发布部分正文', async () => {
    const env = createFakeDeps()
    const entered: Array<() => void> = []
    const closed: Array<() => void> = []
    const requests: ClientRequest[] = []
    const app = await buildServer(env.serverDeps, (server) => {
      server.addHook('preParsing', async (request, reply, payload) => {
        if (request.routeOptions.config.gatewayRoutePath === '/v1/file-manager/uploads') {
          const notifyClosed = closed.shift()
          if (notifyClosed) reply.raw.once('close', notifyClosed)
          entered.shift()?.()
        }
        return payload
      })
    })
    cleanups.push(async () => {
      for (const request of requests) request.destroy()
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })
    const host = await app.listen({ host: '127.0.0.1', port: 0 })
    const url = (relative: string) => `${host}/v1/file-manager/uploads?${new URLSearchParams({ root: env.dir, path: relative })}`
    const headers = { 'content-type': 'application/octet-stream', 'if-none-match': '*', authorization: `Bearer ${GATEWAY_TOKEN}` }
    const start = (relative: string) => {
      const admitted = new Promise<void>((resolve) => entered.push(resolve))
      const settled = new Promise<void>((resolve) => closed.push(resolve))
      const request = httpRequest(url(relative), { method: 'POST', headers: { ...headers, 'content-length': '16' } })
      request.on('error', () => { /* 主动中断的连接不应干扰测试清理。 */ })
      request.write(Buffer.of(0xff))
      requests.push(request)
      return { admitted, settled, request }
    }
    const uploads = ['aborted/file', 'waiting-a', 'waiting-b'].map(start)
    await Promise.all(uploads.map(({ admitted }) => admitted))
    const busy = await fetch(url('busy'), { method: 'POST', headers, body: new Uint8Array([1]) })
    expect(busy.status).toBe(503)
    expect(await busy.json()).toMatchObject({ code: 50419 })
    uploads[0]!.request.destroy()
    await uploads[0]!.settled
    const next = await fetch(url('finished'), { method: 'POST', headers, body: new Uint8Array([0xff, 0, 1]) })
    expect(next.status).toBe(201)
    await next.json()
    expect(fs.readFileSync(path.join(env.dir, 'finished'))).toEqual(Buffer.of(0xff, 0, 1))
    expect(fs.readdirSync(env.dir).sort()).toEqual(['finished', 'secret-data'])
  })

  it('decouples user:manage and role:manage while letting user:manage list roles', async () => {
    const env = createFakeDeps()
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
    })

    const bootRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/bootstrap',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
      payload: { username: 'admin', nickname: '管理员', password: 'AdminPassword123' },
    })
    expect(bootRes.statusCode).toBe(201)
    const adminJwt = bootRes.json().data.token as string

    const userMgrRoleId = (await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '仅用户管理', permissions: ['user:manage'] },
    })).json().data.role.id as string

    const roleMgrRoleId = (await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '仅角色管理', permissions: ['role:manage'] },
    })).json().data.role.id as string

    await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'usermgr', nickname: '用户管理员', password: 'UserMgrPassword123', roleIds: [userMgrRoleId] },
    })
    await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'rolemgr', nickname: '角色管理员', password: 'RoleMgrPassword123', roleIds: [roleMgrRoleId] },
    })

    const userMgrJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'usermgr', password: 'UserMgrPassword123' },
    })).json().data.token as string

    const roleMgrJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'rolemgr', password: 'RoleMgrPassword123' },
    })).json().data.token as string

    // 仅含 user:manage：可管理用户与读取角色列表，但不能读取权限目录或编辑角色
    expect((await app.inject({ method: 'GET', url: '/v1/users', headers: { authorization: `Bearer ${userMgrJwt}` } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/v1/roles', headers: { authorization: `Bearer ${userMgrJwt}` } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/v1/permissions', headers: { authorization: `Bearer ${userMgrJwt}` } })).statusCode).toBe(403)
    expect((await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${userMgrJwt}` },
      payload: { name: '无权创建', permissions: [] },
    })).statusCode).toBe(403)

    // 仅含 role:manage：可读取权限目录与管理角色，但不能访问用户接口
    expect((await app.inject({ method: 'GET', url: '/v1/permissions', headers: { authorization: `Bearer ${roleMgrJwt}` } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/v1/roles', headers: { authorization: `Bearer ${roleMgrJwt}` } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/v1/users', headers: { authorization: `Bearer ${roleMgrJwt}` } })).statusCode).toBe(403)
    expect((await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${roleMgrJwt}` },
      payload: { username: 'blocked01', nickname: '被拒', password: 'BlockedPassword123', roleIds: ['viewer'] },
    })).statusCode).toBe(403)
  })

  it('supports one-way online disabling of gateway-token web login with keiko.json persistence and emergency JSON recovery', async () => {
    const settingsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-auth-policy-')))
    const settingsFile = path.join(settingsDir, 'keiko.json')
    fs.writeFileSync(settingsFile, JSON.stringify({
      version: 1,
      gateway: {
        port: 16369,
        auth: {
          allowGatewayTokenWebLogin: true,
          sessionTtlHours: 48,
        },
      },
    }, null, 2), 'utf8')
    const settingsManager = new SettingsManager(settingsFile)

    let persistCalls = 0
    let shouldFailPersist = false
    const env = createFakeDeps({
      allowGatewayTokenWebLogin: true,
      persistDisableGatewayTokenWebLogin: () => {
        persistCalls += 1
        if (shouldFailPersist) throw new Error('disk full')
        const current = settingsManager.loadSettings()
        settingsManager.saveSettings({
          gateway: {
            ...current.gateway,
            auth: {
              ...current.gateway?.auth,
              allowGatewayTokenWebLogin: false,
            },
          },
        })
      },
    })
    const app = await buildServer(env.serverDeps)
    cleanups.push(async () => {
      await app.close()
      env.db.close()
      fs.rmSync(env.dir, { recursive: true, force: true })
      fs.rmSync(settingsDir, { recursive: true, force: true })
    })

    // 1. 未初始化任何内置用户前禁止关闭 Web 端 Token 登录
    const beforeBoot = await app.inject({
      method: 'POST',
      url: '/v1/auth/gateway-token-web-login/disable',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'web' },
    })
    expect(beforeBoot.statusCode).toBe(409)
    expect(persistCalls).toBe(0)

    // 2. 初始化管理员并创建仅含 user:manage 的角色，确认其无权修改全局认证策略
    const bootRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/bootstrap',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'web' },
      payload: { username: 'admin', nickname: '管理员', password: 'AdminPassword123' },
    })
    expect(bootRes.statusCode).toBe(201)
    const adminJwt = bootRes.json().data.token as string

    const userMgrRoleId = (await app.inject({
      method: 'POST',
      url: '/v1/roles',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: '仅用户管理', permissions: ['user:manage'] },
    })).json().data.role.id as string
    await app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { username: 'usermgr2', nickname: '成员管理员', password: 'UserMgrPassword123', roleIds: [userMgrRoleId] },
    })
    const userMgrJwt = (await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { username: 'usermgr2', password: 'UserMgrPassword123' },
    })).json().data.token as string

    const forbiddenRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/gateway-token-web-login/disable',
      headers: { authorization: `Bearer ${userMgrJwt}`, 'x-keiko-client': 'web' },
    })
    expect(forbiddenRes.statusCode).toBe(403)
    expect(persistCalls).toBe(0)

    // 3. 拒绝包含未知字段的请求体
    const badBodyRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/gateway-token-web-login/disable',
      headers: { authorization: `Bearer ${adminJwt}`, 'x-keiko-client': 'web' },
      payload: { allowGatewayTokenWebLogin: true },
    })
    expect(badBodyRes.statusCode).toBe(400)
    expect(persistCalls).toBe(0)

    // 4. 写盘失败时不得提前修改内存状态
    shouldFailPersist = true
    const failedPersistRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/gateway-token-web-login/disable',
      headers: { authorization: `Bearer ${adminJwt}`, 'x-keiko-client': 'web' },
    })
    expect(failedPersistRes.statusCode).toBe(500)
    expect((await app.inject({ method: 'GET', url: '/v1/auth/mode' })).json().data).toEqual({
      initialized: true,
      allowGatewayTokenWebLogin: true,
      instanceId: 'inst-rbac-test',
    })

    // 5. 正常关闭：立即生效并原子落盘，保留 gateway 下其他字段
    shouldFailPersist = false
    const disableRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/gateway-token-web-login/disable',
      headers: { authorization: `Bearer ${adminJwt}`, 'x-keiko-client': 'web' },
    })
    expect(disableRes.statusCode).toBe(200)
    expect(disableRes.json().data).toEqual({
      initialized: true,
      allowGatewayTokenWebLogin: false,
      instanceId: 'inst-rbac-test',
    })

    const savedSettings = settingsManager.loadSettings()
    expect(savedSettings.gateway).toEqual({
      port: 16369,
      auth: {
        allowGatewayTokenWebLogin: false,
        sessionTtlHours: 48,
      },
    })

    expect((await app.inject({ method: 'GET', url: '/v1/auth/mode' })).json().data).toEqual({
      initialized: true,
      allowGatewayTokenWebLogin: false,
      instanceId: 'inst-rbac-test',
    })

    // 关闭后立即拒绝 Web 端及非回环 gateway-token，同时保留本机回环 CLI 与管理员 JWT
    expect((await app.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'web' },
    })).statusCode).toBe(401)
    expect((await app.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'cli' },
    })).statusCode).toBe(200)
    expect((await app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${adminJwt}`, 'x-keiko-client': 'web' },
    })).statusCode).toBe(200)

    // 重复调用幂等，不再重复触发写盘
    const callsBeforeRepeat = persistCalls
    const repeatRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/gateway-token-web-login/disable',
      headers: { authorization: `Bearer ${adminJwt}`, 'x-keiko-client': 'web' },
    })
    expect(repeatRes.statusCode).toBe(200)
    expect(persistCalls).toBe(callsBeforeRepeat)

    // 6. 应急恢复：管理员手工修改 keiko.json 改回 true 并重启实例后，Web 端 Token 登录恢复可用
    fs.writeFileSync(settingsFile, JSON.stringify({
      ...savedSettings,
      gateway: {
        ...savedSettings.gateway,
        auth: {
          ...savedSettings.gateway?.auth,
          allowGatewayTokenWebLogin: true,
        },
      },
    }, null, 2), 'utf8')
    const recoveredSettings = settingsManager.loadSettings()
    expect(recoveredSettings.gateway?.auth?.allowGatewayTokenWebLogin).toBe(true)

    const restartedAuthService = new AuthService({
      store: new RbacStore(env.db),
      instanceId: 'inst-rbac-test',
      gatewayToken: GATEWAY_TOKEN,
      allowGatewayTokenWebLogin: recoveredSettings.gateway?.auth?.allowGatewayTokenWebLogin,
    })
    const restartedApp = await buildServer({ ...env.serverDeps, authService: restartedAuthService })
    cleanups.push(async () => { await restartedApp.close() })

    expect((await restartedApp.inject({ method: 'GET', url: '/v1/auth/mode' })).json().data).toEqual({
      initialized: true,
      allowGatewayTokenWebLogin: true,
      instanceId: 'inst-rbac-test',
    })
    expect((await restartedApp.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, 'x-keiko-client': 'web' },
    })).statusCode).toBe(200)
  })

  it('keeps issued user JWT valid across full Gateway restart on the same dataRoot while rejecting tokens from another instance', async () => {
    const envA = createFakeDeps()
    const envB = createFakeDeps()
    const dataRootA = path.join(envA.dir, 'instance-a')
    const dataRootB = path.join(envB.dir, 'instance-b')
    cleanups.push(async () => {
      envA.db.close()
      envB.db.close()
      fs.rmSync(envA.dir, { recursive: true, force: true })
      fs.rmSync(envB.dir, { recursive: true, force: true })
    })

    const bootInstance = async (dataRoot: string, baseDeps: ReturnType<typeof createFakeDeps>['serverDeps']) => {
      const paths = resolveStoragePaths({ dataRoot })
      initializeStorageDirectories(paths)
      const lock = new StorageInstanceLock(paths)
      lock.acquire()
      try {
        const instanceId = loadOrCreateGatewayInstanceId(paths.configPath, lock)
        const token = new GatewayCredentialStore(path.join(paths.configPath, 'gateway-token')).ensure()
        const diskDb = new Database(paths.dbPath)
        migrateStorage(diskDb, 'global')
        const authService = new AuthService({
          store: new RbacStore(diskDb),
          instanceId,
          gatewayToken: token,
        })
        const app = await buildServer({
          ...baseDeps,
          gatewayToken: token,
          authService,
          getGatewayStatus: () => ({
            instanceId,
            pid: process.pid,
            version: '0.2.20',
            protocolVersion: 3,
            host: '127.0.0.1',
            port: 16369,
            state: 'ready',
            startedAt: new Date(0).toISOString(),
            dataRoot,
            homeDirectory: envA.dir,
            executable: process.execPath,
            capabilities: ['runs', 'sse', 'approvals', 'user-auth'],
          }),
        })
        return {
          instanceId,
          token,
          app,
          close: async () => {
            await app.close()
            diskDb.close()
            lock.release()
          },
        }
      } catch (error) {
        lock.release()
        throw error
      }
    }

    // 第 1 轮启动：初始化管理员并创建普通用户后登录取得有效期内 JWT
    const firstBoot = await bootInstance(dataRootA, envA.serverDeps)
    let userJwt = ''
    let firstInstanceId = ''
    try {
      firstInstanceId = firstBoot.instanceId
      const bootRes = await firstBoot.app.inject({
        method: 'POST',
        url: '/v1/auth/bootstrap',
        headers: { authorization: `Bearer ${firstBoot.token}` },
        payload: { username: 'admin', nickname: '管理员', password: 'AdminPassword123' },
      })
      expect(bootRes.statusCode).toBe(201)
      const adminJwt = bootRes.json().data.token as string

      const createUserRes = await firstBoot.app.inject({
        method: 'POST',
        url: '/v1/users',
        headers: { authorization: `Bearer ${adminJwt}` },
        payload: { username: 'alice', nickname: 'Alice', password: 'AlicePassword123', roleIds: ['member'] },
      })
      expect(createUserRes.statusCode).toBe(201)

      const loginRes = await firstBoot.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { username: 'alice', password: 'AlicePassword123' },
      })
      expect(loginRes.statusCode).toBe(200)
      userJwt = loginRes.json().data.token as string
    } finally {
      await firstBoot.close()
    }

    // 第 2 轮启动同一数据目录（模拟完整 Gateway 重启）
    const restartedBoot = await bootInstance(dataRootA, envA.serverDeps)
    cleanups.push(() => restartedBoot.close())
    expect(restartedBoot.instanceId).toBe(firstInstanceId)

    const modeAfterRestart = await restartedBoot.app.inject({ method: 'GET', url: '/v1/auth/mode' })
    expect(modeAfterRestart.statusCode).toBe(200)
    expect(modeAfterRestart.json().data).toEqual({
      initialized: true,
      allowGatewayTokenWebLogin: false,
      instanceId: firstInstanceId,
    })

    const statusAfterRestart = await restartedBoot.app.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${userJwt}`, 'x-keiko-client': 'web' },
    })
    expect(statusAfterRestart.statusCode).toBe(200)
    expect(statusAfterRestart.json().data.instanceId).toBe(firstInstanceId)

    const meAfterRestart = await restartedBoot.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${userJwt}`, 'x-keiko-client': 'web' },
    })
    expect(meAfterRestart.statusCode).toBe(200)
    expect(meAfterRestart.json().data.principal.username).toBe('alice')

    // 另一独立数据目录实例拥有不同 instanceId，必须拒绝原实例的 JWT
    const secondInstance = await bootInstance(dataRootB, envB.serverDeps)
    cleanups.push(() => secondInstance.close())
    expect(secondInstance.instanceId).not.toBe(firstInstanceId)

    const rejectedOnOtherInstance = await secondInstance.app.inject({
      method: 'GET',
      url: '/v1/gateway/status',
      headers: { authorization: `Bearer ${userJwt}`, 'x-keiko-client': 'web' },
    })
    expect(rejectedOnOtherInstance.statusCode).toBe(401)
  })
})
