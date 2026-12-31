import { THINKING_LEVELS, type PromptCacheKeyMode, type ReasoningSummary, type ThinkingLevel, type ThinkingMode } from '@keiko/protocol'
import { findOfficialGeminiCompat, findPiThinkingModel } from './model-thinking.js'
import { DEFAULT_USER_AGENT } from '@keiko/protocol/http'
import crypto from 'node:crypto'
import path from 'node:path'
import {
  clampThinkingLevel,
  hasApi,
  type Api,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import { streamSimple as googleStreamSimple } from '@earendil-works/pi-ai/api/google-generative-ai'
import { streamSimple as openaiResponsesStreamSimple } from '@earendil-works/pi-ai/api/openai-responses'
import { usesGoogleThinkingLevel } from '@earendil-works/pi-ai/api/google-shared'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'

/** Keiko 模型配置投影到 Pi ModelRuntime 所需的稳定模型声明。 */
export interface PiModelDefinition {
  /** Agent 使用的复合模型 ID，Provider 模型格式为 `providerId/modelId`。 */
  modelId: string
  /** Provider 内部实际发送给远端的模型 ID。 */
  providerModelId: string
  name: string
  reasoning: boolean
  thinkingLevels?: ThinkingLevel[]
  /** Claude 原生思考协议模式。 */
  thinkingMode?: ThinkingMode
  defaultThinkingLevel?: ThinkingLevel
  /** OpenAI Responses 推理摘要模式；省略时按关闭处理，请求不携带 reasoning.summary。 */
  reasoningSummary?: ReasoningSummary
  /** 工具严格 Schema 校验开关；省略时沿用 Pi 默认判断。 */
  strictTools?: boolean
  /** OpenAI 提示词缓存键发送策略；省略时沿用 Pi 默认判断。 */
  promptCacheKeyMode?: PromptCacheKeyMode
  input: ('text' | 'image')[]
  /** 宿主模型目录声明的工具调用能力；旧自定义适配器未声明时沿用原有工具装配。 */
  supportsTools?: boolean
  /** 显式上下文上限；省略时不施加本地限制，也不触发自动压缩。 */
  contextWindow?: number
  maxTokens: number
}

/** 单个已启用 Provider 的 Pi 注册快照；凭据只在内存中短暂存在。 */
export interface PiProviderDefinition {
  id: string
  name: string
  api: Api
  baseUrl: string
  apiKey?: string
  /** 仅供动态授权模型的运行配置指纹使用，换号后旧执行不能接管新授权。 */
  authorizationGeneration?: string
  /** 仅受信宿主提供；覆盖原生传输但保留 Pi 的模型、上下文和工具语义。 */
  streamSimple?: CustomPiModelDefinition['streamSimple']
  models: PiModelDefinition[]
}

/** 一次 Run 解析得到的 Pi Runtime 与模型快照。 */
export interface PiModelSelection {
  runtime: ModelRuntime
  model: Model<Api>
  modelId: string
  modelConfigFingerprint: string
  /** 与模型配置同一次读取，不能用视觉能力推断附件读取工具是否可用。 */
  supportsTools?: boolean
}

/** TaskRuntime 使用的模型目录边界，返回同一快照中的 Pi Runtime 与 Model。 */
export interface PiModelResolver {
  /** 按宿主确认的提供商归属选择调用策略；普通模型即使同名也不套用 Orca 限制。 */
  isOrcaModel?(modelId: string): boolean
  hasModel(modelId: string): boolean
  /** 返回显式上下文上限；未设置上限或模型不存在时返回 undefined。 */
  getContextWindow(modelId: string): number | undefined
  /** 从当前目录读取图片能力，不初始化模型或联网；不存在或未启用时返回 undefined。 */
  supportsImageInput(modelId: string): boolean | undefined
  /** 固化新 Run 的默认思考等级；不支持时关闭。 */
  getDefaultThinkingLevel?(modelId: string): ThinkingLevel
  /** 返回不含凭据的模型运行配置指纹；模型不存在时返回 undefined。 */
  getModelConfigFingerprint(modelId: string): string | undefined
  resolve(modelId: string): Promise<PiModelSelection>
}

/** 从 Keiko 非敏感配置和独立凭据快照创建原生 Pi ModelRuntime。 */
export class PiModelCatalog implements PiModelResolver {
  constructor(
    private readonly agentDir: string,
    private readonly loadProviders: () => readonly PiProviderDefinition[],
  ) {}

  hasModel(modelId: string): boolean {
    return Boolean(this.findModel(modelId))
  }

  getContextWindow(modelId: string): number | undefined {
    return this.findModel(modelId)?.model.contextWindow
  }

  supportsImageInput(modelId: string): boolean | undefined {
    return this.findModel(modelId)?.model.input.includes('image')
  }

  getModelConfigFingerprint(modelId: string): string | undefined {
    const found = this.findModel(modelId)
    return found ? fingerprintProviderModel(found.provider, found.model) : undefined
  }

  getDefaultThinkingLevel(modelId: string): ThinkingLevel {
    const model = this.findModel(modelId)?.model
    if (!model?.reasoning) return 'off'
    const levels = model.thinkingLevels ?? THINKING_LEVELS.slice(0, 5)
    return model.defaultThinkingLevel ?? (levels.includes('medium') ? 'medium' : levels[0] ?? 'off')
  }

  async resolve(modelId: string): Promise<PiModelSelection> {
    const providers = this.loadProviders()
    const found = findModel(providers, modelId)
    if (!found) throw modelNotFound(modelId)

    const runtime = await ModelRuntime.create({
      authPath: path.join(this.agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    })
    for (const provider of providers) {
      runtime.registerProvider(provider.id, {
        name: provider.name,
        api: provider.api,
        baseUrl: provider.baseUrl,
        headers: { 'User-Agent': DEFAULT_USER_AGENT },
        apiKey: provider.apiKey ?? 'keiko-provider-without-api-key',
        // Anthropic 和 Gemini SDK 使用原生 API Key 鉴权，不额外注入 Bearer 头。
        authHeader: (provider.api === 'openai-responses' || provider.api === 'openai-completions') && Boolean(provider.apiKey),
        ...(provider.api === 'google-generative-ai' ? { streamSimple: streamGoogleSimple } : {}),
        ...(provider.api === 'openai-responses'
          ? { streamSimple: createOpenAIResponsesStreamSimple(new Map(provider.models.map((model) => [model.providerModelId, model.reasoningSummary ?? 'off']))) }
          : {}),
        ...(provider.streamSimple ? { streamSimple: provider.streamSimple } : {}),
        models: provider.models.map((model) => ({
          id: model.providerModelId,
          name: model.name,
          reasoning: model.reasoning,
          thinkingLevelMap: createThinkingLevelMap(
            model.thinkingLevels,
            findPiThinkingModel(provider.api, model.providerModelId, provider.baseUrl)?.thinkingLevelMap,
            provider.api,
          ),
          input: [...model.input],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          // Pi 的原生请求预算以 0 表示不按上下文窗口裁减；对外仍保留省略语义。
          contextWindow: model.contextWindow ?? 0,
          maxTokens: model.maxTokens,
          compat: buildModelCompat(provider.api, model, provider.api === 'google-generative-ai'
            ? findOfficialGeminiCompat(model.providerModelId, provider.baseUrl)
            : undefined),
        })),
      })
    }
    const model = runtime.getModel(found.provider.id, found.model.providerModelId)
    if (!model) throw modelNotFound(modelId)
    return {
      runtime,
      model,
      modelId,
      supportsTools: found.model.supportsTools,
      modelConfigFingerprint: fingerprintProviderModel(found.provider, found.model),
    }
  }

  private findModel(modelId: string) {
    return findModel(this.loadProviders(), modelId)
  }
}

/** 允许宿主注入自定义 Pi 流实现的模型声明，主要用于离线模型与测试。 */
export interface CustomPiModelDefinition extends PiModelDefinition {
  /** 接收 Pi 规范化后的消息上下文；系统提示与工具声明均从 system 消息读取。 */
  streamSimple(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream
}

/** 注册遵守 Pi 流协议的宿主模型，主要用于离线模型和确定性测试。 */
export class CustomPiModelCatalog implements PiModelResolver {
  private readonly definitions = new Map<string, CustomPiModelDefinition>()

  constructor(private readonly agentDir: string, definitions: readonly CustomPiModelDefinition[]) {
    for (const definition of definitions) this.definitions.set(definition.modelId, definition)
  }

  hasModel(modelId: string): boolean {
    return this.definitions.has(modelId)
  }

  getContextWindow(modelId: string): number | undefined {
    return this.definitions.get(modelId)?.contextWindow
  }

  supportsImageInput(modelId: string): boolean | undefined {
    return this.definitions.get(modelId)?.input.includes('image')
  }

  getModelConfigFingerprint(modelId: string): string | undefined {
    const definition = this.definitions.get(modelId)
    return definition ? fingerprintCustomModel(definition) : undefined
  }

  getDefaultThinkingLevel(modelId: string): ThinkingLevel {
    const model = this.definitions.get(modelId)
    if (!model?.reasoning) return 'off'
    const levels = model.thinkingLevels ?? THINKING_LEVELS.slice(0, 5)
    return model.defaultThinkingLevel ?? (levels.includes('medium') ? 'medium' : levels[0] ?? 'off')
  }

  async resolve(modelId: string): Promise<PiModelSelection> {
    const definition = this.definitions.get(modelId)
    if (!definition) throw modelNotFound(modelId)
    const runtime = await ModelRuntime.create({
      authPath: path.join(this.agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    })
    runtime.registerProvider(`keiko-custom-${modelId}`, {
      api: 'keiko-custom',
      baseUrl: 'http://keiko.invalid',
      apiKey: 'keiko-custom-provider',
      streamSimple: definition.streamSimple,
      models: [{
        id: definition.providerModelId,
        name: definition.name,
        reasoning: definition.reasoning,
        thinkingLevelMap: createThinkingLevelMap(definition.thinkingLevels),
        input: [...definition.input],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        // 与普通 Provider 一致，未声明窗口时关闭 Pi 的上下文预算裁减。
        contextWindow: definition.contextWindow ?? 0,
        maxTokens: definition.maxTokens,
      }],
    })
    const model = runtime.getModel(`keiko-custom-${modelId}`, definition.providerModelId)
    if (!model) throw modelNotFound(modelId)
    return {
      runtime,
      model,
      modelId,
      supportsTools: definition.supportsTools,
      modelConfigFingerprint: fingerprintCustomModel(definition),
    }
  }
}

/** 按协议组装 Pi Model 的 compat 字段；openai-completions 默认禁用 developer 角色并发送非空助手工具消息内容。 */
export function buildModelCompat(
  api: Api,
  model: Pick<PiModelDefinition, 'thinkingMode' | 'strictTools' | 'promptCacheKeyMode'>,
  googleDefaults?: Model<'google-generative-ai'>['compat'],
): Model<Api>['compat'] {
  if (api === 'openai-completions') {
    return {
      supportsDeveloperRole: false,
      requiresNonNullAssistantContent: true,
      ...(model.strictTools !== undefined ? { supportsStrictMode: model.strictTools } : {}),
      ...(model.promptCacheKeyMode !== undefined ? { promptCacheKeyMode: model.promptCacheKeyMode } : {}),
    }
  }
  if (api === 'openai-responses') {
    const compat = {
      ...(model.strictTools !== undefined ? { supportsStrictMode: model.strictTools } : {}),
      ...(model.promptCacheKeyMode !== undefined ? { promptCacheKeyMode: model.promptCacheKeyMode } : {}),
    }
    return Object.keys(compat).length > 0 ? compat : undefined
  }
  if (api === 'google-generative-ai') {
    if (!googleDefaults) return model.strictTools !== undefined ? { supportsStrictMode: model.strictTools } : undefined
    return {
      thinkingConfig: googleDefaults.thinkingConfig,
      requiresToolCallId: googleDefaults.requiresToolCallId,
      supportsStrictMode: model.strictTools ?? googleDefaults.supportsStrictMode,
    }
  }
  if (api === 'anthropic-messages' && model.thinkingMode) {
    return { forceAdaptiveThinking: model.thinkingMode === 'adaptive' }
  }
  return undefined
}

/** 普通等级保留 Pi 的协议映射，只声明扩展等级与明确不支持的等级。 */
export function createThinkingLevelMap(
  levels?: readonly ThinkingLevel[],
  native?: Model<Api>['thinkingLevelMap'],
  api?: Api,
): Model<Api>['thinkingLevelMap'] {
  if (!levels) return native
  const enabled = levels.length ? levels : ['off']
  return Object.fromEntries(THINKING_LEVELS
    .filter((level) => !enabled.includes(level) || typeof native?.[level] === 'string' || level === 'xhigh' || level === 'max')
    .map((level) => {
      if (!enabled.includes(level)) return [level, null]
      if (typeof native?.[level] === 'string') return [level, native[level]]
      // Pi 1.6.1+ 原生支持 Google xhigh，仅 max 仍超出 Google 固定枚举，占位映射为 high 再由 streamGoogleSimple 透传。
      if (api === 'google-generative-ai' && level === 'max') return [level, 'high']
      return [level, level]
    }))
}

/** 允许 Gemini 离散思考等级模型透传 max 档位；xhigh 已由 Pi 1.6.1+ 原生支持并直接透传。 */
export function streamGoogleSimple(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  if (!hasApi(model, 'google-generative-ai')) {
    throw new Error(`Expected google-generative-ai model, received: ${model.api}`)
  }
  const requested = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined
  if (requested !== 'max' || !usesGoogleThinkingLevel(model)) {
    return googleStreamSimple(model, context, options)
  }
  const wireLevel = requested.toUpperCase()
  return googleStreamSimple(model, context, {
    ...options,
    onPayload: async (payload, currentModel) => {
      const patched = patchGoogleThinkingLevel(payload, wireLevel)
      const next = await options?.onPayload?.(patched, currentModel)
      return next !== undefined ? next : patched
    },
  })
}

/**
 * 移除 OpenAI Responses 请求体中的 reasoning.summary；保留 effort 与 include 等其余字段。
 * 非对象、无 reasoning 或已不含 summary 时原样返回，不修改入参。
 */
export function stripReasoningSummary(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  const params = payload as { reasoning?: Record<string, unknown> }
  const reasoning = params.reasoning
  if (!reasoning || typeof reasoning !== 'object' || !('summary' in reasoning)) return payload
  const next = { ...reasoning }
  delete next.summary
  return { ...params, reasoning: next }
}

/**
 * 为 openai-responses 供应商生成按模型配置改写请求体的 Pi 流实现。
 * 关闭推理摘要的模型省略 reasoning.summary；自动模式完全沿用 Pi 原始请求。
 * summaries 以 Provider 内实际模型 ID 为键，缺省按关闭处理。
 */
function createOpenAIResponsesStreamSimple(
  summaries: ReadonlyMap<string, ReasoningSummary>,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    if (!hasApi(model, 'openai-responses')) {
      throw new Error(`Expected openai-responses model, received: ${model.api}`)
    }
    if (summaries.get(model.id) === 'auto') return openaiResponsesStreamSimple(model, context, options)
    return openaiResponsesStreamSimple(model, context, {
      ...options,
      onPayload: async (payload, currentModel) => {
        // 先剥离摘要，再委托 Pi Agent 自身的 onPayload，避免丢失其改写。
        const patched = stripReasoningSummary(payload)
        const next = await options?.onPayload?.(patched, currentModel)
        return next !== undefined ? next : patched
      },
    })
  }
}

function patchGoogleThinkingLevel(payload: unknown, thinkingLevel: string): unknown {
  if (!payload || typeof payload !== 'object') return payload
  const params = payload as { config?: { thinkingConfig?: Record<string, unknown> } }
  const thinkingConfig = params.config?.thinkingConfig
  if (!thinkingConfig || typeof thinkingConfig !== 'object' || !('thinkingLevel' in thinkingConfig)) return payload
  return {
    ...params,
    config: {
      ...params.config,
      thinkingConfig: { ...thinkingConfig, thinkingLevel },
    },
  }
}

function findModel(providers: readonly PiProviderDefinition[], modelId: string) {
  const separator = modelId.indexOf('/')
  if (separator <= 0 || separator === modelId.length - 1) return undefined
  const providerId = modelId.slice(0, separator)
  const provider = providers.find((candidate) => candidate.id === providerId)
  if (!provider) return undefined
  const model = provider.models.find((candidate) => candidate.modelId === modelId)
  return model ? { provider, model } : undefined
}

function modelNotFound(modelId: string): Error {
  return Object.assign(new Error(`Model is not configured: ${modelId}`), {
    code: 'MODEL_NOT_FOUND',
  })
}

function fingerprintProviderModel(
  provider: PiProviderDefinition,
  model: PiModelDefinition,
): string {
  return fingerprint({
    kind: 'provider',
    supportsTools: model.supportsTools,
    providerId: provider.id,
    ...(provider.authorizationGeneration ? { authorizationGeneration: provider.authorizationGeneration } : {}),
    api: provider.api,
    baseUrl: provider.baseUrl,
    modelId: model.modelId,
    providerModelId: model.providerModelId,
    reasoning: model.reasoning,
    ...(model.thinkingLevels !== undefined || model.defaultThinkingLevel !== undefined || model.thinkingMode !== undefined
      ? { thinkingLevels: model.thinkingLevels, defaultThinkingLevel: model.defaultThinkingLevel, thinkingMode: model.thinkingMode } : {}),
    ...(model.reasoningSummary !== undefined ? { reasoningSummary: model.reasoningSummary } : {}),
    ...(model.strictTools !== undefined ? { strictTools: model.strictTools } : {}),
    ...(model.promptCacheKeyMode !== undefined ? { promptCacheKeyMode: model.promptCacheKeyMode } : {}),
    input: model.input,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  })
}

function fingerprintCustomModel(model: CustomPiModelDefinition): string {
  return fingerprint({
    kind: 'custom',
    supportsTools: model.supportsTools,
    modelId: model.modelId,
    providerModelId: model.providerModelId,
    reasoning: model.reasoning,
    ...(model.thinkingLevels !== undefined || model.defaultThinkingLevel !== undefined || model.thinkingMode !== undefined
      ? { thinkingLevels: model.thinkingLevels, defaultThinkingLevel: model.defaultThinkingLevel, thinkingMode: model.thinkingMode } : {}),
    ...(model.reasoningSummary !== undefined ? { reasoningSummary: model.reasoningSummary } : {}),
    ...(model.strictTools !== undefined ? { strictTools: model.strictTools } : {}),
    ...(model.promptCacheKeyMode !== undefined ? { promptCacheKeyMode: model.promptCacheKeyMode } : {}),
    input: model.input,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  })
}

function fingerprint(value: unknown): string {
  const digest = crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
  return `sha256:${digest}`
}
