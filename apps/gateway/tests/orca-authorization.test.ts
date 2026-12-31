import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrcaAuthorization } from '../src/infrastructure/orca-token-plan/authorization.js'
import { OrcaCredentials } from '../src/infrastructure/orca-token-plan/credentials.js'
import { OrcaOAuth } from '../src/infrastructure/orca-token-plan/oauth.js'
import { ORCA, ORCA_CALLBACK } from '../src/infrastructure/orca-token-plan/config.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanup.length) await cleanup.pop()!()
})

const callback = `http://127.0.0.1:16370${ORCA_CALLBACK}`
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
    expect(url).toBe(`${ORCA.issuer}/oauth2/token`)
    return Response.json({ token_type: 'Bearer', access_token: `access${forms.length}`, refresh_token: `refresh${forms.length}`,
      expires_in: expiresIn, scope: ORCA.scopes.join(' ') })
  })
  function open() {
    const auth = new OrcaAuthorization(new OrcaCredentials(dir, 'instance'), post)
    const oauth = new OrcaOAuth(auth)
    cleanup.push(() => { oauth.clear(); return auth.close() })
    return { auth, oauth }
  }
  const { auth, oauth } = open()
  function start() {
    const flow = oauth.start('login', callback)
    const query = new URL(flow.authorizationUrl).searchParams
    const params = new URLSearchParams({ iss: ORCA.issuer, state: query.get('state')!, code: 'one-time' })
    return { flow, params, query, complete: () => oauth.update('login', flow.id, flow.proof, 'complete') }
  }
  return { dir, auth, oauth, open, start, forms, post }
}

describe('Orca 授权及凭据轮换', () => {
  it('拒绝跨流程、错误 issuer、重复或矛盾参数，仅同一登录原窗口可以换码一次', async () => {
    const { start, oauth, forms, auth } = fixture()
    const other = start()
    const { flow, query, params, complete } = start()
    expect(query.get('redirect_uri')).toBe(callback)
    expect(query.get('code_challenge_method')).toBe('S256')
    expect(query.has('code_verifier')).toBe(false)
    expect(oauth.receive(`${ORCA_CALLBACK}?${other.params}`)).toBe(false)
    for (const invalid of [`${params}&code=a`, `${params}&error=access_denied`, `${params}&iss=bad`,
      String(params).replace('api&', 'api%2F&')]) expect(oauth.receive(`${ORCA_CALLBACK}?${invalid}`)).toBe(false)
    expect(oauth.receive(`${ORCA_CALLBACK}?${params}`)).toBe(true)
    expect(oauth.receive(`${ORCA_CALLBACK}?${params}`)).toBe(false)
    expect(forms).toHaveLength(0)
    await expect(oauth.update('other', flow.id, flow.proof, 'complete')).rejects.toMatchObject({ code: 'ORCA_FLOW_INVALID' })
    await expect(oauth.update('login', flow.id, 'wrong', 'complete')).rejects.toMatchObject({ code: 'ORCA_FLOW_INVALID' })
    await Promise.all([complete(), complete()])
    expect(await complete()).toMatchObject({ status: 'completed' })
    expect(forms).toHaveLength(1)
    const verifier = forms[0].get('code_verifier')!
    expect(verifier).toMatch(/^[\w~-]{43,128}$/)
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(query.get('code_challenge'))
    expect(forms[0].has('redirect_uri')).toBe(false)
    expect(JSON.stringify([auth.summary(), oauth.poll('login', flow.id)])).not.toContain('access1')
  })

  it('拒绝、超时和换码失败均保留旧授权，不重放授权码', async () => {
    vi.useFakeTimers()
    const { auth, oauth, start, post } = fixture()
    const first = start()
    oauth.receive(`${ORCA_CALLBACK}?${first.params}`)
    await first.complete()
    const generation = auth.generation
    const denied = start()
    denied.params.delete('code'); denied.params.set('error', 'access_denied')
    expect(oauth.receive(`${ORCA_CALLBACK}?${denied.params}`)).toBe(true)
    expect((await denied.complete()).status).toBe('cancelled')
    const late = start()
    vi.advanceTimersByTime(300_001)
    expect(oauth.receive(`${ORCA_CALLBACK}?${late.params}`)).toBe(false)
    const bad = start()
    oauth.receive(`${ORCA_CALLBACK}?${bad.params}`)
    post.mockRejectedValueOnce(new Error('bad token'))
    await expect(bad.complete()).rejects.toMatchObject({ code: 'ORCA_AUTH_FAILED' })
    expect((await bad.complete()).status).toBe('failed')
    expect(post).toHaveBeenCalledTimes(2)
    expect(auth.generation).toBe(generation)
  })

  it('同一数据根只保存一个私有授权文件，不再按环境分层，重启仍校验实例身份', async () => {
    const { auth, dir, open } = fixture()
    const directory = path.join(dir, 'orca-token-plan')
    expect(fs.existsSync(directory)).toBe(false)
    await auth.exchange('code', 'verifier', () => true)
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
    const { auth, open, forms } = fixture(ttl)
    await auth.exchange('code', 'verifier', () => true)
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
    const { auth, post } = fixture()
    post.mockResolvedValueOnce(Response.json({ token_type: 'Bearer', access_token: 'short', expires_in: 10, scope: ORCA.scopes.join(' ') }))
    await auth.exchange('code', 'verifier', () => true)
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
    const { auth, open, forms, post } = fixture()
    await auth.exchange('code', 'verifier', () => true)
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
    const { auth, open, forms, post } = fixture()
    await auth.exchange('code', 'verifier', () => true)
    const old = auth.generation!
    await auth.exchange('new', 'verifier', () => true)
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
