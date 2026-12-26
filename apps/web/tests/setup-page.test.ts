import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { GATEWAY_PROTOCOL_VERSION } from '@keiko/protocol/gateway'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getAuthStorageKey } from '../src/models/auth/credential-storage.js'

// 使用独立的浏览器环境，避免测试之间共享已绑定的实例或内存凭据。
async function setupBrowser() {
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1:16369/setup') })
  vi.stubGlobal('document', { querySelector: () => null })
  const setItem = vi.fn()
  vi.stubGlobal('localStorage', { getItem: () => null, setItem, removeItem: vi.fn() })
  vi.stubGlobal('sessionStorage', undefined)
  const api = await import('../src/models/gateway/api.js')
  vi.stubGlobal('document', undefined)
  return { api, setItem }
}

describe('首个管理员账号初始化', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('仅展示创建管理员表单，不展示 Gateway Token 输入或单机模式跳过入口', async () => {
    await setupBrowser()
    const { SetupPage } = await import('../src/app/setup/SetupPage.js')
    const page = createElement(SetupPage, {
      onCompleted: vi.fn(), onAlreadyInitialized: vi.fn(),
    })
    const html = renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ['/setup'] }, page))
    expect(html).toContain('管理员用户名')
    expect(html).toContain('登录密码')
    expect(html).toContain('创建管理员并进入')
    expect(html).not.toContain('Gateway Token')
    expect(html).not.toContain('以单机模式继续')
    expect(html).not.toContain('改为直接打开连接登录页')
  })

  it.each([false, true])('本机直连或按需补充远程授权后仅保存账号 JWT（远程：%s）', async remote => {
    const { api, setItem } = await setupBrowser()
    const account = { username: 'admin', nickname: '管理员', password: 'AdminPassword123' }
    const principal = { kind: 'user', userId: 'usr_123456789abc', isAdmin: true }
    const expiresAt = new Date(Date.now() + 3600000).toISOString()
    const calls: Array<{ url: string; auth: string | null }> = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get('Authorization')
      calls.push({ url, auth })
      if (url === '/v1/auth/bootstrap') {
        expect(JSON.parse(String(init.body))).toEqual(account)
        if (remote && !auth) return Response.json({ code: 50101, msg: '缺少 Gateway Token', data: null }, { status: 401 })
        return Response.json({ code: 0, msg: 'success', data: { token: 'admin-jwt', principal, expiresAt } }, { status: 201 })
      }
      return Response.json({
        code: 0, msg: 'success',
        data: { instanceId: 'inst-setup', protocolVersion: GATEWAY_PROTOCOL_VERSION, capabilities: ['user-auth'] },
      })
    })
    if (remote) {
      await expect(api.bootstrapAdminAccount(account)).rejects.toMatchObject({ code: 'GATEWAY_AUTH_REQUIRED' })
      expect(setItem).not.toHaveBeenCalled()
      expect(api.getGatewayToken()).toBeUndefined()
    }
    await api.bootstrapAdminAccount(account, remote ? 'setup-token' : undefined)
    expect(calls).toEqual([
      { url: '/v1/auth/bootstrap', auth: null },
      ...(remote ? [{ url: '/v1/auth/bootstrap', auth: 'Bearer setup-token' }] : []),
      { url: '/v1/gateway/status', auth: 'Bearer admin-jwt' },
    ])
    expect(api.getGatewayCredentialKind()).toBe('user')
    expect(api.getGatewayToken()).toBe('admin-jwt')
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(setItem.mock.calls[0][0]).toBe(getAuthStorageKey('inst-setup'))
    expect(JSON.parse(setItem.mock.calls[0][1])).toMatchObject({ kind: 'user', token: 'admin-jwt', userId: principal.userId })
  })
})
