import crypto from 'node:crypto'
import { NOOP_TELEMETRY, type TelemetryPort, type TelemetryCarrier } from '@keiko/protocol'
import { assertJsonValue, EXTENSION_HOST_LIMITS, EXTENSION_HOST_PROTOCOL,
  type ExtensionActivationIdentity, type ExtensionHostMessage, type ExtensionHostMethod, type ExtensionHostRequest, type ExtensionHostResponse, type ExtensionHostResponseChunk, type ExtensionHostRequestChunk, type JsonValue,
} from '@keiko/protocol/extension/host'

interface Pending {
  resolve(value: JsonValue): void
  reject(error: Error): void
  business: boolean
  chunked: boolean
  dispatched: boolean
  assembly?: { parts: Buffer[]; bytes: number; count: number; totalBytes: number; sha256: string }
}
interface Queued {
  frame: ExtensionHostMessage
  bytes: number
  control: boolean
  beforeSend?: () => void
  sent?: (error?: Error) => void
}
/** 反向业务端口：共用排队、额度与分块规则，按固定操作目录核验能力。 */
const GATEWAY_METHODS: readonly ExtensionHostMethod[] = ['extension.invoke']
/** 专用 JSON 通道：业务有界排队，控制消息独立预留容量；响应只确认物理处理已退出。 */
export class ExtensionIpcChannel {
  private readonly pending = new Map<string, Pending>()
  private readonly queue: Queued[] = []
  private activeSend?: Queued
  private sending = false
  private closed = false
  private queuedBytes = 0
  private assemblyBytes = 0
  private readonly cancelledRequests = new Map<string, number>()
  private readonly requestAssemblies = new Map<string, { assembly: NonNullable<Pending['assembly']>; timer: ReturnType<typeof setTimeout> }>()
  constructor(readonly hostId: string, private readonly send: (value: ExtensionHostMessage, done: (error?: Error | null) => void) => void,
    private readonly fault: (error: Error) => void, private readonly telemetry: TelemetryPort = NOOP_TELEMETRY, private readonly onObservedRequest?: (request: ExtensionHostRequest, outbound: boolean) => void) {}

  /** 分发前回调与发送同一同步阶段执行，用于先持久化写意图；未分发失败标为 dispatched=false。 */
  request(method: ExtensionHostMethod, params: JsonValue = null, scope?: ExtensionActivationIdentity, beforeSend?: () => void, deadline?: number, signal?: AbortSignal, requestId: string = crypto.randomUUID()): Promise<JsonValue> {
    const business = ['invoke', 'extension.activate', ...GATEWAY_METHODS].includes(method)
    const observed = ['extension.activate', 'extension.configure', 'invoke', ...GATEWAY_METHODS].includes(method)
    const span = observed ? this.telemetry.startSpan('keiko.extension.call', { scope: '@keiko/extension-runtime', kind: 'CLIENT',
      attributes: { 'keiko.extension.method': method, 'keiko.extension.request_id': requestId,
        ...(scope ? { 'keiko.extension.id': scope.extensionId, 'keiko.extension.activation_id': scope.activationId, 'keiko.extension.generation': scope.generation } : {}) } }) : undefined
    const context = span?.context()
    const observation: TelemetryCarrier | undefined = context ? { traceparent: `00-${context.traceId}-${context.spanId}-${context.traceFlags.toString(16).padStart(2, '0')}`,
      ...(context.traceState ? { tracestate: context.traceState } : {}) } : undefined
    const frame: ExtensionHostRequest = { protocol: EXTENSION_HOST_PROTOCOL, hostId: this.hostId, requestId, method, params,
      ...(scope ? { scope } : {}), ...(observation ? { observation } : {}), ...(deadline !== undefined ? { deadline } : {}) }
    let abort: (() => void) | undefined
    return new Promise<JsonValue>((resolve, reject) => {
      if (this.closed || [...this.pending.values()].filter((item) => item.business === business).length >= (business ? EXTENSION_HOST_LIMITS.requests : 8)) {
        reject(Object.assign(new Error('EXTENSION_HOST_BUSY'), { code: 'EXTENSION_HOST_BUSY', dispatched: false })); return
      }
      this.pending.set(requestId, { resolve, reject, business, chunked: GATEWAY_METHODS.includes(method), dispatched: false })
      try {
        const check = () => { if (signal?.aborted || deadline !== undefined && Date.now() >= deadline) throw Object.assign(new Error('EXTENSION_CALL_TIMEOUT'), { code: 'EXTENSION_CALL_TIMEOUT' }); beforeSend?.(); this.observe(frame, true) }
        const bytes = Buffer.from(JSON.stringify(frame))
        if (method === 'extension.invoke' && bytes.length > EXTENSION_HOST_LIMITS.responseChunkBytes) {
          const send = async () => {
            if (bytes.length > 16 * 1024 * 1024) throw Object.assign(new Error('MESSAGE_TOO_LARGE'), { code: 'MESSAGE_TOO_LARGE' })
            const count = Math.ceil(bytes.length / EXTENSION_HOST_LIMITS.responseChunkBytes), sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
            for (let index = 0; index < count; index++) {
              check()
              await new Promise<void>((done, fail) => this.post({ protocol: EXTENSION_HOST_PROTOCOL, hostId: this.hostId, requestId,
                event: 'request.chunk', index, count, totalBytes: bytes.length, sha256,
                content: bytes.subarray(index * EXTENSION_HOST_LIMITS.responseChunkBytes, (index + 1) * EXTENSION_HOST_LIMITS.responseChunkBytes).toString('base64') }, false, check,
                (error) => error ? fail(error) : done()))
            }
          }
          void send().catch((error) => { const dispatched = this.pending.get(requestId)?.dispatched ?? true; this.pending.delete(requestId); reject(Object.assign(error, { dispatched })); void this.request('cancel', { requestId }, scope).catch(() => undefined) })
        } else this.post(frame, !business, check)
        if (signal && business) {
          abort = () => { void this.request('cancel', { requestId }, scope).catch(() => undefined) }
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
        }
      }
      catch (error) { this.pending.delete(requestId); reject(Object.assign(error as Error, { dispatched: false })) }
    }).then((value) => { span?.end(); return value }, (error: unknown) => { span?.end('ERROR', (error as { code?: string })?.code); throw error })
      .finally(() => { if (signal && abort) signal.removeEventListener('abort', abort) })
  }

  /** 对端输入只接受当前通道身份、合法 JSON 和封闭包络；业务层继续核对活动身份及 Schema。 */
  receive(raw: unknown, assembled = false): ExtensionHostMessage | undefined {
    assertJsonValue(raw, assembled ? 16 * 1024 * 1024 : EXTENSION_HOST_LIMITS.frameBytes, EXTENSION_HOST_LIMITS.gatewayResponseDepth + 4)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw ipcError()
    const value = raw as unknown as ExtensionHostMessage
    if (value.protocol !== EXTENSION_HOST_PROTOCOL || value.hostId !== this.hostId) throw ipcError()
    if ('event' in value && value.event === 'request.chunk') return this.receiveRequestChunk(value)
    if ('method' in value) {
      if (assembled && value.method !== 'extension.invoke') throw ipcError()
      if (value.method === 'cancel') this.cancelRequest((value.params as { requestId?: string } | null)?.requestId ?? '')
      if (!['hello', 'extension.activate', 'extension.dispose', 'extension.configure', 'invoke', 'cancel', 'host.shutdown', 'ping', ...GATEWAY_METHODS].includes(value.method) || typeof value.requestId !== 'string' || !('params' in value) ||
        Object.keys(value).some((key) => !['protocol', 'hostId', 'requestId', 'method', 'scope', 'deadline', 'params', 'observation'].includes(key))) throw ipcError()
      if (value.observation !== undefined && !validCarrier(value.observation)) throw ipcError()
      if (value.method === 'extension.invoke' && (this.cancelledRequests.get(value.requestId) ?? 0) > Date.now()) {
        this.respondCancelled(value.requestId); return undefined
      }
      this.observe(value)
    } else if (value.event === 'telemetry') {
      if (Object.keys(value).some((key) => !['protocol', 'hostId', 'event', 'spans', 'diagnostic'].includes(key)) || !Array.isArray(value.spans) || value.spans.length > 256 || Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) throw ipcError()
      if (value.diagnostic !== undefined) {
        const diagnostic = value.diagnostic
        if (!diagnostic || typeof diagnostic !== 'object' || Object.keys(diagnostic).some((key) => !['reasonCode', 'droppedSpans', 'droppedActiveSpans'].includes(key)) ||
          !['TELEMETRY_QUEUE_FULL', 'TELEMETRY_SNAPSHOT_FAILED', 'TELEMETRY_EXPORT_FAILED', 'TELEMETRY_SPAN_FAILED'].includes(diagnostic.reasonCode) ||
          !Number.isSafeInteger(diagnostic.droppedSpans) || diagnostic.droppedSpans < 0 || !Number.isSafeInteger(diagnostic.droppedActiveSpans) || diagnostic.droppedActiveSpans < 0) throw ipcError()
      }
    } else if (value.event === 'response') {
      if (typeof value.requestId !== 'string' || typeof value.ok !== 'boolean' ||
        value.code !== undefined && typeof value.code !== 'string' || value.message !== undefined && typeof value.message !== 'string' ||
        value.status !== undefined && (!Number.isSafeInteger(value.status) || value.status < 100 || value.status > 599) ||
        value.outcome !== undefined && !['not-dispatched', 'known', 'unknown'].includes(value.outcome) ||
        value.operationId !== undefined && typeof value.operationId !== 'string' ||
        value.responseCode !== undefined && (!Number.isSafeInteger(value.responseCode) || value.responseCode <= 0) ||
        Object.keys(value).some((key) => !['protocol', 'hostId', 'requestId', 'event', 'ok', 'value', 'code', 'message', 'status', 'responseCode', 'data', 'outcome', 'operationId'].includes(key))) throw ipcError()
      const pending = this.pending.get(value.requestId)
      if (pending) {
        this.discardAssembly(pending)
        this.pending.delete(value.requestId)
        if (value.ok) pending.resolve(value.value ?? null)
        else pending.reject(Object.assign(new Error(value.message ?? value.code ?? 'EXTENSION_CALL_FAILED'), { code: value.code ?? 'EXTENSION_CALL_FAILED', dispatched: true,
          ...(value.status !== undefined ? { status: value.status } : {}), ...(value.responseCode !== undefined ? { responseCode: value.responseCode } : {}),
          ...(value.data !== undefined ? { data: value.data, details: value.data } : {}), ...(value.outcome ? { outcome: value.outcome } : {}), ...(value.operationId ? { operationId: value.operationId } : {}) }))
      }
    } else if (value.event === 'response.chunk') {
      this.receiveChunk(value)
    } else if (value.event !== 'log' || !['info', 'warn', 'error'].includes(value.level) || value.message !== '扩展诊断') throw ipcError()
    else if (value.fields !== undefined) { assertJsonValue(value.fields, 8192); if (value.fields === null || typeof value.fields !== 'object' || Array.isArray(value.fields)) throw ipcError() }
    return value
  }

  /** 身份关联提示只供宿主缓存；观察回调异常不得拒绝业务分发。 */
  private observe(request: ExtensionHostRequest, outbound = false): void {
    try { this.onObservedRequest?.(request, outbound) } catch { /* 旁路失败仅导致观察丢失。 */ }
  }

  post(frame: ExtensionHostMessage, control = false, beforeSend?: () => void, sent?: (error?: Error) => void): void {
    if (this.closed) throw ipcError()
    assertJsonValue(frame, EXTENSION_HOST_LIMITS.frameBytes, EXTENSION_HOST_LIMITS.gatewayResponseDepth + 4)
    const bytes = Buffer.byteLength(JSON.stringify(frame))
    const observation = 'event' in frame && frame.event === 'telemetry'
    if (observation && (bytes > 512 * 1024 || this.queue.some((item) => 'event' in item.frame && item.frame.event === 'telemetry'))) throw Object.assign(new Error('EXTENSION_HOST_BUSY'), { code: 'EXTENSION_HOST_BUSY' })
    if (this.queue.filter((item) => item.control === control).length >= (control ? 8 : EXTENSION_HOST_LIMITS.queueFrames) || this.queuedBytes + (this.activeSend?.bytes ?? 0) + bytes > EXTENSION_HOST_LIMITS.queueBytes - (control ? 0 : 64 * 1024)) throw Object.assign(new Error('EXTENSION_HOST_BUSY'), { code: 'EXTENSION_HOST_BUSY' })
    this.queue.push({ frame, bytes, control, beforeSend, sent }); this.queuedBytes += bytes
    this.flush()
  }
  private flush(): void {
    if (this.closed || this.sending || !this.queue.length) return
    const control = this.queue.findIndex((item) => item.control)
    const business = this.queue.findIndex((item) => !('event' in item.frame && item.frame.event === 'telemetry'))
    const index = control >= 0 ? control : business >= 0 ? business : 0
    const item = this.queue.splice(index, 1)[0]!
    this.queuedBytes -= item.bytes
    try { item.beforeSend?.() } catch (error) {
      if ('requestId' in item.frame) { const pending = this.pending.get(item.frame.requestId); this.pending.delete(item.frame.requestId); pending?.reject(Object.assign(error as Error, { dispatched: false })) }
      item.sent?.(error as Error)
      this.flush(); return
    }
    if ('requestId' in item.frame && ('method' in item.frame || 'event' in item.frame && item.frame.event === 'request.chunk' && item.frame.index === item.frame.count - 1)) {
      const pending = this.pending.get(item.frame.requestId)
      if (pending) pending.dispatched = true
    }
    this.sending = true; this.activeSend = item
    try { this.send(item.frame, (error) => {
      this.sending = false; this.activeSend = undefined
      item.sent?.(error ?? undefined)
      if (error) this.fault(error)
      else this.flush()
    }) } catch (error) { this.sending = false; this.activeSend = undefined; item.sent?.(error as Error); this.fault(error as Error) }
  }
  /** 只能在确认进程物理退出后调用；断连通知本身不释放在途引用。 */
  close(code = 'EXTENSION_HOST_EXITED'): void {
    this.closed = true
    const error = Object.assign(new Error(code), { code, dispatched: true })
    for (const pending of this.pending.values()) pending.reject(error)
    this.activeSend?.sent?.(error)
    for (const item of this.queue) item.sent?.(error)
    this.pending.clear(); this.queue.length = 0; this.queuedBytes = 0
    for (const id of this.requestAssemblies.keys()) this.discardRequest(id)
    this.assemblyBytes = 0; this.cancelledRequests.clear()
  }
  /** 业务端口大响应逐块发送并等待背压；其余调用仍遵守单帧限制，不截断业务 JSON。 */
  async respond(request: ExtensionHostRequest, value: JsonValue, code?: string, details: Pick<ExtensionHostResponse, 'message' | 'status' | 'responseCode' | 'data' | 'outcome' | 'operationId'> = {}): Promise<void> {
    const response: ExtensionHostResponse = { protocol: EXTENSION_HOST_PROTOCOL, hostId: this.hostId, requestId: request.requestId, event: 'response', ok: !code,
      ...(code ? { code, ...details } : { value }) }
    if (!code && GATEWAY_METHODS.includes(request.method)) {
      assertJsonValue(value, EXTENSION_HOST_LIMITS.gatewayResponseBytes, EXTENSION_HOST_LIMITS.gatewayResponseDepth)
      const bytes = Buffer.from(JSON.stringify(value))
      if (bytes.length > EXTENSION_HOST_LIMITS.responseChunkBytes) {
        const count = Math.ceil(bytes.length / EXTENSION_HOST_LIMITS.responseChunkBytes), sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
        for (let index = 0; index < count; index++) await this.postAndWait({ protocol: EXTENSION_HOST_PROTOCOL, hostId: this.hostId,
          requestId: request.requestId, event: 'response.chunk', index, count, totalBytes: bytes.length, sha256,
          content: bytes.subarray(index * EXTENSION_HOST_LIMITS.responseChunkBytes, (index + 1) * EXTENSION_HOST_LIMITS.responseChunkBytes).toString('base64') }, false)
        return
      }
    }
    await this.postAndWait(response, !['invoke', 'extension.activate', ...GATEWAY_METHODS].includes(request.method))
  }
  /** 观察只占用一个有界低优先级待发帧，失败由 Exporter 丢弃，不重试。 */
  postTelemetry(spans: import('@keiko/protocol').TelemetrySpan[]): Promise<void> {
    return this.postAndWait({ protocol: EXTENSION_HOST_PROTOCOL, hostId: this.hostId, event: 'telemetry', spans }, false)
  }
  private postAndWait(frame: ExtensionHostMessage, control: boolean): Promise<void> {
    return new Promise((resolve, reject) => this.post(frame, control, undefined, (error) => error ? reject(error) : resolve()))
  }
  private discardAssembly(pending: Pending): void {
    this.assemblyBytes -= pending.assembly?.bytes ?? 0
    pending.assembly = undefined
  }
  /** 只为反向业务请求重组，核对顺序、总量与摘要；完成之前不向扩展交付部分 JSON。 */
  private discardRequest(id: string): void {
    const entry = this.requestAssemblies.get(id)
    if (!entry) return
    clearTimeout(entry.timer); this.assemblyBytes -= entry.assembly.bytes; this.requestAssemblies.delete(id)
  }
  private respondCancelled(requestId: string): void {
    try { this.post({ protocol: EXTENSION_HOST_PROTOCOL, hostId: this.hostId, requestId, event: 'response', ok: false,
      code: 'CALL_CANCELLED', message: '请求在分发前取消', outcome: 'not-dispatched', operationId: requestId }, true) }
    catch { /* 通道已关闭时，由进程物理退出统一收口。 */ }
  }
  /** 取消可能先于排队分片到达；有界墓碑吸收迟到片，避免正常取消触发协议故障。 */
  private cancelRequest(id: string): void {
    if (!id) return
    const partial = this.requestAssemblies.has(id)
    this.discardRequest(id)
    if (partial) this.respondCancelled(id)
    const now = Date.now()
    for (const [key, until] of this.cancelledRequests) if (until <= now) this.cancelledRequests.delete(key)
    if (this.cancelledRequests.size >= 1024) this.cancelledRequests.delete(this.cancelledRequests.keys().next().value!)
    this.cancelledRequests.set(id, now + 60_000)
  }
  /** 分片只在完整字节、顺序和摘要匹配后分发，不完整的附件不会触发上传。 */
  private receiveRequestChunk(frame: ExtensionHostRequestChunk): ExtensionHostMessage | undefined {
    if (typeof frame.requestId !== 'string' || !Number.isSafeInteger(frame.index) || !Number.isSafeInteger(frame.count) ||
      !Number.isSafeInteger(frame.totalBytes) || frame.totalBytes < 1 || frame.totalBytes > 16 * 1024 * 1024 ||
      frame.count !== Math.ceil(frame.totalBytes / EXTENSION_HOST_LIMITS.responseChunkBytes) || frame.index < 0 || frame.index >= frame.count ||
      typeof frame.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(frame.sha256) || typeof frame.content !== 'string' ||
      frame.content.length > Math.ceil(EXTENSION_HOST_LIMITS.responseChunkBytes / 3) * 4 ||
      Object.keys(frame).some((key) => !['protocol', 'hostId', 'requestId', 'event', 'index', 'count', 'totalBytes', 'sha256', 'content'].includes(key))) throw ipcError()
    const cancelledUntil = this.cancelledRequests.get(frame.requestId)
    if (cancelledUntil !== undefined && cancelledUntil > Date.now()) { if (frame.index === frame.count - 1) this.respondCancelled(frame.requestId); return undefined }
    this.cancelledRequests.delete(frame.requestId)
    if (!this.requestAssemblies.has(frame.requestId)) {
      if (frame.index !== 0 || this.requestAssemblies.size >= EXTENSION_HOST_LIMITS.requests) throw ipcError()
      const timer = setTimeout(() => this.cancelRequest(frame.requestId), 30_000); timer.unref()
      this.requestAssemblies.set(frame.requestId, { timer, assembly: { parts: [], bytes: 0, count: frame.count, totalBytes: frame.totalBytes, sha256: frame.sha256 } })
    }
    const assembly = this.requestAssemblies.get(frame.requestId)!.assembly, bytes = Buffer.from(frame.content, 'base64')
    if (frame.index !== assembly.parts.length || frame.count !== assembly.count || frame.totalBytes !== assembly.totalBytes || frame.sha256 !== assembly.sha256 ||
      bytes.toString('base64') !== frame.content || bytes.length !== Math.min(EXTENSION_HOST_LIMITS.responseChunkBytes, frame.totalBytes - frame.index * EXTENSION_HOST_LIMITS.responseChunkBytes) ||
      this.assemblyBytes + bytes.length > EXTENSION_HOST_LIMITS.responseAssemblyBytes) throw ipcError()
    assembly.parts.push(bytes); assembly.bytes += bytes.length; this.assemblyBytes += bytes.length
    if (assembly.parts.length < assembly.count) return undefined
    const complete = Buffer.concat(assembly.parts)
    this.discardRequest(frame.requestId)
    if (complete.length !== assembly.totalBytes || crypto.createHash('sha256').update(complete).digest('hex') !== assembly.sha256) throw ipcError()
    const request = this.receive(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(complete)), true)
    if (!request || !('method' in request) || request.requestId !== frame.requestId) throw ipcError()
    return request
  }
  private receiveChunk(frame: ExtensionHostResponseChunk): void {
    if (typeof frame.requestId !== 'string' || !Number.isSafeInteger(frame.index) || !Number.isSafeInteger(frame.count) ||
      !Number.isSafeInteger(frame.totalBytes) || frame.totalBytes < 1 || frame.totalBytes > EXTENSION_HOST_LIMITS.gatewayResponseBytes ||
      frame.count !== Math.ceil(frame.totalBytes / EXTENSION_HOST_LIMITS.responseChunkBytes) || frame.index < 0 || frame.index >= frame.count ||
      typeof frame.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(frame.sha256) || typeof frame.content !== 'string' ||
      frame.content.length > Math.ceil(EXTENSION_HOST_LIMITS.responseChunkBytes / 3) * 4 ||
      Object.keys(frame).some((key) => !['protocol', 'hostId', 'requestId', 'event', 'index', 'count', 'totalBytes', 'sha256', 'content'].includes(key))) throw ipcError()
    const pending = this.pending.get(frame.requestId)
    if (!pending) return
    if (!pending.chunked) throw ipcError()
    if (!pending.assembly) {
      if (frame.index !== 0) throw ipcError()
      pending.assembly = { parts: [], bytes: 0, count: frame.count, totalBytes: frame.totalBytes, sha256: frame.sha256 }
    }
    const assembly = pending.assembly, bytes = Buffer.from(frame.content, 'base64')
    if (frame.index !== assembly.parts.length || frame.count !== assembly.count || frame.totalBytes !== assembly.totalBytes || frame.sha256 !== assembly.sha256 ||
      bytes.toString('base64') !== frame.content || bytes.length !== Math.min(EXTENSION_HOST_LIMITS.responseChunkBytes, frame.totalBytes - frame.index * EXTENSION_HOST_LIMITS.responseChunkBytes) ||
      this.assemblyBytes + bytes.length > EXTENSION_HOST_LIMITS.responseAssemblyBytes) throw ipcError()
    assembly.parts.push(bytes); assembly.bytes += bytes.length; this.assemblyBytes += bytes.length
    if (assembly.parts.length !== assembly.count) return
    const complete = Buffer.concat(assembly.parts)
    this.discardAssembly(pending)
    if (complete.length !== assembly.totalBytes || crypto.createHash('sha256').update(complete).digest('hex') !== assembly.sha256) throw ipcError()
    const output: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(complete))
    assertJsonValue(output, EXTENSION_HOST_LIMITS.gatewayResponseBytes, EXTENSION_HOST_LIMITS.gatewayResponseDepth)
    this.pending.delete(frame.requestId); pending.resolve(output)
  }
}
function ipcError(): Error { return Object.assign(new Error('EXTENSION_HOST_PROTOCOL_MISMATCH'), { code: 'EXTENSION_HOST_PROTOCOL_MISMATCH' }) }

/** 超时只结束逻辑等待，不代表物理调用已经退出。 */
export async function extensionBounded<T>(work: Promise<T>, ms: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), Math.max(0, ms)) })]) }
  finally { if (timer) clearTimeout(timer) }
}

/** 仅解释当前版本 Trace Context；不信任采样标志作为执行授权。 */
function validCarrier(value: unknown): value is TelemetryCarrier {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as TelemetryCarrier
  const match = typeof item.traceparent === 'string' && /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/.exec(item.traceparent)
  return Boolean(match && !/^0+$/.test(match[1]!) && !/^0+$/.test(match[2]!) &&
    (item.tracestate === undefined || typeof item.tracestate === 'string' && item.tracestate.length <= 512 && !/[\r\n]/.test(item.tracestate)) &&
    Object.keys(item).every((key) => key === 'traceparent' || key === 'tracestate'))
}
