import { describe, expect, it, vi } from 'vitest'
import type { AgentConfig, Session, SessionStore, TaskRuntime } from '@keiko/protocol'
import {
  EXTENSION_API_VERSION,
  type ExtensionOperationPort,
  type ExtensionPermission,
  type ExtensionUiApi,
  type HostExtensionContext,
  type ClientExtensionContext,
  type JsonValue,
} from '@keiko/protocol/extension/host'
import { ExtensionInstance } from '@keiko/extension-runtime'
import type { WorkspaceService } from '@keiko/workspace'
import { ExtensionApplication } from '../src/infrastructure/extension-application.js'
import type { AuthPrincipal } from '../src/infrastructure/rbac/auth-service.js'
import type { ServerDependencies } from '../src/transport/http/server.js'

const noopLogger = { info: () => undefined, warn: () => undefined, error: () => undefined }
const noopSecrets = {
  get: async () => undefined,
  store: async () => undefined,
  delete: async () => undefined,
}
const noopUi: ExtensionUiApi = {
  registerView: () => ({ dispose: () => undefined }),
  registerAction: () => ({ dispose: () => undefined }),
}

function createPrincipal(permissions: readonly AuthPrincipal['permissions'][number][], isAdmin = false): AuthPrincipal {
  return {
    kind: 'user',
    userId: 'usr_000000000001',
    username: isAdmin ? 'admin' : 'member',
    nickname: isAdmin ? 'Admin' : 'Member',
    isAdmin,
    roles: [{ id: isAdmin ? 'admin' : 'member', name: isAdmin ? '管理员' : '成员' }],
    permissions: [...permissions],
    permissionSet: new Set(permissions),
  }
}

async function activateHostInstance(options: {
  declaredPermissions?: readonly string[]
  approvedPermissions?: readonly ExtensionPermission[]
  enforcePermissions?: boolean
  invokeMock?: ReturnType<typeof vi.fn>
}): Promise<{ instance: ExtensionInstance; context: HostExtensionContext; invokeMock: ReturnType<typeof vi.fn> }> {
  const invokeMock = options.invokeMock ?? vi.fn(async () => ({ items: [], nextCursor: null, defaultAgentId: 'main' }))
  const operations: ExtensionOperationPort = {
    invoke: invokeMock as unknown as ExtensionOperationPort['invoke'],
    watchRun: () => ({ async *[Symbol.asyncIterator]() { /* empty */ } }),
    watchInputs: () => ({ async *[Symbol.asyncIterator]() { /* empty */ } }),
  }
  const instance = new ExtensionInstance({
    runtime: 'host',
    extension: { name: '@example/test-ext', version: '1.0.0', api: `^${EXTENSION_API_VERSION}`, activationId: 'act-1' },
    manifest: {
      manifestVersion: 1,
      api: `^${EXTENSION_API_VERSION}`,
      ...(options.declaredPermissions ? { permissions: options.declaredPermissions as ExtensionPermission[] } : {}),
    },
    approvedPermissions: options.approvedPermissions ?? [],
    ...(options.enforcePermissions !== undefined ? { enforcePermissions: options.enforcePermissions } : {}),
    configuration: {},
    logger: noopLogger,
    extensionDirectory: '/tmp/ext',
    dataDirectory: '/tmp/ext-data',
    secrets: noopSecrets,
    operations,
    call: async () => null,
  })
  await instance.activate({ activate: () => undefined }, async (run) => { await run() })
  return { instance, context: instance.context as HostExtensionContext, invokeMock }
}

describe('Extension unified permission whitelist & transition mode', () => {
  it('defaults to permissive transition mode for whitelisted Host permissions while keeping Client permissions closed', async () => {
    const { instance, context, invokeMock } = await activateHostInstance({
      declaredPermissions: [],
      approvedPermissions: [],
    })
    try {
      expect(context.permissions.has('agent:manage')).toBe(true)
      expect(context.permissions.has('chat:write')).toBe(true)
      expect(context.permissions.has('user:manage' as unknown as ExtensionPermission)).toBe(false)

      await expect(context.api.agents.create({ id: 'a1' })).resolves.toBeDefined()
      expect(invokeMock).toHaveBeenCalledWith('agents.create', [{ id: 'a1' }], expect.any(Object))
    } finally {
      await instance.close()
    }

    const clientInstance = new ExtensionInstance({
      runtime: 'client',
      extension: { name: '@example/test-ext', version: '1.0.0', api: `^${EXTENSION_API_VERSION}`, activationId: 'act-c1' },
      manifest: { manifestVersion: 1, api: `^${EXTENSION_API_VERSION}`, permissions: ['agent:manage'] },
      approvedPermissions: [],
      configuration: {},
      logger: noopLogger,
      ui: noopUi,
      operations: {
        invoke: () => { throw new Error('unsupported') },
        watchRun: () => { throw new Error('unsupported') },
        watchInputs: () => { throw new Error('unsupported') },
      },
      call: async () => null,
    })
    await clientInstance.activate({ activate: () => undefined }, async (run) => { await run() })
    try {
      const clientCtx = clientInstance.context as ClientExtensionContext
      expect(clientCtx.permissions.has('agent:manage')).toBe(false)
      expect(clientCtx.permissions.has('chat:write')).toBe(false)
    } finally {
      await clientInstance.close()
    }
  })

  it('enforces unified whitelist permissions and legacy aliases when enforcePermissions=true while keeping basic reads open', async () => {
    const deniedHost = await activateHostInstance({
      declaredPermissions: [],
      approvedPermissions: [],
      enforcePermissions: true,
    })
    try {
      expect(deniedHost.context.permissions.has('agent:manage')).toBe(false)
      // 基础只读无需声明权限点
      await expect(deniedHost.context.api.gateway.getStatus()).resolves.toBeDefined()
      await expect(deniedHost.context.api.agents.list({})).resolves.toBeDefined()
      // 写与管理接口被严格拦截
      expect(() => deniedHost.context.api.agents.create({ id: 'a1' })).toThrow(/PERMISSION_DENIED/)
    } finally {
      await deniedHost.instance.close()
    }

    const legacyHost = await activateHostInstance({
      declaredPermissions: ['agents.write'],
      approvedPermissions: ['agent:manage'],
      enforcePermissions: true,
    })
    try {
      expect(legacyHost.context.permissions.has('agent:manage')).toBe(true)
      expect(legacyHost.context.permissions.has('provider:manage')).toBe(false)
      await expect(legacyHost.context.api.agents.create({ id: 'a1' })).resolves.toBeDefined()
      expect(() => legacyHost.context.api.models.providers.create({} as never)).toThrow(/PERMISSION_DENIED/)
    } finally {
      await legacyHost.instance.close()
    }
  })

  it('enforces chat:full_access for caller principal in ExtensionApplication and serves gateway.getStatus', async () => {
    const agentConfig: AgentConfig = {
      id: 'main',
      name: 'Main',
      modelId: 'openai/gpt-5',
      workspace: '/tmp',
      accessMode: 'auto',
      systemPrompt: '',
      maxModelTurns: 0,
      toolTimeoutMs: 30_000,
      approvalTimeoutMs: 60_000,
    }
    const createdSession: Session = {
      id: 'sess_1',
      agentId: 'main',
      sessionKey: 'agent:main:keiko:desktop:local:sess_1',
      title: null,
      mode: 'normal',
      permissionMode: 'full',
      modelId: null,
      thinkingLevel: null,
      projectId: null,
      workDirectory: null,
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const deps: ServerDependencies = {
      agentConfig,
      store: {
        getSessionByCreationKey: vi.fn(async () => null),
        getOrCreateSessionByKey: vi.fn(async () => ({ session: createdSession, created: true })),
        getSession: vi.fn(async () => createdSession),
        getSessionByKey: vi.fn(async () => null),
      } as unknown as SessionStore,
      workspaceService: {
        resolveWorkingDirectory: (dir: string) => dir,
        getResourceAccessScope: () => ({ excludedRoots: [] }),
      } as unknown as WorkspaceService,
      runtime: {} as TaskRuntime,
      getGatewayStatus: () => ({
        instanceId: 'inst_test_1',
        version: '0.2.20',
        state: 'ready',
        startedAt: '2026-01-01T00:00:00.000Z',
        activeRuns: 0,
      }),
    }
    const app = new ExtensionApplication(deps)
    const signal = new AbortController().signal

    // 基础只读 gateway.getStatus 对无任何特殊权限的 viewer 主体开放
    const viewer = createPrincipal([])
    const status = await app.invoke({ operation: 'gateway.getStatus', args: [] }, signal, { principal: viewer })
    expect(status).toEqual({ instanceId: 'inst_test_1', version: '0.2.20', state: 'ready' })

    // 普通 member 无 chat:full_access，禁止经扩展创建 full 会话
    const member = createPrincipal(['chat:write'])
    await expect(app.invoke(
      { operation: 'sessions.create', args: [{ permissionMode: 'full' } as JsonValue], idempotencyKey: 'k-full-deny' },
      signal,
      { principal: member },
    )).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // 具备 chat:full_access 的主体可放行，同时触发插件侧权限回调
    const fullUser = createPrincipal(['chat:write', 'chat:full_access'])
    const assertExt = vi.fn()
    const created = await app.invoke(
      { operation: 'sessions.create', args: [{ permissionMode: 'full' } as JsonValue], idempotencyKey: 'k-full-ok' },
      signal,
      { principal: fullUser, assertExtensionPermission: assertExt },
    )
    expect((created as { id: string }).id).toBe('sess_1')
    expect(assertExt).toHaveBeenCalledWith('chat:full_access')
  })
})
