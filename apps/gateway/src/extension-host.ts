import { AsyncLocalStorage } from 'node:async_hooks'
import { EXTENSION_OPERATIONS, KeikoError, isKeikoError, type ExtensionOperationPort, type ExtensionOperationRequest, type ExtensionOperationId, type ExtensionOperationArguments, type ExtensionOperationResult } from '@keiko/protocol/extension/host'
import { CHAT_ATTACHMENT_LIMITS, NOOP_TELEMETRY, type TelemetryPort } from '@keiko/protocol'
import { TelemetryObserver } from './infrastructure/telemetry/observer.js'
import { IpcSpanExporter } from './infrastructure/telemetry/ipc-exporter.js'
import { carrierContext } from './infrastructure/telemetry/snapshot.js'
import { ExtensionRuntime, ExtensionIpcChannel, extensionBounded } from '@keiko/extension-runtime'
import { extensionGatewayCallBudget, EXTENSION_HOST_LIMITS, EXTENSION_HOST_PROTOCOL, assertJsonValue,
  type ExtensionActivationIdentity, type ExtensionHostRequest, type ExtensionHostInvocation, type ExtensionHostCandidate, type JsonValue, type ExtensionLogger,
} from '@keiko/protocol/extension/host'
import { readKeikoVersion } from './infrastructure/keiko-version.js'
import { describeLogError, redactSensitiveText } from './infrastructure/file-logger.js'

/** 源码和 SEA 共用的内部入口；握手完成前不导入扩展，也不装配任何 Gateway 服务。 */
export function runExtensionHost(hostId: string): void {
  if (!/^[\da-f-]{36}$/i.test(hostId) || !process.send || !process.connected) { process.exitCode = 1; return }
  let ready = false, closing = false
  const controllers = new Map<string, AbortController>()
  const tasks = new Set<Promise<void>>()
  /** 反向业务请求继承命令或工具调用身份；权限由父进程的在途记录决定。 */
  const activeCall = new AsyncLocalStorage<{ callId: string; signal: AbortSignal }>()
  let observer: TelemetryObserver | undefined
  let lastTelemetryDiagnosticAt = 0
  const telemetry: TelemetryPort = {
    startSpan: (name, options) => (observer ?? NOOP_TELEMETRY).startSpan(name, options),
    currentContext: () => observer?.currentContext(),
    withContext: (context, operation) => (observer ?? NOOP_TELEMETRY).withContext(context, operation),
  }
  const channel = new ExtensionIpcChannel(hostId, (frame, done) => { process.send!(frame, undefined, undefined, done) }, () => { process.exit(1) }, telemetry)
  let logWindow = Date.now(), logCount = 0
  // 固定传输消息与字段白名单；作者诊断消息脱敏并限长，不转发任意字段、业务正文或认证头。
  const logger = (scope: ExtensionActivationIdentity): ExtensionLogger => {
    const log = (level: 'info' | 'warn' | 'error') => (message: string, fields?: Record<string, JsonValue>) => {
      if (Date.now() - logWindow >= 1000) { logWindow = Date.now(); logCount = 0 }
      if (++logCount > 20) return
      const safe: Record<string, JsonValue> = {}
      const add = (name: string, value: JsonValue) => {
        safe[name] = value
        if (Buffer.byteLength(JSON.stringify(safe), 'utf8') > 8192) delete safe[name]
      }
      if (typeof message === 'string') add('logMessage', redactSensitiveText(message).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 512))
      const connectionDiagnostic = typeof fields?.diagnostic === 'string' && /(?:^|_)connection_(?:closed|failed)$/.test(fields.diagnostic)
      for (const name of ['diagnostic', 'requestId', 'type', 'stage', 'code', 'hostCode', 'status', 'responseCode', 'reason', 'message', 'closeSource', 'X-System-Id', 'responseChunking', 'responseChunkBytes', 'totalBytes', 'chunkCount', 'chunkBytes', 'attempt', 'delayMs', 'runId', 'sessionId']) {
        if ((name === 'reason' || name === 'message') && !connectionDiagnostic) continue
        const value = fields?.[name]
        if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) ||
          typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)) {
          add(name, typeof value === 'string' && (name === 'reason' || name === 'message') ? redactSensitiveText(value).slice(0, 256) : value)
        }
      }
      try { channel.post({ protocol: EXTENSION_HOST_PROTOCOL, hostId, event: 'log', scope, level, message: '扩展诊断', fields: safe }) } catch { /* 日志满时丢弃，不阻塞控制消息。 */ }
    }
    return { info: log('info'), warn: log('warn'), error: log('error') }
  }
  /** 实例闭包固定调用归属；公开参数不携带 activationId 或管理 Token。 */
  const operations = (scope: ExtensionActivationIdentity, lifetime: AbortSignal): ExtensionOperationPort => {
    const invoke = async <K extends ExtensionOperationId>(operation: K, args: ExtensionOperationArguments<K>, options?: { signal?: AbortSignal }): Promise<ExtensionOperationResult<K>> => {
      const definition = EXTENSION_OPERATIONS[operation]
      const operationId = crypto.randomUUID()
      const controller = new AbortController()
      const origin = activeCall.getStore()
      const signal = AbortSignal.any([lifetime, controller.signal, ...(origin ? [origin.signal] : []), ...(options?.signal ? [options.signal] : [])])
      if (signal.aborted) throw new KeikoError({ code: 'CALL_CANCELLED', message: '调用已取消', outcome: 'not-dispatched' })
      const callOptions = args[definition.arguments] as { idempotencyKey?: string } | undefined
      const wireArgs = args.slice(0, definition.arguments)
      if (definition.binary === 'input') {
        const value = wireArgs[1] as { bytes?: Uint8Array; mimeType?: string; fileName?: string }
        if (!(value?.bytes instanceof Uint8Array) || value.bytes.byteLength > CHAT_ATTACHMENT_LIMITS.maxFileBytes) throw new KeikoError({ code: 'ATTACHMENT_TOO_LARGE', message: '附件二进制无效或超限', outcome: 'not-dispatched' })
        wireArgs[1] = { ...value, bytes: Buffer.from(value.bytes).toString('base64') }
      }
      const originCallId = origin?.callId
      const input: ExtensionOperationRequest = { operation, args: wireArgs as JsonValue[],
        ...(callOptions?.idempotencyKey ? { idempotencyKey: callOptions.idempotencyKey } : {}),
        ...(originCallId ? { originCallId } : {}) }
      try { assertJsonValue(input, definition.binary === 'input' ? 16 * 1024 * 1024 : EXTENSION_HOST_LIMITS.gatewayRequestBytes, 128) }
      catch (cause) { throw new KeikoError({ code: (cause as { code?: string }).code === 'EXTENSION_PAYLOAD_TOO_LARGE' ? 'MESSAGE_TOO_LARGE' : 'INVALID_ARGUMENTS',
        message: '请求必须是预算内的有效 JSON', outcome: 'not-dispatched', operationId }) }
      const budget = extensionGatewayCallBudget('extension.invoke', input)
      const timer = setTimeout(() => controller.abort('timeout'), budget)
      let abort: (() => void) | undefined
      try {
        const work = channel.request('extension.invoke', input as unknown as JsonValue, scope, undefined, Date.now() + budget, signal, operationId)
        const result = await Promise.race([work, new Promise<never>((_resolve, reject) => {
          abort = () => reject(new KeikoError({ code: definition.effect === 'read' ? controller.signal.aborted ? 'CALL_TIMEOUT' : 'CALL_CANCELLED' : 'OPERATION_OUTCOME_UNKNOWN', operationId,
            message: '调用等待已结束，请核对业务事实', outcome: definition.effect === 'read' ? 'known' : 'unknown' }))
          signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
        })])
        if (definition.binary === 'output') {
          const content = result as { bytes: string; mimeType: string; fileName?: string }
          return { ...content, bytes: new Uint8Array(Buffer.from(content.bytes, 'base64')) } as ExtensionOperationResult<K>
        }
        return result as ExtensionOperationResult<K>
      } catch (cause) {
        if (isKeikoError(cause)) throw new KeikoError({ code: cause.code, message: cause.message, outcome: cause.outcome, operationId: cause.operationId ?? operationId, ...(cause.details !== undefined ? { details: cause.details } : {}) })
        const failure = cause as { code?: string; dispatched?: boolean; message?: string; data?: JsonValue }
        throw new KeikoError({ code: failure.dispatched !== false && definition.effect === 'write' ? 'OPERATION_OUTCOME_UNKNOWN' : failure.code ?? 'INTERNAL_ERROR', operationId, message: failure.message ?? '宿主调用失败',
          outcome: failure.dispatched === false ? 'not-dispatched' : definition.effect === 'read' ? 'known' : 'unknown',
          ...(failure.data !== undefined ? { details: failure.data } : {}) })
      } finally { clearTimeout(timer); if (abort) signal.removeEventListener('abort', abort) }
    }
    return { invoke,
      watchRun: (runId, input, options) => ({ async *[Symbol.asyncIterator]() {
        let after = input.after ?? 0
        for (;;) {
          const page = await invoke('runs.listEvents', [runId, { after }], options)
          for (const event of page.events) { after = event.seq; yield event }
          if (page.done) return
          if (!page.events.length) await pause(options?.signal, lifetime)
        }
      } }),
      watchInputs: (sessionId, options) => ({ async *[Symbol.asyncIterator]() {
        let fingerprint = ''
        for (;;) {
          const snapshot = await invoke('sessions.inputs.get', [sessionId], options)
          const current = JSON.stringify(snapshot)
          if (current !== fingerprint) { fingerprint = current; yield snapshot }
          await pause(options?.signal, lifetime)
        }
      } }),
    }
  }
  const runtime = new ExtensionRuntime(readKeikoVersion(), logger, operations)
  const handshakeTimer = setTimeout(() => process.exit(1), EXTENSION_HOST_LIMITS.handshakeMs * 3)
  const shutdown = () => {
    if (closing) return
    closing = true
    for (const controller of controllers.values()) controller.abort('shutdown')
    void extensionBounded((async () => { await Promise.allSettled([runtime.close(), ...tasks]); await observer?.close() })(), EXTENSION_HOST_LIMITS.disposalMs, 'EXTENSION_DISPOSAL_TIMEOUT')
      .finally(() => process.exit(0)).catch(() => undefined)
  }
  const dispatch = async (request: ExtensionHostRequest): Promise<JsonValue> => {
    if (request.method === 'hello') {
      const params = request.params as { keikoVersion?: string; telemetryEnabled?: boolean }
      if (ready || params?.keikoVersion !== readKeikoVersion()) throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
      if (typeof params.telemetryEnabled !== 'boolean') throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
      observer = new TelemetryObserver({ enabled: params.telemetryEnabled, version: readKeikoVersion(), serviceName: 'keiko-extension-host',
        instanceId: hostId, exporter: new IpcSpanExporter(channel), diagnostic: (reasonCode) => {
          if (Date.now() - lastTelemetryDiagnosticAt < 10_000) return
          lastTelemetryDiagnosticAt = Date.now()
          try { channel.post({ protocol: EXTENSION_HOST_PROTOCOL, hostId, event: 'telemetry', spans: [], diagnostic: {
            reasonCode, droppedSpans: observer?.processor.dropped ?? 0, droppedActiveSpans: observer?.processor.droppedActive ?? 0 } }) }
          catch { /* 诊断仍服从低优先级背压，不抢占业务与控制容量。 */ }
        } })
      ready = true; clearTimeout(handshakeTimer)
      return { keikoVersion: readKeikoVersion(), pid: process.pid }
    }
    if (!ready || closing) throw new KeikoError({ code: 'EXTENSION_UNAVAILABLE', message: '扩展宿主不可用', outcome: 'not-dispatched' })
    if (request.method === 'ping') return null
    if (request.method === 'cancel') { controllers.get((request.params as { requestId?: string })?.requestId ?? '')?.abort('cancelled'); return null }
    if (request.method === 'host.shutdown') { shutdown(); return null }
    if (!request.scope || typeof request.scope.extensionId !== 'string' || typeof request.scope.activationId !== 'string' || !Number.isSafeInteger(request.scope.generation)) throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
    const scope = request.scope
    const controller = new AbortController()
    controllers.set(request.requestId, controller)
    let timer: ReturnType<typeof setTimeout> | undefined
    if (request.deadline !== undefined) {
      if (!Number.isFinite(request.deadline)) throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
      if (request.deadline <= Date.now()) controller.abort('timeout')
      else timer = setTimeout(() => controller.abort('timeout'), Math.min(2147483647, request.deadline - Date.now()))
    }
    const span = telemetry.startSpan('keiko.extension.call', { scope: 'keiko.extension-host', kind: 'SERVER',
      parent: carrierContext(request.observation) ?? null,
      attributes: { 'keiko.extension.id': scope.extensionId, 'keiko.extension.activation_id': scope.activationId,
        'keiko.extension.generation': scope.generation, 'keiko.extension.method': request.method, 'keiko.extension.request_id': request.requestId } })
    return span.run(async () => {
    try {
      if (request.method === 'extension.activate') return await runtime.activate(request.params as unknown as ExtensionHostCandidate, scope, controller.signal)
      if (request.method === 'extension.dispose') {
        await runtime.disposeActivation(scope)
        return null
      }
      if (request.method === 'extension.configure') {
        const params = request.params as unknown as { candidate: ExtensionHostCandidate; input: Record<string, JsonValue> }
        if (params.candidate.package.name !== scope.extensionId) throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
        return await runtime.configure(params.candidate, params.input, controller.signal)
      }
      const params = request.params as ExtensionHostInvocation
      if (!params || !['commands', 'tools'].includes(params.kind) || typeof params.localId !== 'string' || !params.callId ||
        typeof params.callId !== 'string' || (params.kind === 'tools' && [params.agentId, params.sessionId, params.runId, params.toolCallId]
          .some((id) => typeof id !== 'string' || !id))) throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
      return await activeCall.run({ callId: params.callId, signal: controller.signal }, () => runtime.invoke(scope, params, controller.signal))
    } catch (cause) { span.end('ERROR', (cause as { code?: string })?.code ?? 'EXTENSION_CALL_FAILED'); throw cause }
    finally { span.end(); if (timer) clearTimeout(timer); controllers.delete(request.requestId) }
    })
  }
  process.on('message', (raw: unknown) => {
    try {
      const request = channel.receive(raw)
      if (!request) return
      if (!('method' in request)) {
        if (request.event === 'response' || request.event === 'response.chunk') return
        throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
      }
      if (request.method === 'extension.invoke') throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
      if (controllers.has(request.requestId)) throw error('EXTENSION_HOST_PROTOCOL_MISMATCH')
      if (controllers.size >= EXTENSION_HOST_LIMITS.requests && ['invoke', 'extension.activate', 'extension.configure'].includes(request.method)) {
        void channel.respond(request, null, 'EXTENSION_HOST_BUSY', { message: '扩展宿主请求容量已满', outcome: 'not-dispatched' }).catch(() => process.exit(1))
        return
      }
      const task = dispatch(request).then((value) => { assertJsonValue(value); return channel.respond(request, value) }, (cause: unknown) => {
        // 生命周期异常在转换为公开错误前记录；控制帧保持原错误协议，不向客户端交付异常栈。
        if (request.scope && request.method === 'extension.activate') {
          try {
            channel.post({ protocol: EXTENSION_HOST_PROTOCOL, hostId, event: 'log', scope: request.scope, level: 'error', message: '扩展诊断',
              fields: { diagnostic: 'extension.activation.failed', requestId: request.requestId,
                error: JSON.stringify(describeLogError(cause)).slice(0, 1024) } })
          } catch { /* 诊断仍受日志帧预算限制，不能覆盖原业务错误。 */ }
        }
        if (isKeikoError(cause)) return channel.respond(request, null, cause.code, { message: cause.message, outcome: cause.outcome,
          ...(cause.operationId ? { operationId: cause.operationId } : {}), ...(cause.details !== undefined ? { data: cause.details } : {}) })
        const code = (cause as { code?: string }).code
        return channel.respond(request, null, code && ['EXTENSION_ACTIVATION_STALE', 'EXTENSION_ACTIVATION_FAILED', 'EXTENSION_REGISTRATION_INVALID', 'EXTENSION_CALL_INPUT_INVALID', 'EXTENSION_CALL_RESULT_INVALID', 'EXTENSION_CALL_TIMEOUT', 'EXTENSION_METHOD_NOT_FOUND', 'EXTENSION_HOST_PROTOCOL_MISMATCH'].includes(code) ? code : 'EXTENSION_CALL_FAILED')
      }).finally(() => tasks.delete(task))
      tasks.add(task); void task.catch(() => process.exit(1))
    } catch { process.exit(1) }
  })
  process.on('disconnect', shutdown)
  process.on('SIGTERM', shutdown)
}

function error(code: string): Error { return Object.assign(new Error(code), { code }) }

/** 有界轮询只观察事实，不重放业务；取消立即唤醒并释放计时器。 */
function pause(signal: AbortSignal | undefined, lifetime: AbortSignal): Promise<void> {
  const combined = AbortSignal.any([lifetime, ...(signal ? [signal] : [])])
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); combined.removeEventListener('abort', abort); reject(new KeikoError({ code: 'CALL_CANCELLED', message: '订阅已关闭', outcome: 'known' })) }
    const timer = setTimeout(() => { combined.removeEventListener('abort', abort); resolve() }, 250)
    combined.addEventListener('abort', abort, { once: true }); if (combined.aborted) abort()
  })
}
