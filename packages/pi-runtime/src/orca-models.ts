import { parseOrcaModelId, type OrcaModelPort, type OrcaRuntimeModel } from '@keiko/protocol'
import { getGatewayHttpError } from '@keiko/protocol/gateway'
import { hasApi, type Api, type Model, type SimpleStreamOptions, type TranscriptContext } from '@earendil-works/pi-ai'
import { streamSimple as responses } from '@earendil-works/pi-ai/api/openai-responses'
import { streamSimple as completions } from '@earendil-works/pi-ai/api/openai-completions'
import { streamSimple as messages } from '@earendil-works/pi-ai/api/anthropic-messages'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { PiModelCatalog, streamGoogleSimple, stripReasoningSummary, type PiModelResolver, type PiProviderDefinition } from './model-catalog.js'

/** 固定调用目录选定的原生协议。厂商 SDK 只做序列化和 SSE 解码，不持有真实 Token。 */
function nativeStream(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions) {
  if (hasApi(model, 'openai-responses')) return responses(model, context, {
    ...options,
    onPayload: async (payload, current) => {
      const patched = stripReasoningSummary(payload)
      return await options.onPayload?.(patched, current) ?? patched
    },
  })
  if (hasApi(model, 'openai-completions')) {
    // 套餐明确支持 off、Pi 又没有专属映射时，用 Chat Completions 的 none 显式关闭。
    const chatModel = model.reasoning && model.thinkingLevelMap?.off === undefined
      ? { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, off: 'none' } } : model
    return completions(chatModel, context, options)
  }
  if (hasApi(model, 'anthropic-messages')) return messages(model, context, options)
  if (hasApi(model, 'google-generative-ai')) return streamGoogleSimple(model, context, options)
  throw new Error('Unsupported Orca API')
}

/** 每个 Pi 轮次只允许 SDK 分发一次。忽略其 URL、Key、Cookie 和重试策略，所有请求由 Gateway 重新组装。 */
function orcaStream(port: OrcaModelPort, selected: OrcaRuntimeModel): NonNullable<PiProviderDefinition['streamSimple']> {
  return (model, context, options) => {
    const output = createAssistantMessageEventStream()
    let dispatched = false
    let failure = 'ORCA_RESPONSE_INCOMPLETE'
    const send: typeof fetch = async (input, init) => {
      if (dispatched) throw new Error('Request already dispatched')
      dispatched = true
      const request = new Request(input, init)
      const signal = options?.signal ? AbortSignal.any([request.signal, options.signal]) : request.signal
      const body = await request.text()
      signal.throwIfAborted()
      try {
        const response = await port.invoke(selected, body, signal)
        const id = response.headers.get('x-request-id')
        // 仅转交核账所需的非敏感响应头，Gemini SDK 本身不会回传原始 HTTP 响应。
        await options?.onResponse?.({ status: response.status, headers: id ? { 'x-request-id': id } : {} }, model)
        return response
      } catch (cause) {
        const code = (cause as { code?: string })?.code
        if (typeof code === 'string' && code.startsWith('ORCA_') && getGatewayHttpError(code).code !== 50001) failure = code
        throw new Error('Orca request failed')
      }
    }
    const stream = nativeStream(model, context, {
      ...options, apiKey: 'keiko-managed-provider', fetch: send, transport: 'sse',
      disableContinuation: true, maxRetries: 0, onResponse: undefined,
    })
    // 不允许厂商 SDK 将上游错误正文、未完成工具调用或协议诊断带入持久会话。
    void (async () => {
      for await (const event of stream) {
        if (event.type === 'error' || event.type === 'done') {
          const message = event.type === 'error' ? event.error : event.message
          const truncatedTool = message.content.some((part) => part.type === 'toolCall' &&
            (part.argumentsError || message.stopReason === 'length' || !selected.capabilities.includes('tools')))
          if (event.type === 'error' || truncatedTool) {
            const reason = message.stopReason === 'aborted' ? 'aborted' : 'error'
            const code = truncatedTool ? 'MODEL_INVALID_RESPONSE' : failure
            output.push({ type: 'error', reason, error: { ...message, stopReason: reason, diagnostics: undefined,
              content: message.content.filter((part) => part.type === 'text'), errorMessage: `${code}: ${getGatewayHttpError(code).message}` } })
            return
          }
        }
        output.push(event)
      }
    })().catch(() => {
      output.push({ type: 'error', reason: 'error', error: {
        role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        stopReason: 'error', errorMessage: 'ORCA_RESPONSE_INCOMPLETE: Orca 响应中断', timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } })
    })
    return output
  }
}

/** 单次只注册当前选中的套餐模型，同一套餐内的其它协议不会互相覆盖。后台消费者不装配此解析器。 */
export function withOrcaModels(base: PiModelResolver, agentDir: string, port: OrcaModelPort): PiModelResolver {
  const catalog = (id: string): PiModelResolver => {
    if (!port.owns(id)) return base
    const selected = port.lookup(id)
    const ref = parseOrcaModelId(id)
    if (!selected || !ref) return new PiModelCatalog(agentDir, () => [])
    const provider: PiProviderDefinition = {
      id: id.slice(0, id.indexOf('/')), name: `Orca · ${selected.packageName}`,
      api: selected.api === 'openai-chat-completions' ? 'openai-completions' : selected.api,
      baseUrl: selected.baseUrl, authorizationGeneration: selected.generation, streamSimple: orcaStream(port, selected),
      models: [{
        modelId: id, providerModelId: ref.modelId, name: selected.name,
        reasoning: selected.capabilities.includes('reasoning'), thinkingLevels: selected.thinkingLevels,
        thinkingMode: selected.thinkingMode, defaultThinkingLevel: selected.defaultThinkingLevel,
        input: selected.capabilities.includes('vision') ? ['text', 'image'] : ['text'],
        supportsTools: selected.capabilities.includes('tools'), contextWindow: selected.contextWindow,
        maxTokens: selected.maxOutputTokens,
      }],
    }
    return new PiModelCatalog(agentDir, () => [provider])
  }
  return {
    isOrcaModel: (id) => port.owns(id),
    hasModel: (id) => catalog(id).hasModel(id),
    getContextWindow: (id) => catalog(id).getContextWindow(id),
    supportsImageInput: (id) => catalog(id).supportsImageInput(id),
    getDefaultThinkingLevel: (id) => catalog(id).getDefaultThinkingLevel?.(id) ?? 'off',
    getModelConfigFingerprint: (id) => catalog(id).getModelConfigFingerprint(id),
    resolve: (id) => catalog(id).resolve(id),
  }
}
