import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrcaAuthorization } from '../src/infrastructure/orca-token-plan/authorization.js'
import { OrcaCredentials } from '../src/infrastructure/orca-token-plan/credentials.js'
import { OrcaOAuth } from '../src/infrastructure/orca-token-plan/oauth.js'
import { ORCA } from '../src/infrastructure/orca-token-plan/config.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanup.length) await cleanup.pop()!()
})

const verificationUri = `${ORCA.origin}/oauth/device`
const device = { device_code: 'private-device-code', user_code: 'WDJB-MJHT', verification_uri: verificationUri, expires_in: 600, interval: 5 }
const oauthError = (error: string) => Response.json({ error, error_description: 'private detail' }, { status: 400 })

function fixture(expiresIn = 900) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'data')
  fs.mkdirSync(dir, { mode: 0o700 })
  const forms: URLSearchParams[] = []
  const post = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.redirect).toBe('error')
    expect([...new Headers(init?.headers).keys()]).toEqual(['content-type'])
    const fields = init!.body as URLSearchParams
    expect(fields.getAll('client_id')).toEqual([ORCA.clientId])
    expect(fields.has('client_secret')).toBe(false)
    forms.push(fields)
    if (url === `${ORCA.issuer}/oauth2/revoke`) return new Response(null)
    if (url === `${ORCA.issuer}/oauth2/device_authorization`) return Response.json(device)
    expect(url).toBe(`${ORCA.issuer}/oauth2/token`)
    return Response.json({ token_type: 'Bearer', access_token: `access${forms.length}`, refresh_token: `refresh${forms.length}`,
      expires_in: expiresIn, scope: ORCA.scopes.join(' ') })
  })
  const synchronized = vi.fn(async () => {})
  function open() {
    const auth = new OrcaAuthorization(new OrcaCredentials(dir, 'instance'), post)
    const oauth = new OrcaOAuth(auth, synchronized)
    cleanup.push(() => { oauth.clear(); return auth.close() })
    return { auth, oauth, authorize: (code = 'fixture-device') => auth.pollDeviceGrant(code, () => true, () => undefined) }
  }
  const instance = open()
  return { dir, ...instance, open, start: () => instance.oauth.start('login', () => true), forms, post, synchronized }
}

describe('Orca 授权及凭据轮换', () => {
  it('后台串行轮询，遵循缺省间隔、slow_down 和 Retry-After，成功后不再发送设备码', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') })
    const { auth, oauth, start, post, synchronized } = fixture()
    post.mockResolvedValueOnce(Response.json({ ...device, interval: undefined }))
    const now = Date.now()
    const flow = await start()
    expect(flow).toEqual({ id: expect.any(String), proof: expect.any(String), expiresAt: new Date(now + 600_000).toISOString(),
      status: 'waiting', userCode: device.user_code, verificationUri, verificationUriComplete: undefined })
    const [url, init] = post.mock.calls[0]
    expect(url).toBe(`${ORCA.issuer}/oauth2/device_authorization`)
    expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({ client_id: ORCA.clientId, scope: ORCA.scopes.join(' ') })
    expect(oauth.poll('login', flow.id)).toEqual({ id: flow.id, expiresAt: flow.expiresAt, status: 'waiting' })
    expect(oauth.authorizing).toBe(true)
    expect(auth.summary().authorization).toBe('disconnected')

    for (const [delay, response] of [
      [5000, oauthError('authorization_pending')],
      [5000, oauthError('slow_down')],
      [10_000, new Response(null, { status: 429, headers: { 'Retry-After': '25' } })],
      [25_000, new Response(null, { status: 503, headers: { 'Retry-After': new Date(now + 95_000).toUTCString() } })],
    ] as const) {
      const calls = post.mock.calls.length
      post.mockResolvedValueOnce(response)
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(oauth.poll('login', flow.id).status).toBe('waiting')
      expect(post).toHaveBeenCalledTimes(calls)
      await vi.advanceTimersByTimeAsync(1)
      expect(post).toHaveBeenCalledTimes(calls + 1)
    }
    const synced = Promise.withResolvers<void>()
    synchronized.mockReturnValueOnce(synced.promise)
    await vi.advanceTimersByTimeAsync(49_999)
    expect(post).toHaveBeenCalledTimes(5)
    await vi.advanceTimersByTimeAsync(1)
    expect(oauth.cancel('login', flow.id, flow.proof).status).toBe('syncing')
    expect(auth.summary().authorization).toBe('authorized')
    expect(synchronized).toHaveBeenCalledTimes(1)
    synced.resolve()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(oauth.poll('login', flow.id).status).toBe('completed')
    expect(oauth.authorizing).toBe(false)
    expect(post).toHaveBeenCalledTimes(6)
    for (const [endpoint, options] of post.mock.calls.slice(1)) {
      expect(endpoint).toBe(`${ORCA.issuer}/oauth2/token`)
      expect(options).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
      expect(Object.fromEntries(options!.body as URLSearchParams)).toEqual({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.device_code, client_id: ORCA.clientId })
    }
  })

  it('取消时不阻塞已有授权，也不会安装迟到的凭据；只撤销该次签发的 Token', async () => {
    vi.useFakeTimers()
    const { auth, authorize, dir, oauth, start, post, synchronized } = fixture()
    await authorize()
    const generation = auth.generation!
    const flow = await start()
    const response = Promise.withResolvers<Response>()
    post.mockReturnValueOnce(response.promise)
    await vi.advanceTimersByTimeAsync(5100)
    expect(() => oauth.poll('other-login', flow.id)).toThrow(expect.objectContaining({ code: 'ORCA_FLOW_INVALID' }))
    expect(() => oauth.cancel('login', flow.id, 'wrong')).toThrow(expect.objectContaining({ code: 'ORCA_FLOW_INVALID' }))
    const send = vi.fn(async (_token: string) => new Response(null))
    await auth.resource(generation, 'models:read', send)
    expect(send).toHaveBeenCalledWith('access1')
    expect(oauth.cancel('login', flow.id, flow.proof).status).toBe('cancelled')
    response.resolve(Response.json({ token_type: 'Bearer', access_token: 'late-access', refresh_token: 'late-refresh',
      expires_in: 900, scope: ORCA.scopes.join(' ') }))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(auth.generation).toBe(generation)
    expect(oauth.poll('login', flow.id).status).toBe('cancelled')
    expect(post).toHaveBeenCalledTimes(4)
    expect(Object.fromEntries(post.mock.calls[3][1]!.body as URLSearchParams)).toEqual({ client_id: ORCA.clientId,
      token: 'late-refresh', token_type_hint: 'refresh_token' })
    expect(synchronized).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(dir, 'orca-token-plan', 'authorization.json'), 'utf8')).not.toMatch(/private-device-code|WDJB-MJHT|late-refresh/)
  })

  it.each([
    ['access_denied', 'cancelled'], ['expired_token', 'expired'], ['invalid_grant', 'failed'], ['timeout', 'failed'],
  ] as const)('%s 为终态，不重放设备码且保留旧授权', async (error, status) => {
    vi.useFakeTimers()
    const { auth, authorize, oauth, start, post } = fixture()
    await authorize()
    const generation = auth.generation
    const flow = await start()
    if (error === 'timeout') post.mockRejectedValueOnce(new Error('private transport detail'))
    else post.mockResolvedValueOnce(oauthError(error))
    await vi.advanceTimersByTimeAsync(600_000)
    expect(oauth.poll('login', flow.id)).toEqual({ id: flow.id, status, expiresAt: flow.expiresAt })
    expect(post).toHaveBeenCalledTimes(3)
    expect(auth.generation).toBe(generation)
  })

  it('本地到期不再轮询，新的开始取代旧流程', async () => {
    vi.useFakeTimers()
    const { oauth, start, post } = fixture()
    const old = await start()
    post.mockResolvedValueOnce(Response.json({ ...device, expires_in: 2 }))
    const next = await start()
    expect(() => oauth.poll('login', old.id)).toThrow(expect.objectContaining({ code: 'ORCA_FLOW_INVALID' }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(oauth.poll('login', next.id).status).toBe('expired')
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('申请限流等待显式重试；只向浏览器返回官方 HTTPS 验证页', async () => {
    vi.useFakeTimers()
    const { post, start } = fixture()
    post.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '10' } }))
    await expect(start()).rejects.toMatchObject({ code: 'ORCA_RATE_LIMITED' })
    await expect(start()).rejects.toMatchObject({ code: 'ORCA_RATE_LIMITED' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(post).toHaveBeenCalledTimes(1)
    post.mockResolvedValueOnce(Response.json({ ...device, verification_uri: 'https://untrusted.example/device' }))
    await expect(start()).rejects.toMatchObject({ code: 'ORCA_AUTH_FAILED' })
    post.mockResolvedValueOnce(Response.json({ ...device, verification_uri_complete: 'http://orca.newrank.cn/device' }))
    await expect(start()).resolves.toMatchObject({ verificationUri, verificationUriComplete: undefined })
  })

  it('同一数据根只保存一个私有授权文件，不再按环境分层，重启仍校验实例身份', async () => {
    const { auth, authorize, dir, open } = fixture()
    const directory = path.join(dir, 'orca-token-plan')
    expect(fs.existsSync(directory)).toBe(false)
    await authorize()
    const generation = auth.generation
    await auth.close()
    expect(fs.readdirSync(directory)).toEqual(['authorization.json'])
    const file = path.join(directory, 'authorization.json')
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(saved).toMatchObject({ instanceId: 'instance', issuer: ORCA.issuer, active: { clientId: ORCA.clientId, generation } })
    expect(saved).not.toHaveProperty('environment')
    if (process.platform !== 'win32') {
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700)
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    }
    expect(open().auth.generation).toBe(generation)
    expect(() => new OrcaCredentials(dir, 'other').read()).toThrow(expect.objectContaining({ code: 'ORCA_CREDENTIALS_UNAVAILABLE' }))
  })

  it.each([[30, 3], [900, 30]])('有效期 %i 秒：刚签发不续期，重启后仅在提前 %i 秒的窗口内按需轮换一次', async (ttl, lead) => {
    vi.useFakeTimers()
    const { auth, authorize, open, forms } = fixture(ttl)
    await authorize()
    const generation = auth.generation!
    const send = vi.fn(async (_token: string) => new Response(null))
    await auth.resource(generation, 'models:invoke', send)
    expect(send).toHaveBeenCalledWith('access1')
    await auth.close()
    const restored = open().auth
    vi.advanceTimersByTime((ttl - lead) * 1000 - 1)
    await restored.resource(generation, 'models:read', send)
    vi.advanceTimersByTime(1)
    expect(forms).toHaveLength(1)
    send.mockClear()
    await Promise.all(Array.from({ length: 8 }, () => restored.resource(generation, 'models:invoke', send)))
    expect(forms).toHaveLength(2)
    expect(forms[1].get('refresh_token')).toBe('refresh1')
    expect(send.mock.calls.map(([token]) => token)).toEqual(Array(8).fill('access2'))
  })

  it('没有续期凭据时可以用到实际过期，不提前拦截或向上游续期', async () => {
    vi.useFakeTimers()
    const { auth, authorize, post } = fixture()
    post.mockResolvedValueOnce(Response.json({ token_type: 'Bearer', access_token: 'short', expires_in: 10, scope: ORCA.scopes.join(' ') }))
    await authorize()
    const generation = auth.generation!
    const send = vi.fn(async () => new Response(null))
    vi.advanceTimersByTime(9999)
    await auth.resource(generation, 'models:invoke', send)
    vi.advanceTimersByTime(1)
    await expect(auth.resource(generation, 'models:invoke', send)).rejects.toMatchObject({ code: 'ORCA_AUTH_REQUIRED' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('并发 401 只轮换一次，重启保留原代次，刷新结果未知则禁止再用旧 refresh token', async () => {
    const { auth, authorize, open, forms, post } = fixture()
    await authorize()
    const generation = auth.generation!
    const send = vi.fn(async (token: string) => new Response(null, { status: token === 'access1' ? 401 : 200 }))
    await Promise.all(Array.from({ length: 8 }, () => auth.resource(generation, 'models:read', send)))
    expect(forms).toHaveLength(2)
    expect(forms[1].get('refresh_token')).toBe('refresh1')
    await auth.close()
    const rebooted = open().auth
    expect(rebooted.generation).toBe(generation)
    post.mockRejectedValueOnce(new Error('timeout'))
    await expect(rebooted.resource(generation, 'models:read', async () => new Response(null, { status: 401 })))
      .rejects.toMatchObject({ code: 'ORCA_AUTH_REQUIRED' })
    expect(open().auth.summary().authorization).toBe('reauthorize')
    expect(post).toHaveBeenCalledTimes(3)
  })

  it('换号隔离旧代次，503 后跨重启退避撤销，仅撤销旧凭据', async () => {
    vi.useFakeTimers()
    const { auth, authorize, open, forms, post } = fixture()
    await authorize()
    const old = auth.generation!
    await authorize('new-device')
    post.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '10' } }))
    await vi.advanceTimersByTimeAsync(1)
    await expect(auth.resource(old, 'models:invoke', vi.fn())).rejects.toMatchObject({ code: 'ORCA_MODEL_UNAVAILABLE' })
    expect(auth.summary().pendingRevocations).toBe(1)
    await auth.close()
    const restored = open().auth
    restored.start()
    await vi.advanceTimersByTimeAsync(10_001)
    expect(Object.fromEntries(forms.at(-1)!)).toEqual({ token: 'refresh1', token_type_hint: 'refresh_token', client_id: ORCA.clientId })
    expect(restored.summary()).toEqual({ pendingRevocations: 0, authorization: 'authorized' })
    await restored.disconnect()
    expect(restored.generation).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(forms.at(-1)?.get('token')).toBe('refresh2')
  })
})
