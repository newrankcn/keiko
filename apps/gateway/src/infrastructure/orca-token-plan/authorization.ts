import { randomBytes } from 'node:crypto'
import { keikoFetch } from '@keiko/protocol/http'
import type { OrcaStatus } from '@keiko/protocol/gateway'
import { ORCA, orcaError } from './config.js'
import { type OrcaCredentials, validToken, type Grant, type Revocation } from './credentials.js'

/** 切换账号时只把旧授权的撤销凭据留在重试队列。 */
function retire(grant: Grant): Revocation {
  return {
    generation: grant.generation, clientId: grant.clientId, token: grant.refresh ?? grant.access,
    hint: grant.refresh ? 'refresh_token' : 'access_token', attempts: 0, retryAt: 0,
  }
}

/** 按同一实例串行提交换码、续期及断开。锁不覆盖目录请求或流式回答。 */
export class OrcaAuthorization {
  private tail = Promise.resolve()
  private timer?: NodeJS.Timeout
  private revoking?: Promise<void>
  private readonly stopped = new AbortController()

  constructor(private readonly store: OrcaCredentials, private readonly request: typeof fetch = keikoFetch) {}

  /** ready 后恢复未完成的撤销，不在构造或离线管理期间发起请求。 */
  start(): void {
    try { this.schedule() } catch { /* 私有文件异常留给管理视图报告。 */ }
  }

  async close(): Promise<void> {
    this.stopped.abort()
    clearTimeout(this.timer)
    await Promise.allSettled([this.tail, this.revoking])
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.tail.then(() => {
      if (this.stopped.signal.aborted) throw orcaError('ORCA_REQUEST_FAILED')
      return fn()
    })
    this.tail = work.then(() => undefined, () => undefined)
    return work
  }

  /** 正在刷新时原代次仍可排队，重启后遗留的 unsafe 标记则只能重新授权。 */
  private refreshing?: string
  get generation(): string | undefined {
    const grant = this.store.read().active
    if (!grant || grant.clientId !== ORCA.clientId || (grant.unsafe && grant.generation !== this.refreshing) ||
        (!grant.refresh && grant.expiresAt <= Date.now()) || !ORCA.scopes.every((scope) => grant.scopes.includes(scope))) return undefined
    return grant.generation
  }

  /** 只向目录层开放当前授权的脱敏缓存，不暴露凭据读写接口。 */
  readCatalog(generation: string): unknown {
    return this.generation === generation ? this.store.readCatalog(generation) : undefined
  }

  saveCatalog(generation: string, catalog: unknown): void {
    if (this.generation !== generation) throw orcaError('ORCA_MODEL_UNAVAILABLE')
    try { this.store.saveCatalog(generation, catalog) } catch (error) {
      this.store.clearCatalog()
      throw error
    }
  }

  summary(): Pick<OrcaStatus, 'authorization' | 'pendingRevocations'> {
    const { active, pending } = this.store.read()
    return { authorization: this.generation ? 'authorized' : active ? 'reauthorize' : 'disconnected', pendingRevocations: pending.length }
  }

  /** 公开客户端的所有认证请求一律只交表单，不跟随重定向，不接受外部 URL。 */
  private post(endpoint: 'token' | 'revoke', fields: Record<string, string>): Promise<Response> {
    return this.request(`${ORCA.issuer}/oauth2/${endpoint}`, {
      method: 'POST', body: new URLSearchParams(fields), redirect: 'error', credentials: 'omit',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.any([this.stopped.signal, AbortSignal.timeout(15_000)]),
    })
  }

  private async token(fields: Record<string, string>, generation: string): Promise<Grant> {
    const started = Date.now()
    try {
      const response = await this.post('token', { ...fields, client_id: ORCA.clientId })
      if (response.status !== 200) {
        await response.body?.cancel()
        throw new Error()
      }
      const payload = await response.json()
      const expiresAt = started + payload.expires_in * 1000
      const received = Date.now()
      if (!validToken(payload.access_token) || payload.token_type !== 'Bearer' || typeof payload.scope !== 'string' ||
          !Number.isSafeInteger(payload.expires_in) || !Number.isSafeInteger(expiresAt) || expiresAt <= received ||
          (payload.refresh_token !== undefined && !validToken(payload.refresh_token)) ||
          (fields.refresh_token && (!payload.refresh_token || payload.refresh_token === fields.refresh_token))) throw new Error()
      return {
        access: payload.access_token, refresh: payload.refresh_token, expiresAt,
        // 只在下次实际请求时提前续期，避免短期 Token 一签发就进入续期窗口。
        refreshAt: expiresAt - Math.min(30_000, Math.floor((expiresAt - received) / 10)),
        clientId: ORCA.clientId, generation, scopes: payload.scope.split(' '),
      }
    } catch { throw orcaError(fields.refresh_token ? 'ORCA_AUTH_REQUIRED' : 'ORCA_AUTH_FAILED') }
  }

  /** 新凭据验证前不触碰原授权；过期或被取消的迟到结果只能撤销。 */
  exchange(code: string, verifier: string, current: () => boolean): Promise<void> {
    return this.serialize(async () => {
      if (!current()) throw orcaError('ORCA_FLOW_INVALID')
      const grant = await this.token({ grant_type: 'authorization_code', code, code_verifier: verifier }, randomBytes(16).toString('hex'))
      const state = this.store.read()
      if (!current() || !ORCA.scopes.every((scope) => grant.scopes.includes(scope))) {
        this.store.save({ ...state, pending: [...state.pending, retire(grant)] })
        this.schedule()
        throw orcaError('ORCA_AUTH_FAILED')
      }
      this.replace(grant)
    })
  }

  disconnect(): Promise<void> {
    return this.serialize(async () => { this.replace(undefined) })
  }

  private replace(next: Grant | undefined): void {
    const { active, pending } = this.store.read()
    this.store.save({ active: next, pending: active ? [...pending, retire(active)] : pending })
    this.store.clearCatalog()
    this.schedule()
  }

  /** 迟到的 401 若指向已轮换的 access token，直接复用新对而不再次轮换。 */
  private access(generation: string, scope: typeof ORCA.scopes[number], rejected?: string): Promise<string> {
    return this.serialize(async () => {
      const grant = this.store.read().active
      if (!grant || this.generation !== generation) throw orcaError(this.generation ? 'ORCA_MODEL_UNAVAILABLE' : 'ORCA_AUTH_REQUIRED')
      if (!grant.scopes.includes(scope)) throw orcaError('ORCA_PERMISSION_DENIED')
      const needsRefresh = grant.refresh && Date.now() >= (grant.refreshAt ?? grant.expiresAt)
      if (grant.access !== rejected && !needsRefresh) return grant.access
      this.refreshing = generation
      try {
        this.store.save({ ...this.store.read(), active: { ...grant, unsafe: true } })
        if (!grant.refresh) throw orcaError('ORCA_AUTH_REQUIRED')
        const rotated = await this.token({ grant_type: 'refresh_token', refresh_token: grant.refresh }, generation)
        this.store.save({ ...this.store.read(), active: rotated })
        if (!ORCA.scopes.every((required) => rotated.scopes.includes(required))) throw orcaError('ORCA_PERMISSION_DENIED')
        return rotated.access
      } finally { this.refreshing = undefined }
    })
  }

  /** 只允许流前明确 401 后重发同一请求一次；传输失败、非 401 或断流都不重发。 */
  async resource(generation: string, scope: typeof ORCA.scopes[number], send: (access: string) => Promise<Response>): Promise<Response> {
    let rejected: string | undefined
    for (;;) {
      const access = await this.access(generation, scope, rejected)
      if (this.generation !== generation || this.stopped.signal.aborted) throw orcaError('ORCA_MODEL_UNAVAILABLE')
      const response = await send(access)
      if (response.status !== 401) return response
      await response.body?.cancel()
      if (rejected !== undefined) {
        await this.serialize(async () => {
          const state = this.store.read()
          if (state.active?.generation === generation && state.active.access === access) {
            this.store.save({ ...state, active: { ...state.active, unsafe: true } })
          }
        })
        throw orcaError('ORCA_AUTH_REQUIRED')
      }
      rejected = access
    }
  }

  /** 远端撤销独立于新授权，HTTP 200（含已失效）才移除。持久化时间使退避跨重启生效。 */
  private schedule(): void {
    clearTimeout(this.timer)
    if (this.stopped.signal.aborted || this.revoking) return
    const next = this.store.read().pending.reduce<Revocation | undefined>((first, item) =>
      !first || item.retryAt < first.retryAt ? item : first, undefined)
    if (!next) return
    this.timer = setTimeout(() => {
      this.revoking = this.revoke(next).then(() => {
        this.revoking = undefined
        this.schedule()
      }).catch(() => { this.revoking = undefined })
    }, Math.max(0, Math.min(2_147_483_647, next.retryAt - Date.now())))
    this.timer.unref()
  }

  private async revoke(item: Revocation): Promise<void> {
    let done = false
    let delay = Math.min(3_600_000, 5000 * 2 ** Math.min(item.attempts, 10))
    try {
      const response = await this.post('revoke', { client_id: item.clientId, token: item.token, token_type_hint: item.hint })
      done = response.status === 200
      const retry = response.headers.get('retry-after')
      if (retry) {
        const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
        if (Number.isFinite(ms)) delay = Math.max(delay, Math.min(ms, 2_147_483_647))
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 429) delay = 86_400_000
      await response.body?.cancel()
    } catch { /* 保留原凭据，不向外暴露网络错误。 */ }
    if (this.stopped.signal.aborted) return
    const state = this.store.read()
    const pending = state.pending.filter((other) => other.generation !== item.generation)
    if (!done) pending.push({ ...item, attempts: item.attempts + 1, retryAt: Date.now() + delay })
    this.store.save({ ...state, pending })
  }
}
