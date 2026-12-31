import { randomUUID } from 'node:crypto'
import { composeOrcaModelId, DEFAULT_MODEL_MAX_OUTPUT_TOKENS, getDefaultThinkingLevel, isOrcaModelId, isValidMaxOutputTokens,
  parseOrcaModelId, THINKING_LEVELS, type OrcaModelPort, type OrcaRuntimeModel } from '@keiko/protocol'
import type { ModelProviderApi, OrcaModelOption, OrcaPackageView, OrcaStatus } from '@keiko/protocol/gateway'
import { keikoFetch } from '@keiko/protocol/http'
import { getOrcaModelDefaults } from '@keiko/pi-runtime'
import { ORCA, ORCA_MODELS, orcaError, resourceError } from './config.js'
import { OrcaOAuth } from './oauth.js'
import type { OrcaAuthorization } from './authorization.js'

const paths = {
  'openai-responses': '/v1/responses', 'openai-chat-completions': '/v1/chat/completions', 'anthropic-messages': '/v1/messages',
} as const
const geminiPath = (id: string) => `/v1beta/models/${id}:streamGenerateContent`

/** 只识别固定相对路径。Gemini 的路径参数必须与目录原始 ID 精确相同，不能带查询、斜线或转义。 */
function chooseApi(id: string, endpoints: unknown): ModelProviderApi | undefined {
  if (!Array.isArray(endpoints)) return undefined
  for (const api of Object.keys(paths) as (keyof typeof paths)[]) if (endpoints.includes(paths[api])) return api
  if (/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) && endpoints.includes(geminiPath(id))) return 'google-generative-ai'
  return undefined
}

/** 有效期只供展示，不让本机时钟或上次同步的到期日决定本次请求能否计费。 */
function packageView(value: Record<string, unknown>): OrcaPackageView | undefined {
  const { packageId, name, expireTime } = value
  if (typeof packageId !== 'string' || !/^[0-9a-z]{8}$/.test(packageId) || typeof name !== 'string' || !name.trim()) return undefined
  if (expireTime !== null && (typeof expireTime !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(expireTime))) return undefined
  return { packageId, name, expireTime, unavailable: false, models: [] }
}

interface Snapshot {
  generation: string
  synced: number | null
  pointsBalance: string | null
  packages: OrcaPackageView[]
  models: Map<string, OrcaRuntimeModel>
}

function parseModel(pkg: OrcaPackageView, generation: string, value: Record<string, unknown>): OrcaRuntimeModel | undefined {
  const { id, endpoints, name, maxContextWindow, maxCompletionToken, thinkingLevels: declaredLevels } = value
  if (typeof id !== 'string' || typeof name !== 'string' || !name.trim()) return undefined
  const api = chooseApi(id, endpoints)
  if (!api || (maxCompletionToken && !isValidMaxOutputTokens(maxCompletionToken)) ||
      (maxContextWindow && !isValidMaxOutputTokens(maxContextWindow))) return undefined
  let modelId: string
  try { modelId = composeOrcaModelId({ packageId: pkg.packageId, modelId: id }) } catch { return undefined }
  const defaults = getOrcaModelDefaults(api, id)
  // 档位以当前套餐声明为准。仅保留已知值，不用 Pi 目录补齐缺省项或添加 off。
  const thinkingLevels = Array.isArray(declaredLevels) ? THINKING_LEVELS.filter((level) => declaredLevels.includes(level)) : []
  const { capabilities } = defaults
  if (thinkingLevels.some((level) => level !== 'off')) capabilities.push('reasoning')
  return {
    modelId, generation, name, packageName: pkg.name, api,
    baseUrl: api.startsWith('openai-') ? `${ORCA_MODELS}/v1` : api === 'google-generative-ai' ? `${ORCA_MODELS}/v1beta` : ORCA_MODELS,
    capabilities, thinkingLevels, defaultThinkingLevel: getDefaultThinkingLevel({ capabilities, thinkingLevels }),
    thinkingMode: defaults.thinkingMode, contextWindow: isValidMaxOutputTokens(maxContextWindow) ? maxContextWindow : undefined,
    maxOutputTokens: isValidMaxOutputTokens(maxCompletionToken) ? maxCompletionToken : defaults.maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
  }
}

/** 只投影可展示字段，不把运行时的地址、协议或授权记录混入对话接口。 */
function option({ modelId, packageName, name, capabilities, contextWindow, maxOutputTokens, thinkingLevels, defaultThinkingLevel }: OrcaRuntimeModel): OrcaModelOption {
  return { modelId, packageName, name, capabilities, contextWindow, maxOutputTokens, thinkingLevels, defaultThinkingLevel }
}

/** 只保存已验证的目录声明，不落盘余额、凭据、完整上游响应或运行时能力。 */
function directoryRows(snapshot: Snapshot, pkg: OrcaPackageView) {
  return pkg.models.map(({ modelId, name, contextWindow, maxOutputTokens, thinkingLevels }) => {
    const { api } = snapshot.models.get(modelId)!
    const { modelId: id } = parseOrcaModelId(modelId)!
    const endpoint = api === 'google-generative-ai' ? geminiPath(id) : paths[api]
    return { id, name, endpoints: [endpoint], maxContextWindow: contextWindow, maxCompletionToken: maxOutputTokens, thinkingLevels }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 只有授权成功和管理者查看额度或刷新时才同步；读取、选模与调用均使用当前代次的本地目录。 */
export class OrcaCatalog implements OrcaModelPort {
  readonly oauth: OrcaOAuth
  private snapshot?: Snapshot
  private pending?: { generation: string; work: Promise<void> }
  private failed?: string
  private readonly stopped = new AbortController()

  constructor(
    private readonly auth: OrcaAuthorization,
    private readonly request: typeof fetch = keikoFetch,
    private readonly isCustomModel: (modelId: string) => boolean = () => false,
  ) {
    this.oauth = new OrcaOAuth(auth, () => this.sync().catch(() => undefined))
  }

  /** 不得根据授权状态改写既有自定义提供商的路由。 */
  owns(id: string): boolean { return isOrcaModelId(id) && !this.isCustomModel(id) }

  start(): void { this.auth.start() }
  async close(): Promise<void> {
    this.oauth.clear()
    this.stopped.abort()
    await Promise.allSettled([this.auth.close(), this.pending?.work])
  }

  async disconnect(): Promise<void> {
    this.oauth.clear()
    await this.auth.disconnect()
    this.snapshot = undefined
    this.failed = undefined
  }

  /** 本机缓存与远端数据走同一套模型校验和能力投影，不能通过缓存注入地址或能力。 */
  private addModels(snapshot: Snapshot, pkg: OrcaPackageView, rows: Record<string, unknown>[]): void {
    for (const row of rows) {
      const model = parseModel(pkg, snapshot.generation, row)
      if (!model || snapshot.models.has(model.modelId)) continue
      if (this.isCustomModel(model.modelId)) {
        pkg.providerConflict = true
        continue
      }
      snapshot.models.set(model.modelId, model)
      pkg.models.push(option(model))
    }
  }

  private current(): Snapshot | undefined {
    const generation = this.auth.generation
    if (!generation) return undefined
    if (this.snapshot?.generation === generation) return this.snapshot
    const data: Snapshot = { generation, synced: null, pointsBalance: null, packages: [], models: new Map() }
    const cached = this.auth.readCatalog(generation)
    if (isRecord(cached) && typeof cached.synced === 'number' && Number.isFinite(new Date(cached.synced).getTime()) && Array.isArray(cached.packages)) {
      data.synced = cached.synced
      const seen = new Set<string>()
      for (const row of cached.packages) {
        if (!isRecord(row) || !Array.isArray(row.models) || !row.models.every(isRecord)) continue
        const pkg = packageView(row)
        if (!pkg || seen.has(pkg.packageId)) continue
        seen.add(pkg.packageId)
        pkg.unavailable = row.unavailable === true
        this.addModels(data, pkg, row.models)
        data.packages.push(pkg)
      }
    }
    this.snapshot = data
    return data
  }

  status(): OrcaStatus {
    const data = this.current()
    return {
      ...this.auth.summary(), authorizing: this.oauth.authorizing,
      pointsBalance: data?.pointsBalance ?? null, syncedAt: data?.synced == null ? null : new Date(data.synced).toISOString(),
      syncFailed: Boolean(data && this.failed === data.generation), packages: data?.packages ?? [],
    }
  }

  models(): OrcaModelOption[] {
    return this.current()?.packages.flatMap((pkg) => pkg.models) ?? []
  }

  lookup(id: string): OrcaRuntimeModel | undefined {
    return this.owns(id) ? this.current()?.models.get(id) : undefined
  }

  /** 同代次共享在途任务；整次失败保留原目录，成功返回的空目录则明确移除原模型。 */
  async sync(): Promise<void> {
    const previous = this.current()
    if (!previous) throw orcaError('ORCA_AUTH_REQUIRED')
    const { generation } = previous
    if (this.pending?.generation === generation) return this.pending.work
    const work = this.load(previous).then((snapshot) => {
      if (this.auth.generation !== generation) throw orcaError('ORCA_MODEL_UNAVAILABLE')
      this.snapshot = snapshot
      this.auth.saveCatalog(generation, {
        synced: snapshot.synced,
        packages: snapshot.packages.map((pkg) => ({
          packageId: pkg.packageId, name: pkg.name, expireTime: pkg.expireTime, unavailable: pkg.unavailable,
          models: directoryRows(snapshot, pkg),
        })),
      })
      this.failed = undefined
    }).catch((error) => {
      if (this.auth.generation === generation) this.failed = generation
      throw error instanceof Error && 'code' in error && String(error.code).startsWith('ORCA_') ? error : orcaError('ORCA_REQUEST_FAILED')
    }).finally(() => { if (this.pending?.work === work) this.pending = undefined })
    this.pending = { generation, work }
    return work
  }

  private async get(generation: string, pageOrPackage: number | string) {
    const packages = typeof pageOrPackage === 'number'
    const url = packages ? `${ORCA.issuer}/keiko-models/v1/packages?page=${pageOrPackage}&size=100` : `${ORCA_MODELS}/v1/models`
    const response = await this.auth.resource(generation, packages ? 'packages:read' : 'models:read', (access) => {
      const headers = new Headers({ Authorization: `Bearer ${access}` })
      if (!packages) headers.set('X-Keiko-Package-Id', pageOrPackage)
      return this.request(url, { method: 'GET', headers, redirect: 'error', credentials: 'omit',
        signal: AbortSignal.any([this.stopped.signal, AbortSignal.timeout(15_000)]) })
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw resourceError(response.status)
    }
    const json = await response.json()
    if (!Array.isArray(json?.data) || !json.data.every(isRecord) || generation !== this.auth.generation) throw orcaError('ORCA_REQUEST_FAILED')
    return json as { data: Record<string, unknown>[]; page: number; total: number }
  }

  private async load(previous: Snapshot): Promise<Snapshot> {
    const { generation } = previous
    const result: Snapshot = { generation, packages: [], models: new Map(), synced: null, pointsBalance: null }
    const seen = new Set<string>()
    for (let page = 1, count = 0; ; page++) {
      const payload = await this.get(generation, page)
      if (payload.page !== page || !Number.isSafeInteger(payload.total) || payload.total < 0 || page > 1_000_000) throw orcaError('ORCA_REQUEST_FAILED')
      for (const item of payload.data) {
        if (item.enabled === false || item.packageEnabled === false) continue
        const pkg = packageView(item)
        if (!pkg || item.enabled !== true || item.packageEnabled !== true) throw orcaError('ORCA_REQUEST_FAILED')
        if (seen.has(pkg.packageId)) continue
        seen.add(pkg.packageId)
        const { pointsBalance } = item
        if (typeof pointsBalance === 'string' && /^-?\d+(?:\.\d+)?$/.test(pointsBalance)) result.pointsBalance ??= pointsBalance
        result.packages.push(pkg)
      }
      count += payload.data.length
      if (count >= payload.total) break
      if (!payload.data.length) throw orcaError('ORCA_REQUEST_FAILED')
    }
    const queue = result.packages.values()
    await Promise.all(Array.from({ length: Math.min(4, result.packages.length) }, async () => {
      for (const pkg of queue) {
        let rows: Record<string, unknown>[]
        try {
          rows = (await this.get(generation, pkg.packageId)).data
        } catch {
          // 套餐仍在最新列表中，单个目录请求失败不等于它已被撤销。
          pkg.unavailable = true
          const old = previous.packages.find((item) => item.packageId === pkg.packageId)
          rows = old ? directoryRows(previous, old) : []
        }
        this.addModels(result, pkg, rows)
      }
    }))
    result.synced = Date.now()
    return result
  }

  /** 仅接受当前快照选择的协议和模型。真实凭据在最终发包处写入，不继承厂商鉴权、重定向或 SDK 重试。 */
  async invoke(model: OrcaRuntimeModel, body: string, signal: AbortSignal): Promise<Response> {
    if (Buffer.byteLength(body) > 32 * 1024 * 1024) throw orcaError('ORCA_REQUEST_TOO_LARGE')
    signal.throwIfAborted()
    // 同一会话 ID 在新授权下可以重新解析，但旧执行器（包括工具续轮）不得借用新凭据。
    const { api, generation } = model
    const ref = parseOrcaModelId(model.modelId)
    if (!ref || generation !== this.auth.generation) throw orcaError('ORCA_MODEL_UNAVAILABLE')
    const gemini = api === 'google-generative-ai'
    const path = gemini ? `${geminiPath(ref.modelId)}?alt=sse` : paths[api]
    let json
    try { json = JSON.parse(body) } catch { throw orcaError('ORCA_INVALID_REQUEST') }
    if (gemini ? !Array.isArray(json?.contents) || !json.contents.length : json?.model !== ref.modelId || json.stream !== true) {
      throw orcaError('ORCA_INVALID_REQUEST')
    }
    const key = randomUUID()
    const response = await this.auth.resource(generation, 'models:invoke', async (access) => {
      // 管理者查看额度时可能同时更新窗口和输出上限；这些参数留给新执行使用，不打断当前工具续轮。
      const latest = this.lookup(model.modelId)
      if (!latest || latest.generation !== generation || latest.api !== api) throw orcaError('ORCA_MODEL_UNAVAILABLE')
      signal.throwIfAborted()
      try {
        return await this.request(ORCA_MODELS + path, {
          method: 'POST', redirect: 'error', credentials: 'omit', body, signal: AbortSignal.any([signal, this.stopped.signal]),
          headers: { Authorization: `Bearer ${access}`, 'X-Keiko-Package-Id': ref.packageId, 'Idempotency-Key': key,
            'Content-Type': 'application/json', Accept: 'text/event-stream',
            ...(model.api === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}) },
        })
      } catch { throw orcaError('ORCA_RESPONSE_INCOMPLETE') }
    })
    if (response.status !== 200 || !response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      throw response.status === 200 ? orcaError('ORCA_RESPONSE_INCOMPLETE') : resourceError(response.status)
    }
    const id = response.headers.get('x-request-id')
    const headers = new Headers({ 'Content-Type': 'text/event-stream' })
    if (id && /^[a-zA-Z0-9._:-]{1,128}$/.test(id)) headers.set('X-Request-Id', id)
    return new Response(response.body, { headers })
  }
}
