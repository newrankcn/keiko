import { GATEWAY_PROTOCOL_VERSION } from '@keiko/protocol/gateway'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearStoredAuth,
  readStoredAuth,
  writeStoredAuth,
  type KeyValueStorage,
} from '../src/models/auth/credential-storage.js'

class MemoryStorage implements KeyValueStorage {
  private readonly items = new Map<string, string>()

  get length(): number {
    return this.items.size
  }

  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value)
  }

  removeItem(key: string): void {
    this.items.delete(key)
  }
}

const FUTURE = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
const LATER = () => new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString()
const principal = {
  kind: 'user',
  userId: 'usr_alice0000001',
  username: 'alice',
  nickname: 'Alice',
  isAdmin: true,
  roles: [],
  permissions: [],
} as const

async function setupBrowser(localStorage: MemoryStorage, fetchImpl: typeof fetch) {
  vi.stubGlobal('window', {
    location: new URL('http://127.0.0.1:16369/'),
    history: { replaceState: vi.fn() },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
  vi.stubGlobal('document', { querySelector: () => null, visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('localStorage', localStorage)
  vi.stubGlobal('sessionStorage', new MemoryStorage())
  vi.stubGlobal('fetch', fetchImpl)
  const api = await import('../src/models/gateway/api.js')
  return api
}

function authEnvelope(status: number, data: unknown, code = 0) {
  return Response.json({ code, msg: code === 0 ? 'success' : '认证失败', data }, { status })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.clearAllMocks()
})

describe('认证失败自愈与凭据清理', () => {
  it('未声明行内引用能力或已断开时拒绝带位置的发送与编辑，不降级或清除草稿', async () => {
    const capabilities: string[] = []
    const api = await setupBrowser(new MemoryStorage(), async () => authEnvelope(200, {
      instanceId: 'inst-a', protocolVersion: GATEWAY_PROTOCOL_VERSION, capabilities,
    }))
    const { promptDraftStore } = await import('../src/models/conversation/prompt-draft-store.js')
    promptDraftStore.getState().addReference('test', '执行频率')
    const draft = promptDraftStore.getState().drafts.test
    const send = vi.spyOn(api.gatewayClient, 'startRun')
    await api.getGatewayStatus()
    expect(() => api.startRun('test', '', 'key', [], draft.references)).toThrow('请先升级 Gateway')
    expect(send).not.toHaveBeenCalled()
    expect(promptDraftStore.getState().drafts.test).toBe(draft)
    expect(() => api.assertInlineReferencesAvailable([], draft.references)).toThrow('行内引用')
    expect(() => api.assertInlineReferencesAvailable([{ id: 'old', content: '旧引用' }])).not.toThrow()
    capabilities.push('inline-references')
    await api.getGatewayStatus()
    expect(() => api.assertInlineReferencesAvailable(draft.references)).not.toThrow()
    api.clearGatewayToken()
    expect(() => api.assertInlineReferencesAvailable(draft.references)).toThrow('行内引用')
    promptDraftStore.getState().clearDrafts()
  })

  it('旧 Token 401 时先采纳本地更新的有效凭据并恢复，不要求重新登录', async () => {
    const localStorage = new MemoryStorage()
    writeStoredAuth('inst-a', { kind: 'user', token: 'jwt-old', expiresAt: FUTURE(), userId: principal.userId }, { localStorage, sessionStorage: new MemoryStorage() })
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/auth/me')) {
        const auth = new Headers(init?.headers).get('Authorization')
        return auth === 'Bearer jwt-new'
          ? authEnvelope(200, { principal })
          : authEnvelope(401, null, 50102)
      }
      throw new Error(`unexpected request ${url}`)
    }) as unknown as typeof fetch
    const api = await setupBrowser(localStorage, fetchImpl)
    expect(api.activateStoredAuth('inst-a')).toBe(true)
    // 模拟其他标签页已续签并写入新凭据
    writeStoredAuth('inst-a', { kind: 'user', token: 'jwt-new', expiresAt: LATER(), userId: principal.userId }, { localStorage, sessionStorage: new MemoryStorage() })

    const result = await api.recoverAuthentication({ failedToken: 'jwt-old' })

    expect(result).toMatchObject({ status: 'recovered', principal: { userId: principal.userId } })
    expect(api.getGatewayToken()).toBe('jwt-new')
    expect(readStoredAuth('inst-a', { localStorage, sessionStorage: new MemoryStorage() })?.token).toBe('jwt-new')
  })

  it('凭据确实失效且无更新凭据时，按 expectedToken CAS 清理并返回 logged-out', async () => {
    const localStorage = new MemoryStorage()
    const sessionStorage = new MemoryStorage()
    writeStoredAuth('inst-a', { kind: 'user', token: 'jwt-expired', expiresAt: FUTURE(), userId: principal.userId }, { localStorage, sessionStorage })
    const fetchImpl = vi.fn(async () => authEnvelope(401, null, 50102)) as unknown as typeof fetch
    const api = await setupBrowser(localStorage, fetchImpl)
    expect(api.activateStoredAuth('inst-a')).toBe(true)

    const result = await api.recoverAuthentication({ failedToken: 'jwt-expired' })

    expect(result.status).toBe('logged-out')
    expect(api.getGatewayToken()).toBeUndefined()
    expect(readStoredAuth('inst-a', { localStorage, sessionStorage })).toBeUndefined()
  })

  it('本地已有更新凭据时，旧 Token 的 CAS 清理既不删除存储也不清空当前内存凭据', async () => {
    const localStorage = new MemoryStorage()
    writeStoredAuth('inst-a', { kind: 'user', token: 'jwt-old', expiresAt: FUTURE(), userId: principal.userId }, { localStorage, sessionStorage: new MemoryStorage() })
    const fetchImpl = vi.fn(async () => authEnvelope(200, { principal })) as unknown as typeof fetch
    const api = await setupBrowser(localStorage, fetchImpl)
    expect(api.activateStoredAuth('inst-a')).toBe(true)
    writeStoredAuth('inst-a', { kind: 'user', token: 'jwt-new', expiresAt: LATER(), userId: principal.userId }, { localStorage, sessionStorage: new MemoryStorage() })

    expect(api.clearGatewayToken({ expectedToken: 'jwt-old' })).toBe(false)
    expect(api.getGatewayToken()).toBe('jwt-old')
    expect(readStoredAuth('inst-a', { localStorage, sessionStorage: new MemoryStorage() })?.token).toBe('jwt-new')

    clearStoredAuth('inst-a', { expectedToken: 'jwt-old', localStorage, sessionStorage: new MemoryStorage() })
  })

  it('续期优先复用本地更新凭据；需要网络续期时更新内存、存储与有效期', async () => {
    const localStorage = new MemoryStorage()
    writeStoredAuth('inst-a', { kind: 'user', token: 'jwt-old', expiresAt: FUTURE(), userId: principal.userId }, { localStorage, sessionStorage: new MemoryStorage() })
    const fetchImpl = vi.fn(async () => authEnvelope(200, { principal })) as unknown as typeof fetch
    const api = await setupBrowser(localStorage, fetchImpl)
    expect(api.activateStoredAuth('inst-a')).toBe(true)
    const renewSession = vi.fn(async () => ({ token: 'jwt-renewed', expiresAt: LATER() }))
    ;(api.gatewayClient as unknown as { renewSession: typeof renewSession }).renewSession = renewSession

    // 1) 本地存储已有更新凭据：不请求网络
    writeStoredAuth('inst-a', { kind: 'user', token: 'jwt-tab-renewed', expiresAt: LATER(), userId: principal.userId }, { localStorage, sessionStorage: new MemoryStorage() })
    const adopted = await api.renewCurrentUserSession()
    expect(adopted).toMatchObject({ adopted: true })
    expect(renewSession).not.toHaveBeenCalled()
    expect(api.getGatewayToken()).toBe('jwt-tab-renewed')

    // 2) 存储与内存一致时调用续期接口并写回新凭据
    const renewed = await api.renewCurrentUserSession()
    expect(renewSession).toHaveBeenCalledTimes(1)
    expect(renewed).toMatchObject({ adopted: false, expiresAt: expect.any(String) })
    expect(api.getGatewayToken()).toBe('jwt-renewed')
    expect(api.getGatewaySessionExpiresAt()).toBe(renewed.expiresAt)
    const stored = readStoredAuth('inst-a', { localStorage, sessionStorage: new MemoryStorage() })
    expect(stored).toMatchObject({ kind: 'user', token: 'jwt-renewed', userId: principal.userId })
  })

  it('未初始化实例或默认关闭 Web Token 登录时自动清理本地 gateway-token，不影响用户 JWT', async () => {
    const localStorage = new MemoryStorage()
    const sessionStorage = new MemoryStorage()
    writeStoredAuth('inst-uninit', { kind: 'gateway-token', token: 'gw-legacy' }, { localStorage, sessionStorage })
    writeStoredAuth('inst-closed', { kind: 'gateway-token', token: 'gw-closed' }, { localStorage, sessionStorage })
    writeStoredAuth('inst-user', { kind: 'user', token: 'jwt-valid', expiresAt: FUTURE(), userId: principal.userId }, { localStorage, sessionStorage })
    writeStoredAuth('inst-emergency', { kind: 'gateway-token', token: 'gw-emergency' }, { localStorage, sessionStorage })

    const api = await setupBrowser(localStorage, vi.fn() as unknown as typeof fetch)

    // 1) 未初始化实例：自动清除残留 gateway-token，强制走 /setup
    expect(api.activateStoredAuth('inst-uninit', { initialized: false, allowGatewayTokenWebLogin: false, instanceId: 'inst-uninit' })).toBe(false)
    expect(readStoredAuth('inst-uninit', { localStorage, sessionStorage })).toBeUndefined()

    // 2) 已初始化且默认关闭 Web Token 登录：自动清除 gateway-token
    expect(api.activateStoredAuth('inst-closed', { initialized: true, allowGatewayTokenWebLogin: false, instanceId: 'inst-closed' })).toBe(false)
    expect(readStoredAuth('inst-closed', { localStorage, sessionStorage })).toBeUndefined()

    // 3) 显式开启应急开关时允许激活 gateway-token
    expect(api.activateStoredAuth('inst-emergency', { initialized: true, allowGatewayTokenWebLogin: true, instanceId: 'inst-emergency' })).toBe(true)
    expect(api.getGatewayToken()).toBe('gw-emergency')

    // 4) 用户 JWT 不受影响
    expect(api.activateStoredAuth('inst-user', { initialized: true, allowGatewayTokenWebLogin: false, instanceId: 'inst-user' })).toBe(true)
    expect(api.getGatewayToken()).toBe('jwt-valid')
  })
})
