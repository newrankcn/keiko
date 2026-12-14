import { describe, expect, it } from 'vitest'
import {
  AUTH_STORAGE_KEY_PREFIX,
  clearStoredAuth,
  getAuthStorageKey,
  hasAnyStoredAuth,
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

class FailingStorage implements KeyValueStorage {
  readonly length = 0
  key(): string | null { return null }
  getItem(): string | null { throw new Error('storage blocked') }
  setItem(): void { throw new Error('storage blocked') }
  removeItem(): void { throw new Error('storage blocked') }
}

describe('credential-storage per-instance persistence', () => {
  it('persists user JWT by instanceId in localStorage and survives browser restart (cleared sessionStorage)', () => {
    const localStorage = new MemoryStorage()
    const firstSessionStorage = new MemoryStorage()
    const nowMs = Date.parse('2026-12-07T12:00:00.000Z')

    const saved = writeStoredAuth(
      'inst-alpha',
      {
        kind: 'user',
        token: 'jwt-alpha-v1',
        expiresAt: '2026-12-14T12:00:00.000Z',
        userId: 'usr_alice0000001',
      },
      { localStorage, sessionStorage: firstSessionStorage },
    )
    expect(saved).toBe(true)
    expect(localStorage.getItem(`${AUTH_STORAGE_KEY_PREFIX}inst-alpha`)).not.toBeNull()

    // 模拟关闭浏览器重开：全新空 sessionStorage，仅保留 localStorage
    const reopenedSessionStorage = new MemoryStorage()
    const restored = readStoredAuth('inst-alpha', {
      localStorage,
      sessionStorage: reopenedSessionStorage,
      nowMs,
    })
    expect(restored).toEqual({
      kind: 'user',
      token: 'jwt-alpha-v1',
      expiresAt: '2026-12-14T12:00:00.000Z',
      userId: 'usr_alice0000001',
    })
  })

  it('persists gateway-token by instanceId and allows disabling gateway-token without touching user JWT', () => {
    const localStorage = new MemoryStorage()
    const sessionStorage = new MemoryStorage()
    // 固定读取时刻，避免硬编码的过期时间随真实时钟流逝后被按过期清理。
    const nowMs = Date.parse('2026-12-07T12:00:00.000Z')

    writeStoredAuth('inst-token', { kind: 'gateway-token', token: 'gw-secret-1' }, { localStorage, sessionStorage })
    writeStoredAuth(
      'inst-user',
      { kind: 'user', token: 'jwt-user-1', expiresAt: '2026-12-14T12:00:00.000Z', userId: 'usr_bob000000001' },
      { localStorage, sessionStorage },
    )

    // 对用户登录态执行仅清 gateway-token 不得误删
    expect(clearStoredAuth('inst-user', { expectedKind: 'gateway-token', localStorage, sessionStorage })).toBe(false)
    expect(readStoredAuth('inst-user', { localStorage, sessionStorage, nowMs })?.token).toBe('jwt-user-1')

    // 对 gateway-token 实例执行仅清 gateway-token 应立即移除
    expect(clearStoredAuth('inst-token', { expectedKind: 'gateway-token', localStorage, sessionStorage })).toBe(true)
    expect(readStoredAuth('inst-token', { localStorage, sessionStorage })).toBeUndefined()
  })

  it('isolates multiple Keiko instances stored in the same browser origin', () => {
    const localStorage = new MemoryStorage()
    const sessionStorage = new MemoryStorage()
    const nowMs = Date.parse('2026-12-07T12:00:00.000Z')

    writeStoredAuth(
      'inst-a',
      { kind: 'user', token: 'jwt-a', expiresAt: '2026-12-14T12:00:00.000Z', userId: 'usr_a' },
      { localStorage, sessionStorage },
    )
    writeStoredAuth(
      'inst-b',
      { kind: 'user', token: 'jwt-b', expiresAt: '2026-12-14T12:00:00.000Z', userId: 'usr_b' },
      { localStorage, sessionStorage },
    )

    // 退出或覆盖实例 A 完全不影响实例 B
    clearStoredAuth('inst-a', { localStorage, sessionStorage })
    expect(readStoredAuth('inst-a', { localStorage, sessionStorage, nowMs })).toBeUndefined()
    expect(readStoredAuth('inst-b', { localStorage, sessionStorage, nowMs })?.token).toBe('jwt-b')
  })

  it('evicts expired JWT and corrupted records automatically on read and scan', () => {
    const localStorage = new MemoryStorage()
    const sessionStorage = new MemoryStorage()

    writeStoredAuth(
      'inst-expired',
      { kind: 'user', token: 'jwt-old', expiresAt: '2026-12-07T11:59:59.000Z' },
      { localStorage, sessionStorage },
    )
    localStorage.setItem(getAuthStorageKey('inst-corrupt'), '{not-valid-json')

    const nowMs = Date.parse('2026-12-07T12:00:00.000Z')
    expect(hasAnyStoredAuth({ localStorage, sessionStorage, nowMs })).toBe(false)
    expect(localStorage.getItem(getAuthStorageKey('inst-expired'))).toBeNull()
    expect(localStorage.getItem(getAuthStorageKey('inst-corrupt'))).toBeNull()
  })

  it('protects newly renewed JWT from stale 401 cleanup via expectedToken CAS', () => {
    const localStorage = new MemoryStorage()
    const sessionStorage = new MemoryStorage()
    // 固定读取时刻，避免硬编码的过期时间随真实时钟流逝后被按过期清理。
    const nowMs = Date.parse('2026-12-07T12:00:00.000Z')

    writeStoredAuth(
      'inst-a',
      { kind: 'user', token: 'jwt-v2', expiresAt: '2026-12-14T12:00:00.000Z', userId: 'usr_a' },
      { localStorage, sessionStorage },
    )

    // 旧请求携 jwt-v1 晚到 401，不应误删已续签的 jwt-v2
    expect(clearStoredAuth('inst-a', { expectedToken: 'jwt-v1', localStorage, sessionStorage })).toBe(false)
    expect(readStoredAuth('inst-a', { localStorage, sessionStorage, nowMs })?.token).toBe('jwt-v2')

    // 匹配当前 jwt-v2 时正常清理
    expect(clearStoredAuth('inst-a', { expectedToken: 'jwt-v2', localStorage, sessionStorage })).toBe(true)
    expect(readStoredAuth('inst-a', { localStorage, sessionStorage })).toBeUndefined()
  })

  it('falls back to sessionStorage when localStorage is unavailable', () => {
    const blockedLocal = new FailingStorage()
    const sessionStorage = new MemoryStorage()
    const nowMs = Date.parse('2026-12-07T12:00:00.000Z')

    expect(
      writeStoredAuth(
        'inst-private',
        { kind: 'user', token: 'jwt-private', expiresAt: '2026-12-14T12:00:00.000Z' },
        { localStorage: blockedLocal, sessionStorage },
      ),
    ).toBe(true)
    expect(readStoredAuth('inst-private', { localStorage: blockedLocal, sessionStorage, nowMs })?.token).toBe('jwt-private')
    expect(hasAnyStoredAuth({ localStorage: blockedLocal, sessionStorage, nowMs })).toBe(true)
  })
})
