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
})
