import { hasApi, getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai'
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'
import { isValidMaxOutputTokens } from '@keiko/protocol'
import type { ModelCapability, ModelThinkingDefaults, ModelProviderApi } from '@keiko/protocol/gateway'

const catalog = getBuiltinProviders().flatMap<Model<Api>>((provider) => getBuiltinModels(provider))

/** 仅从 Pi 内置目录匹配相同协议和模型 ID，不访问网络或凭据。 */
export function findPiThinkingModel(api: string, modelId: string, baseUrl: string): Model<Api> | undefined {
  const nativeApi = api === 'openai-chat-completions' ? 'openai-completions' : api
  const name = modelId.split('/').at(-1)
  if (!name) return undefined
  const candidates = catalog.filter((model) => model.api === nativeApi && model.id.split('/').at(-1) === name)
  return candidates.find((model) => model.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '')) ?? candidates[0]
}

/** 协议能力仅使用 Google 官方目录中完整模型 ID 和 Base URL 都一致的 Developer API 条目。 */
export function findOfficialGeminiCompat(modelId: string, baseUrl: string): Model<'google-generative-ai'>['compat'] {
  const endpoint = baseUrl.replace(/\/+$/, '')
  const model = catalog.find((model): model is Model<'google-generative-ai'> =>
    hasApi(model, 'google-generative-ai') && model.provider === 'google' && model.id === modelId &&
    model.baseUrl.replace(/\/+$/, '') === endpoint,
  )
  return model?.compat
}

/** 仅按完整 ID 和协议补充 Orca 模型未声明的能力与序列化参数；可选推理档位只由 Orca 决定。 */
export function getOrcaModelDefaults(api: ModelProviderApi, id: string): Pick<ModelThinkingDefaults, 'thinkingMode' | 'maxOutputTokens'> & { capabilities: ModelCapability[] } {
  const native = api === 'openai-chat-completions' ? 'openai-completions' : api
  const model = catalog.find((item) => item.api === native && item.id === id &&
    ['openai', 'anthropic', 'google', 'deepseek'].includes(item.provider))
  const capabilities: ModelCapability[] = []
  if (!model) return { capabilities }
  if (model.input.includes('image')) capabilities.push('vision')
  // 原厂声明工具 schema 能力的模型才启用工具；其它模型仍可纯文本对话。
  const compat = model.compat
  if (compat && (('supportsStrictMode' in compat && compat.supportsStrictMode !== undefined) ||
      ('supportsStrictTools' in compat && compat.supportsStrictTools === true))) capabilities.push('tools')
  return {
    capabilities,
    thinkingMode: model.reasoning && hasApi(model, 'anthropic-messages') ? model.compat?.forceAdaptiveThinking ? 'adaptive' : 'budget' : undefined,
    maxOutputTokens: isValidMaxOutputTokens(model.maxTokens) ? model.maxTokens : undefined,
  }
}

/** 返回模型表单的可填充思考与输出上限设置，未知模型不猜测支持等级、模式或输出上限。 */
export function getPiThinkingDefaults(api: ModelProviderApi, modelId: string, baseUrl: string): ModelThinkingDefaults {
  const model = findPiThinkingModel(api, modelId, baseUrl)
  const levels = model?.reasoning ? getSupportedThinkingLevels(model) : []
  return {
    recognized: Boolean(model),
    thinkingLevels: levels,
    defaultThinkingLevel: levels.includes('medium') ? 'medium' : levels[0] ?? 'off',
    ...(model?.reasoning && hasApi(model, 'anthropic-messages') ? {
      thinkingMode: model.compat?.forceAdaptiveThinking ? 'adaptive' as const : 'budget' as const,
    } : {}),
    ...(model && isValidMaxOutputTokens(model.maxTokens) ? { maxOutputTokens: model.maxTokens } : {}),
  }
}
