import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentConfig, McpToolDescriptor, SessionStore, TaskRuntime } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES, getGatewayHttpError } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { McpJsonConfigStore } from '../src/infrastructure/mcp-config-store.js'
import { McpServerRegistry } from '../src/infrastructure/mcp-server-registry.js'
import { McpServerService, type McpManagementRuntime } from '../src/infrastructure/mcp-server-service.js'
import { AuthService } from '../src/infrastructure/rbac/auth-service.js'
import { RbacStore } from '../src/infrastructure/rbac/rbac-store.js'
import { buildServer } from '../src/transport/http/server.js'

const GATEWAY_TOKEN = 'test-gateway-token-mcp-reload-123456'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

interface FakeRuntimeCalls {
  discovered: string[]
  retired: string[]
  disconnectedOAuth: string[]
}

interface FakeRuntimeOptions {
  discoverFailures?: ReadonlyMap<string, Error>
  retireFailures?: ReadonlySet<string>
}

interface HarnessOptions extends FakeRuntimeOptions {
  unusedServerIds?: ReadonlySet<string>
}

interface Harness {
  dir: string
  file: string
  registry: McpServerRegistry
  service: McpServerService
  calls: FakeRuntimeCalls
  unusedChecks: string[]
  writeServers(servers: Record<string, unknown>): void
}

function toolDescriptor(serverId: string): McpToolDescriptor {
  return {
    serverId,
    name: 'ping_tool',
    canonicalName: `mcp/${serverId}/ping_tool`,
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    schemaHash: `schema-${serverId}`,
    discoveredAt: new Date().toISOString(),
  }
}

function createFakeRuntime(calls: FakeRuntimeCalls, options: FakeRuntimeOptions = {}): McpManagementRuntime {
  return {
    async test() {
      return { protocolVersion: '2026-07-28' }
    },
    async discover(server) {
      calls.discovered.push(server.id)
      const failure = options.discoverFailures?.get(server.id)
      if (failure) throw failure
      return { tools: [toolDescriptor(server.id)], catalogHash: `catalog-${server.id}`, warnings: [] }
    },
    async retire(serverId) {
      calls.retired.push(serverId)
      if (options.retireFailures?.has(serverId)) {
        throw Object.assign(new Error('MCP connection retire failed'), { code: GATEWAY_ERROR_CODES.MCP_CONNECTION_FAILED })
      }
    },
    async disconnectOAuth(serverId) {
      calls.disconnectedOAuth.push(serverId)
    },
  }
}

function createHarness(initialServers: Record<string, unknown>, options: HarnessOptions = {}): Harness {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-mcp-reload-')))
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'mcp.json')
  const writeServers = (servers: Record<string, unknown>): void => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, mcpServers: servers }, null, 2), { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600)
  }
  writeServers(initialServers)
  const store = new McpJsonConfigStore(file)
  const unusedChecks: string[] = []
  const registry = new McpServerRegistry(store, new StorageCoordinator(), async (serverId) => {
    unusedChecks.push(serverId)
    if (options.unusedServerIds?.has(serverId)) {
      throw Object.assign(new Error('MCP server is referenced by an executing Run'), { code: GATEWAY_ERROR_CODES.MCP_SERVER_IN_USE })
    }
  })
  const calls: FakeRuntimeCalls = { discovered: [], retired: [], disconnectedOAuth: [] }
  const service = new McpServerService(registry, createFakeRuntime(calls, options))
  return { dir, file, registry, service, calls, unusedChecks, writeServers }
}

async function createHttpContext(service: McpServerService, dir: string) {
  const db = new Database(':memory:')
  migrateStorage(db, 'global')
  cleanups.push(() => db.close())
  const rbacStore = new RbacStore(db)
  const authService = new AuthService({
    store: rbacStore,
    instanceId: 'inst-mcp-reload-test',
    gatewayToken: GATEWAY_TOKEN,
  })
  const admin = await authService.bootstrapAdmin({
    username: 'admin',
    nickname: 'Admin',
    password: 'Password123!',
  })
  const viewerUser = await authService.createUser({
    username: 'viewer',
    nickname: 'Viewer',
    password: 'Password123!',
    roleIds: ['viewer'],
  })
  const viewerLogin = await authService.login(viewerUser.username, 'Password123!')

  const agentConfig: AgentConfig = {
    id: 'main',
    name: 'Main',
    modelId: 'openai/gpt-5',
    workspace: dir,
    accessMode: 'auto',
    systemPrompt: '',
    maxModelTurns: 0,
    toolTimeoutMs: 30_000,
    approvalTimeoutMs: 60_000,
  }

  const app = await buildServer({
    store: {} as SessionStore,
    workspaceService: {} as WorkspaceService,
    runtime: {} as TaskRuntime,
    agentConfig,
    authService,
    gatewayToken: GATEWAY_TOKEN,
    requireAuth: true,
    mcpServerService: service,
  })
  cleanups.push(() => app.close())
  return { app, adminToken: admin.token, viewerToken: viewerLogin.token }
}

describe('Gateway MCP reload endpoint', () => {
  it('requires mcp:manage and returns an empty diff for an unchanged config', async () => {
    const harness = createHarness({})
    const { app, adminToken, viewerToken } = await createHttpContext(harness.service, harness.dir)

    const anonymous = await app.inject({ method: 'POST', url: '/v1/mcp/reload' })
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.json().code).toBe(getGatewayHttpError(GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED).code)

    const forbidden = await app.inject({
      method: 'POST',
      url: '/v1/mcp/reload',
      headers: { authorization: `Bearer ${viewerToken}` },
    })
    expect(forbidden.statusCode).toBe(403)

    const allowed = await app.inject({
      method: 'POST',
      url: '/v1/mcp/reload',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    expect(allowed.statusCode).toBe(200)
    expect(allowed.json().data).toEqual({ servers: [], added: [], updated: [], removed: [], failures: [] })
  })

  it('atomically applies mixed disk changes, preserves unchanged catalogs, and tracks retire/OAuth cleanup', async () => {
    const harness = createHarness({
      keep: { command: 'npx', args: ['keep'] },
      rename: { name: 'Rename Old', command: 'npx', args: ['rename'] },
      reconfig: { command: 'npx', args: ['reconfig'] },
      credChange: { command: 'npx', args: ['cred'], env: { API_KEY: 'old-credential-value' } },
      disable: { command: 'npx', args: ['disable'] },
      remove: { command: 'npx', args: ['remove'] },
      oauthRemoved: { url: 'https://oauth.example.com/mcp', oauth: { clientId: 'client-1', clientSecret: 'oauth-removed-secret' } },
      oauthChanged: { url: 'https://oauth.example.com/changed', oauth: { clientId: 'client-2', clientSecret: 'oauth-changed-secret' } },
      oauthCleared: { url: 'https://oauth.example.com/cleared', oauth: { clientId: 'client-3', clientSecret: 'oauth-cleared-secret' } },
    })
    await harness.service.refreshEnabledCatalogs()
    const keepBefore = await harness.service.getServer('keep')
    const renameBefore = await harness.service.getServer('rename')
    expect(keepBefore.server.catalogStatus).toBe('fresh')
    expect(keepBefore.tools).toHaveLength(1)
    expect(renameBefore.tools).toHaveLength(1)
    harness.calls.discovered.length = 0
    harness.calls.retired.length = 0
    harness.calls.disconnectedOAuth.length = 0
    harness.unusedChecks.length = 0

    harness.writeServers({
      keep: { command: 'npx', args: ['keep'] },
      rename: { name: 'Rename New', command: 'npx', args: ['rename'] },
      reconfig: { command: 'npx', args: ['reconfig-v2'] },
      credChange: { command: 'npx', args: ['cred'], env: { API_KEY: 'new-credential-value' } },
      disable: { enabled: false, command: 'npx', args: ['disable'] },
      oauthChanged: { url: 'https://oauth.example.com/changed-v2', oauth: { clientId: 'client-2' } },
      oauthCleared: { url: 'https://oauth.example.com/cleared', oauth: { clientId: 'client-3' } },
      addedEnabled: { command: 'npx', args: ['added-enabled'], env: { TOKEN: 'new-token-value' } },
      addedDisabled: { enabled: false, command: 'npx', args: ['added-disabled'] },
    })

    const { app, adminToken } = await createHttpContext(harness.service, harness.dir)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/mcp/reload',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    expect(res.statusCode).toBe(200)
    const data = res.json().data

    expect(data.added).toEqual(['addedEnabled', 'addedDisabled'])
    expect(data.updated).toEqual(['rename', 'reconfig', 'credChange', 'disable', 'oauthChanged', 'oauthCleared'])
    expect(data.removed).toEqual(['remove', 'oauthRemoved'])
    expect(data.failures).toEqual([])
    expect(data.servers.map((server: { id: string }) => server.id)).toEqual([
      'keep', 'rename', 'reconfig', 'credChange', 'disable', 'oauthChanged', 'oauthCleared', 'addedEnabled', 'addedDisabled',
    ])

    // 完全未变更项原样保留目录、版本与时间，且不触发连接退役或重新发现
    const keepAfter = data.servers.find((server: { id: string }) => server.id === 'keep')
    expect(keepAfter).toMatchObject({
      catalogStatus: 'fresh',
      version: keepBefore.server.version,
      createdAt: keepBefore.server.createdAt,
      updatedAt: keepBefore.server.updatedAt,
    })
    expect((await harness.service.getServer('keep')).tools).toEqual(keepBefore.tools)
    expect(harness.unusedChecks).toEqual(['remove', 'oauthRemoved'])

    // 仅改名保留原目录与工具，不退役连接
    const renameAfter = await harness.service.getServer('rename')
    expect(renameAfter.server.name).toBe('Rename New')
    expect(renameAfter.server.catalogStatus).toBe('fresh')
    expect(renameAfter.tools).toEqual(renameBefore.tools)
    expect(renameAfter.server.createdAt).toBe(renameBefore.server.createdAt)

    // 配置或凭据变更：退役旧连接并自动发现新目录
    expect(await harness.registry.get('credChange')).toEqual({ API_KEY: 'new-credential-value' })
    expect([...harness.calls.retired].sort()).toEqual(['credChange', 'disable', 'reconfig'])
    expect([...harness.calls.disconnectedOAuth].sort()).toEqual(['oauthChanged', 'oauthCleared', 'oauthRemoved', 'remove'])
    expect([...harness.calls.discovered].sort()).toEqual(['addedEnabled', 'credChange', 'oauthChanged', 'oauthCleared', 'reconfig'])
    expect(harness.calls.discovered).not.toContain('keep')
    expect(harness.calls.discovered).not.toContain('rename')
    expect(harness.calls.discovered).not.toContain('disable')

    const addedEnabled = await harness.service.getServer('addedEnabled')
    expect(addedEnabled.server.catalogStatus).toBe('fresh')
    expect(addedEnabled.tools).toHaveLength(1)
    const addedDisabled = await harness.service.getServer('addedDisabled')
    expect(addedDisabled.server.catalogStatus).toBe('missing')
    expect(addedDisabled.tools).toEqual([])
    const disableAfter = await harness.service.getServer('disable')
    expect(disableAfter.server.enabled).toBe(false)
    expect(disableAfter.server.catalogStatus).toBe('fresh')
    expect(disableAfter.tools).toHaveLength(1)

    // 移除项与已清理 OAuth Secret 不再存在或保留
    expect(await harness.registry.getServer('remove')).toBeNull()
    expect(await harness.registry.getServer('oauthRemoved')).toBeNull()
    expect(await harness.registry.getOAuthClientSecret('oauthCleared')).toBeUndefined()
    expect(data.servers.find((server: { id: string }) => server.id === 'oauthCleared').oauth.hasClientSecret).toBe(false)

    // 响应不得包含任何凭据明文或 OAuth Client Secret
    for (const secret of ['new-credential-value', 'new-token-value', 'oauth-removed-secret', 'oauth-changed-secret', 'oauth-cleared-secret']) {
      expect(res.body).not.toContain(secret)
    }
  })

  it('keeps committed config and reports partial retire and discovery failures', async () => {
    const harness = createHarness(
      {
        ok: { command: 'npx', args: ['ok'] },
        retireFail: { command: 'npx', args: ['retire-v1'] },
      },
      {
        discoverFailures: new Map([
          ['badAuth', Object.assign(new Error('MCP Server requires OAuth login'), { code: GATEWAY_ERROR_CODES.MCP_AUTH_REQUIRED })],
        ]),
        retireFailures: new Set(['retireFail']),
      },
    )
    await harness.service.refreshEnabledCatalogs()
    const okBefore = await harness.service.getServer('ok')
    harness.calls.discovered.length = 0
    harness.calls.retired.length = 0

    harness.writeServers({
      ok: { command: 'npx', args: ['ok'] },
      retireFail: { command: 'npx', args: ['retire-v2'] },
      badAuth: { command: 'npx', args: ['bad-auth'] },
    })
    const { app, adminToken } = await createHttpContext(harness.service, harness.dir)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/mcp/reload',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.added).toEqual(['badAuth'])
    expect(data.updated).toEqual(['retireFail'])
    expect(data.failures).toEqual([
      { serverId: 'retireFail', error: 'MCP connection retire failed', code: GATEWAY_ERROR_CODES.MCP_CONNECTION_FAILED },
      { serverId: 'badAuth', error: 'MCP Server requires OAuth login', code: GATEWAY_ERROR_CODES.MCP_AUTH_REQUIRED },
    ])

    const okAfter = await harness.service.getServer('ok')
    expect(okAfter.server.catalogStatus).toBe('fresh')
    expect(okAfter.server.updatedAt).toBe(okBefore.server.updatedAt)
    expect(okAfter.tools).toEqual(okBefore.tools)

    const retireFailAfter = await harness.service.getServer('retireFail')
    expect(retireFailAfter.server.transport).toMatchObject({ type: 'stdio', args: ['retire-v2'] })
    expect(retireFailAfter.server.catalogStatus).toBe('fresh')
    const badAuthAfter = await harness.service.getServer('badAuth')
    expect(badAuthAfter.server.catalogStatus).toBe('missing')
    expect(badAuthAfter.tools).toEqual([])

    expect(harness.calls.retired).toEqual(['retireFail'])
    expect(harness.calls.discovered).toEqual(['retireFail', 'badAuth'])
  })

  it('keeps memory intact on invalid disk content, private-permission errors, and in-use removals', async () => {
    const harness = createHarness(
      {
        keep: { command: 'npx', args: ['keep'] },
        inUse: { command: 'npx', args: ['inuse'] },
      },
      { unusedServerIds: new Set(['inUse']) },
    )
    await harness.service.refreshEnabledCatalogs()
    const keepBefore = await harness.service.getServer('keep')
    const inUseBefore = await harness.service.getServer('inUse')
    const { app, adminToken } = await createHttpContext(harness.service, harness.dir)
    const adminAuth = { authorization: `Bearer ${adminToken}` }
    harness.calls.discovered.length = 0
    harness.calls.retired.length = 0
    harness.calls.disconnectedOAuth.length = 0
    harness.unusedChecks.length = 0

    const expectMemoryIntact = async () => {
      expect((await harness.service.listServers()).map((server) => server.id)).toEqual(['keep', 'inUse'])
      const keep = await harness.service.getServer('keep')
      expect(keep.server.version).toBe(keepBefore.server.version)
      expect(keep.server.updatedAt).toBe(keepBefore.server.updatedAt)
      expect(keep.tools).toEqual(keepBefore.tools)
      const inUse = await harness.service.getServer('inUse')
      expect(inUse.server.version).toBe(inUseBefore.server.version)
      expect(inUse.server.updatedAt).toBe(inUseBefore.server.updatedAt)
      expect(inUse.tools).toEqual(inUseBefore.tools)
    }
    const invalidCode = getGatewayHttpError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID).code

    // 损坏 JSON 保留原内存配置
    fs.writeFileSync(harness.file, '{ broken', { encoding: 'utf8', mode: 0o600 })
    const brokenRes = await app.inject({ method: 'POST', url: '/v1/mcp/reload', headers: adminAuth })
    expect(brokenRes.statusCode).toBe(400)
    expect(brokenRes.json().code).toBe(invalidCode)
    await expectMemoryIntact()

    // 非法 Server 配置同样拒绝且不改动内存
    harness.writeServers({
      keep: { command: 'npx', args: ['keep'] },
      inUse: { command: 'npx', args: ['inuse'] },
      bad: { url: 'http://remote.example.com/mcp' },
    })
    const invalidRes = await app.inject({ method: 'POST', url: '/v1/mcp/reload', headers: adminAuth })
    expect(invalidRes.statusCode).toBe(400)
    expect(invalidRes.json().code).toBe(invalidCode)
    await expectMemoryIntact()

    // POSIX 文件权限过宽时拒绝读取
    if (process.platform !== 'win32') {
      harness.writeServers({
        keep: { command: 'npx', args: ['keep'] },
        inUse: { command: 'npx', args: ['inuse'] },
      })
      fs.chmodSync(harness.file, 0o644)
      const permissionRes = await app.inject({ method: 'POST', url: '/v1/mcp/reload', headers: adminAuth })
      expect(permissionRes.statusCode).toBe(400)
      expect(permissionRes.json().code).toBe(invalidCode)
      fs.chmodSync(harness.file, 0o600)
      await expectMemoryIntact()
    }

    // 移除仍被活跃执行引用的 Server，即使同时修改其他项也整次拒绝
    harness.writeServers({ keep: { command: 'npx', args: ['keep-v2'] } })
    const inUseRes = await app.inject({ method: 'POST', url: '/v1/mcp/reload', headers: adminAuth })
    expect(inUseRes.statusCode).toBe(409)
    expect(inUseRes.json().code).toBe(getGatewayHttpError(GATEWAY_ERROR_CODES.MCP_SERVER_IN_USE).code)
    await expectMemoryIntact()
    expect((await harness.service.getServer('keep')).server.transport).toMatchObject({ type: 'stdio', args: ['keep'] })

    expect(harness.unusedChecks).toEqual(['inUse'])
    expect(harness.calls.discovered).toEqual([])
    expect(harness.calls.retired).toEqual([])
    expect(harness.calls.disconnectedOAuth).toEqual([])
  })
})
