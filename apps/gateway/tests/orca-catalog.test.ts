import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelCredentialStore } from '../src/infrastructure/model-credential-store.js'
import { ModelProviderService } from '../src/infrastructure/model-provider-service.js'
import { SessionTitleWorker } from '../src/infrastructure/session-title-worker.js'
import { SettingsManager } from '../src/infrastructure/settings-manager.js'
import { OrcaCatalog } from '../src/infrastructure/orca-token-plan/catalog.js'
import { OrcaAuthorization } from '../src/infrastructure/orca-token-plan/authorization.js'
import { OrcaCredentials } from '../src/infrastructure/orca-token-plan/credentials.js'
import { ORCA, ORCA_MODELS } from '../src/infrastructure/orca-token-plan/config.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => { vi.useRealTimers(); while (cleanup.length) await cleanup.pop()!() })
const pkg = { packageId: 'pkg00001', name: '研发', enabled: true, packageEnabled: true, pointsBalance: '0.000000', expireTime: null }
const chat = { id: 'a/b', name: '同名模型', endpoints: ['/v1/chat/completions', '/v1/responses'], maxContextWindow: 32768, maxCompletionToken: 4096 }
const models = [chat, { ...chat, id: 'chat', endpoints: ['/v1/chat/completions'] }, { ...chat, id: 'claude', endpoints: ['/v1/messages'] },
  { ...chat, id: 'gemini', endpoints: ['/v1beta/models/gemini:streamGenerateContent'] },
  { ...chat, id: 'other', endpoints: ['/v1beta/models/gemini:streamGenerateContent', 'https://untrusted.example/v1/messages'] }]
const stream = () => new Response('', { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_1', 'set-cookie': 'sensitive' } })
const body = JSON.stringify({ model: 'a/b', input: [], stream: true })
async function setup(isCustomModel?: (id: string) => boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  let n = 0
  const token = vi.fn<typeof fetch>(async (url) => String(url).endsWith('/revoke') ? new Response(null) : Response.json({
    access_token: `a${++n}`, refresh_token: `r${n}`, expires_in: 3600, token_type: 'Bearer', scope: ORCA.scopes.join(' '),
  }))
  const packages = [{ ...pkg }, { ...pkg, packageId: 'pkg00002', name: '通用' }]
  const post = vi.fn<typeof fetch>(async () => stream())
  const getModels = vi.fn<typeof fetch>(async () => Response.json({ data: models }))
  const request = vi.fn<typeof fetch>(async (input, init) => {
    if (init?.method === 'POST') return post(input, init)
    const url = new URL(String(input))
    if (url.pathname.endsWith('/models')) return getModels(input, init)
    const page = Number(url.searchParams.get('page'))
    return Response.json({ data: packages.slice(page - 1, page), page, total: packages.length })
  })
  const open = () => {
    const auth = new OrcaAuthorization(new OrcaCredentials(root, 'instance'), token)
    const catalog = new OrcaCatalog(auth, request, isCustomModel)
    cleanup.push(() => catalog.close())
    return { catalog, authorize: () => auth.pollDeviceGrant('test-device', () => true, () => undefined) }
  }
  const instance = open()
  await instance.authorize()
  return { ...instance, packages, request, post, getModels, token, open, file: path.join(root, 'orca-token-plan', 'catalog.json') }
}

describe('Orca 套餐同步和实际出站', () => {
  it('只有主动同步才联网；同代次合并请求、翻页、保留精确余额与同名模型，不拼接任意端点', async () => {
    const { catalog, packages, request, getModels } = await setup()
    expect(catalog.models()).toEqual([])
    expect(catalog.status()).toMatchObject({ authorization: 'authorized', pointsBalance: null, syncedAt: null })
    expect(catalog.lookup('orca-pkg00001/a/b')).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
    await Promise.all([catalog.sync(), catalog.sync()])
    const options = catalog.models()
    const status = catalog.status()
    expect(options).toHaveLength(8)
    expect(options[0]).toMatchObject({ name: '同名模型', capabilities: [], maxOutputTokens: 4096, contextWindow: 32768 })
    expect(options[0].modelId).toBe('orca-pkg00001/a/b')
    expect(options[4].modelId).toBe('orca-pkg00002/a/b')
    expect(JSON.stringify(options)).not.toMatch(/generation|pointsBalance|callbackUrl|access_token|baseUrl|expireTime/)
    expect(JSON.stringify(status)).not.toContain('generation')
    expect(status.pointsBalance).toBe('0.000000')
    expect(request).toHaveBeenCalledTimes(4)
    for (const [url, init] of request.mock.calls) {
      const headers = new Headers(init!.headers)
      expect(headers.get('authorization')).toBe('Bearer a1')
      if (String(url).endsWith('/models')) expect(headers.get('x-keiko-package-id')).toMatch(/^pkg0000[12]$/)
      else {
        expect(url).toMatch(/^https:\/\/orca.newrank.cn\/api\/keiko-models\/v1\/packages\?page=[12]&size=100$/)
        expect(headers.has('x-keiko-package-id')).toBe(false)
      }
    }
    getModels.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await catalog.sync()
    expect(catalog.status().packages[0].unavailable).toBe(true)
    expect(catalog.models()).toEqual(options)
    await catalog.invoke(catalog.lookup(options[0].modelId)!, body, new AbortController().signal)
    getModels.mockResolvedValueOnce(Response.json({ data: [] }))
    await catalog.sync()
    expect(catalog.status().packages[0]).toMatchObject({ models: [], unavailable: false })
    expect(catalog.lookup(options[0].modelId)).toBeUndefined()
    expect(catalog.models()).toHaveLength(4)
    packages.length = 0
    await catalog.sync()
    expect(catalog.status()).toMatchObject({ packages: [], pointsBalance: null })
    expect(catalog.models()).toEqual([])
  })
  it('档位只取 Orca 声明，未知值不影响模型可用性，部分同步失败及重启保持已校验的档位', async () => {
    const { catalog, packages, request, getModels, open, file } = await setup()
    packages.length = 1
    getModels.mockImplementation(async () => Response.json({ data: [
      { ...chat, thinkingLevels: ['max', 'off', 'medium', 'medium', 'future', null] },
      { ...models[1], thinkingLevels: ['xhigh', 'high'] },
      { ...chat, id: 'gpt-5.4' },
      { ...models[2], thinkingLevels: ['off'] },
      { ...models[3], thinkingLevels: 'invalid' },
    ] }))
    await catalog.sync()
    const options = catalog.models()
    expect(options.map(({ thinkingLevels, defaultThinkingLevel }) => [thinkingLevels, defaultThinkingLevel])).toEqual([
      [['off', 'medium', 'max'], 'medium'], [['high', 'xhigh'], 'high'], [[], 'off'], [['off'], 'off'], [[], 'off'],
    ])
    expect(options.map(({ capabilities }) => capabilities.includes('reasoning'))).toEqual([true, true, false, false, false])
    expect(catalog.lookup(options[0].modelId)).toMatchObject({ thinkingLevels: ['off', 'medium', 'max'], capabilities: ['reasoning'] })
    getModels.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await catalog.sync()
    expect(catalog.status().packages[0].unavailable).toBe(true)
    expect(catalog.models()).toEqual(options)
    await catalog.close()
    const saved = fs.readFileSync(file, 'utf8')
    expect(saved).toContain('"thinkingLevels":["off","medium","max"]')
    expect(saved).not.toContain('future')
    request.mockClear()
    const restored = open().catalog
    expect(restored.models()).toEqual(options)
    expect(restored.lookup(options[1].modelId)?.thinkingLevels).toEqual(['high', 'xhigh'])
    expect(request).not.toHaveBeenCalled()
  })
  it('四种固定原生路径、唯一鉴权和独立的幂等键', async () => {
    const { catalog, post } = await setup()
    await catalog.sync()
    const options = catalog.models()
    const signal = new AbortController().signal
    for (const [index, suffix] of ['/v1/responses', '/v1/chat/completions', '/v1/messages', '/v1beta/models/gemini:streamGenerateContent?alt=sse'].entries()) {
      const model = catalog.lookup(options[index].modelId)!
      const json = index === 3 ? { contents: [{}] } : { model: ['a/b', 'chat', 'claude'][index], stream: true }
      const reply = await catalog.invoke(model, JSON.stringify(json), signal)
      expect([...reply.headers.keys()]).toEqual(['content-type', 'x-request-id'])
      const [url, init] = post.mock.calls[index]
      expect(url).toBe(ORCA_MODELS + suffix)
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
      const headers = new Headers(init!.headers)
      expect(Object.fromEntries(headers)).toMatchObject({ authorization: 'Bearer a1', 'x-keiko-package-id': pkg.packageId,
        accept: 'text/event-stream', 'content-type': 'application/json', 'idempotency-key': expect.stringMatching(/^.{1,128}$/) })
      expect([...headers.keys()].join()).not.toMatch(/key(?!$|,)|cookie|x-api-key|x-goog-api-key/)
    }
    expect(new Set(post.mock.calls.map(([, init]) => new Headers(init!.headers).get('idempotency-key'))).size).toBe(4)
  })
  it('查看额度时更新窗口和输出上限不打断已开始的执行；切换端点或失去路由仍拒绝旧请求', async () => {
    const { catalog, getModels, post, packages } = await setup()
    packages.length = 1
    await catalog.sync()
    const selected = catalog.lookup('orca-pkg00001/a/b')!
    const signal = new AbortController().signal
    getModels.mockResolvedValueOnce(Response.json({ data: [{ ...chat, maxContextWindow: 65536, maxCompletionToken: 8192 }] }))
    await catalog.sync()
    expect(catalog.lookup(selected.modelId)).toMatchObject({ contextWindow: 65536, maxOutputTokens: 8192 })
    await catalog.invoke(selected, body, signal)
    getModels.mockResolvedValueOnce(Response.json({ data: [{ ...chat, endpoints: ['/v1/messages'] }] }))
    await catalog.sync()
    await expect(catalog.invoke(selected, body, signal)).rejects.toMatchObject({ code: 'ORCA_MODEL_UNAVAILABLE' })
    packages[0].enabled = false
    await catalog.sync()
    await expect(catalog.invoke(selected, body, signal)).rejects.toMatchObject({ code: 'ORCA_MODEL_UNAVAILABLE' })
    expect(post).toHaveBeenCalledTimes(1)
  })
  it('套餐会话保留兜底标题，不在后台追加付费模型请求', async () => {
    const job = { modelId: 'orca-pkg00001/a/b', expectedTitle: '首条消息', input: '首条消息', modelConfigFingerprint: 'test', sessionId: 's' }
    const finishSessionTitle = vi.fn(async () => {})
    const generate = vi.fn(async () => '新标题')
    const worker = new SessionTitleWorker({ getSessionTitleJob: async () => job, finishSessionTitle }, { generate }, vi.fn())
    worker.start()
    try {
      await vi.waitFor(() => expect(finishSessionTitle).toHaveBeenCalledWith(job, null))
      expect(generate).not.toHaveBeenCalled()
    } finally { await worker.stop() }
  })
  it('换号时保留会话选择，旧执行和迟到的 401 不借用新授权，缺失权益不跨套餐回退', async () => {
    const { catalog, post, authorize, packages } = await setup()
    await catalog.sync()
    const id = catalog.models()[0].modelId
    const first = catalog.lookup(id)!
    const signal = new AbortController().signal
    post.mockImplementationOnce(async () => {
      await authorize()
      return new Response(null, { status: 401 })
    })
    await expect(catalog.invoke(first, body, signal)).rejects.toMatchObject({ code: 'ORCA_MODEL_UNAVAILABLE' })
    expect(post).toHaveBeenCalledTimes(1)
    expect(catalog.lookup(id)).toBeUndefined()
    await catalog.sync()
    const next = catalog.lookup(id)!
    expect(next.modelId).toBe(first.modelId)
    expect(next.generation).not.toBe(first.generation)
    await expect(catalog.invoke(first, body, signal)).rejects.toMatchObject({ code: 'ORCA_MODEL_UNAVAILABLE' })
    await catalog.invoke(next, body, signal)
    expect(post).toHaveBeenCalledTimes(2)
    expect(new Headers(post.mock.calls[1][1]!.headers).get('authorization')).toBe('Bearer a2')
    packages.shift()
    await authorize()
    await catalog.sync()
    expect(catalog.lookup(id)).toBeUndefined()
    expect(catalog.lookup('orca-pkg00002/a/b')).toBeDefined()
    expect(post).toHaveBeenCalledTimes(2)
  })
  it('已有同名自定义提供商占用整个 ID，不把会话转给套餐计费', async () => {
    const { catalog, post } = await setup((id) => id.startsWith('orca-pkg00001/'))
    const id = 'orca-pkg00001/a/b'
    await catalog.sync()
    expect(catalog.owns(id)).toBe(false)
    expect(catalog.models().map((option) => option.modelId)).toEqual(models.slice(0, 4).map((model) => `orca-pkg00002/${model.id}`))
    expect(catalog.status().packages[0]).toMatchObject({ providerConflict: true, models: [] })
    expect(catalog.lookup(id)).toBeUndefined()
    expect(post).not.toHaveBeenCalled()
  })
  it('新增自定义提供商仅拒绝匹配套餐格式的 ID，不占用整个 orca- 前缀', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-providers-'))
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
    const service = new ModelProviderService(new SettingsManager(path.join(root, 'keiko.json')),
      new ModelCredentialStore(path.join(root, 'config', 'model-credentials.json')), { getAgents: () => [] })
    const provider = { name: '自定义', api: 'openai-responses' as const, baseUrl: 'https://example.invalid/v1' }
    expect(() => service.createProvider({ ...provider, id: 'orca-pkg00001' }))
      .toThrow(expect.objectContaining({ code: 'MODEL_PROVIDER_CONFLICT' }))
    expect(service.createProvider({ ...provider, id: 'orca-private' }).id).toBe('orca-private')
  })
  it('只为明确的流前 401 复用同一请求，积分不足、无权限或模型不存在均不重放、不刷新目录', async () => {
    const { catalog, post, request } = await setup()
    await catalog.sync()
    request.mockClear()
    const model = catalog.lookup(catalog.models()[0].modelId)!
    const invoke = () => catalog.invoke(model, body, new AbortController().signal)
    post.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await invoke()
    expect(post).toHaveBeenCalledTimes(2)
    const [before, after] = post.mock.calls.map(([, init]) => new Headers(init!.headers))
    expect(before.get('idempotency-key')).toBe(after.get('idempotency-key'))
    expect(after.get('authorization')).toBe('Bearer a2')
    const errors = [
      [400, 'ORCA_INVALID_REQUEST'], [402, 'ORCA_POINTS_UNAVAILABLE'], [403, 'ORCA_PERMISSION_DENIED'], [404, 'ORCA_MODEL_UNAVAILABLE'],
      [409, 'ORCA_REQUEST_CONFLICT'], [413, 'ORCA_REQUEST_TOO_LARGE'], [429, 'ORCA_RATE_LIMITED'],
      [502, 'ORCA_REQUEST_FAILED'], [503, 'ORCA_REQUEST_FAILED'],
    ] as const
    for (const [status, code] of errors) {
      post.mockClear().mockResolvedValueOnce(new Response('sensitive', { status }))
      await expect(invoke()).rejects.toMatchObject({ code })
      expect(post).toHaveBeenCalledTimes(1)
    }
    post.mockClear().mockRejectedValueOnce(new Error('timeout'))
    await expect(invoke()).rejects.toMatchObject({ code: 'ORCA_RESPONSE_INCOMPLETE' })
    expect(post).toHaveBeenCalledTimes(1)
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(Array(2 + errors.length + 1).fill('POST'))
    expect(catalog.status().syncFailed).toBe(false)
  })
  it('本地零积分、过期时间和一分钟缓存期限不拦截直调，凭据续期不查询积分', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T01:00:00Z') })
    const { catalog, packages, request, token } = await setup()
    Object.assign(packages[0], { expireTime: '2026-01-01 09:00:01' })
    packages[1].enabled = false
    await catalog.sync()
    const options = catalog.models()
    expect(options).toHaveLength(4)
    request.mockClear()
    token.mockClear()
    const signal = new AbortController().signal
    for (const delay of [61_000, 3_600_000, 1_000]) {
      vi.advanceTimersByTime(delay)
      expect(catalog.models()).toEqual(options)
      expect(catalog.status().pointsBalance).toBe('0.000000')
      await catalog.invoke(catalog.lookup(options[0].modelId)!, body, signal)
    }
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'POST', 'POST'])
    expect(token).toHaveBeenCalledTimes(1)
    expect((token.mock.calls[0][1]!.body as URLSearchParams).get('grant_type')).toBe('refresh_token')
  })
  it('额度接口失败或仍在请求时，选模和对话继续使用上次成功的目录；成功刷新再替换', async () => {
    const { catalog, packages, request } = await setup()
    await catalog.sync()
    const previous = catalog.status()
    const models = catalog.models()
    const pending = Promise.withResolvers<Response>()
    request.mockClear().mockReturnValueOnce(pending.promise)
    const work = catalog.sync()
    const invoke = () => catalog.invoke(catalog.lookup(models[0].modelId)!, body, new AbortController().signal)
    await invoke()
    pending.resolve(new Response(null, { status: 503 }))
    await expect(work).rejects.toMatchObject({ code: 'ORCA_REQUEST_FAILED' })
    expect(catalog.status()).toEqual({ ...previous, syncFailed: true })
    expect(catalog.models()).toEqual(models)
    await invoke()
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'POST'])
    packages[0].pointsBalance = '123.456789'
    await catalog.sync()
    expect(catalog.status()).toMatchObject({ pointsBalance: '123.456789', syncFailed: false })
  })
  it('重启仅恢复脱敏目录，损坏时不猜测端点也不主动补查，手动刷新可以恢复', async () => {
    const { catalog, request, open, file, getModels } = await setup()
    getModels.mockResolvedValueOnce(Response.json({ data: [{ ...chat, privateField: 'hidden' }, ...models] }))
    await catalog.sync()
    const options = catalog.models()
    const { syncedAt } = catalog.status()
    await catalog.close()
    const saved = fs.readFileSync(file, 'utf8')
    expect(saved).not.toMatch(/hidden|untrusted|pointsBalance|0\.000000|capabilities|baseUrl|"a1"|"r1"/)
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    request.mockClear()
    const restored = open().catalog
    restored.start()
    expect(restored.status()).toMatchObject({ syncedAt, pointsBalance: null })
    expect(restored.models()).toEqual(options)
    await restored.invoke(restored.lookup(options[0].modelId)!, body, new AbortController().signal)
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['POST'])
    await restored.close()
    fs.writeFileSync(file, '{')
    const damaged = open().catalog
    expect(damaged.models()).toEqual([])
    expect(damaged.status()).toMatchObject({ authorization: 'authorized', syncedAt: null })
    expect(request).toHaveBeenCalledTimes(1)
    await damaged.sync()
    expect(damaged.models()).toEqual(options)
    await damaged.disconnect()
    expect(fs.existsSync(file)).toBe(false)
    expect(damaged.models()).toEqual([])
  })
  it('换号期间迟到的旧目录不能写回；即使旧缓存文件仍在，也不能供新账号使用', async () => {
    const { catalog, authorize, open, request, file } = await setup()
    await catalog.sync()
    const saved = fs.readFileSync(file, 'utf8')
    const pending = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    request.mockImplementationOnce(() => { started.resolve(); return pending.promise })
    const work = catalog.sync()
    await started.promise
    await authorize()
    expect(fs.existsSync(file)).toBe(false)
    pending.resolve(Response.json({ page: 1, total: 0, data: [] }))
    await expect(work).rejects.toMatchObject({ code: 'ORCA_REQUEST_FAILED' })
    expect(fs.existsSync(file)).toBe(false)
    await catalog.close()
    fs.writeFileSync(file, saved, { mode: 0o600 })
    request.mockClear()
    const next = open().catalog
    expect(next.status()).toMatchObject({ packages: [], authorization: 'authorized', syncFailed: false })
    expect(next.models()).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })
})
