import crypto from 'node:crypto'
import type {
  AgentSummary,
  CreateModelConfigInput,
  CreateModelProviderInput,
  DiscoveredModel,
  ModelConfigView,
  ModelProviderView,
  UpdateModelConfigInput,
  UpdateModelProviderInput,
} from '@keiko/protocol/gateway'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { keikoFetch as fetch } from '@keiko/protocol/http'
import {
  DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
  formatModelName,
  isOrcaProviderId,
  isThinkingLevel,
  isValidMaxOutputTokens,
  getModelThinkingLevels,
  getDefaultThinkingLevel,
  normalizeAgentId,
} from '@keiko/protocol'
import { getPiThinkingDefaults, type PiProviderDefinition } from '@keiko/pi-runtime'
import { hashCanonicalRevision, type ModelProviderSetting, type ModelSetting, type SettingsManager } from './settings-manager.js'
import type { ModelCredentialStore } from './model-credential-store.js'
import { resourceVersionConflict } from '../transport/http/concurrency.js'

type EffectiveModelSetting = ModelSetting & { maxOutputTokens: number }
type EffectiveModelProviderSetting = Omit<ModelProviderSetting, 'models'> & { models: EffectiveModelSetting[] }

/** 模型配置服务读取和更新当前 Agent 绑定所需的运行时回调。 */
export interface ModelProviderServiceRuntime {
  getAgents: () => readonly AgentSummary[]
  applyAgentModel?: (agentId: string, modelId: string) => boolean
}

/**
 * 管理模型供应商的非敏感配置、独立凭据和运行时模型解析。
 * 配置更新会在下一次模型请求生效；已经开始的请求继续使用创建时的适配器快照。
 */
export class ModelProviderService {
  constructor(
    private readonly settings: SettingsManager,
    private readonly credentials: ModelCredentialStore,
    private readonly runtime: ModelProviderServiceRuntime,
  ) {}

  /** 返回脱敏后的供应商与模型配置。 */
  listProviders(): ModelProviderView[] {
    return this.loadProviders().map((provider) => this.toView(provider))
  }

  /** 新建供应商；API Key 与普通设置分别落盘。 */
  createProvider(input: CreateModelProviderInput): ModelProviderView {
    assertOptionalApiKey(input.apiKey)
    if (isOrcaProviderId(input.id)) {
      throw serviceError(GATEWAY_ERROR_CODES.MODEL_PROVIDER_CONFLICT, '该提供商 ID 为 Orca 套餐保留，请更换 ID')
    }
    const providers = this.loadProviders()
    if (providers.some((provider) => provider.id === input.id)) {
      throw serviceError(GATEWAY_ERROR_CODES.MODEL_PROVIDER_CONFLICT, 'Model provider id already exists')
    }
    const provider: EffectiveModelProviderSetting = {
      id: input.id,
      name: input.name,
      api: input.api,
      baseUrl: normalizeBaseUrl(input.baseUrl),
      enabled: input.enabled ?? true,
      models: [],
    }
    this.commitProviders([...providers, provider], () => {
      if (input.apiKey !== undefined) this.credentials.set(provider.id, input.apiKey)
    })
    return this.toView(provider)
  }

  /** 更新供应商及可选凭据；携带 expectedRevision 时先核验分域乐观锁，禁用仍被 Agent 使用的供应商会被拒绝。 */
  updateProvider(providerId: string, input: UpdateModelProviderInput, expectedRevision?: string): ModelProviderView {
    assertOptionalApiKey(input.apiKey)
    const providers = this.loadProviders()
    const index = providers.findIndex((provider) => provider.id === providerId)
    if (index < 0) throw serviceError(GATEWAY_ERROR_CODES.MODEL_PROVIDER_NOT_FOUND, 'Model provider not found')
    const current = providers[index]
    if (expectedRevision !== undefined) {
      const currentRevision = this.providerRevision(current)
      if (currentRevision !== expectedRevision) {
        throw resourceVersionConflict('模型供应商已被其他操作修改，请刷新后重试', currentRevision)
      }
    }
    if (input.enabled === false) this.assertModelsNotInUse(current.id, current.models)
    const updated: EffectiveModelProviderSetting = {
      ...current,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.api !== undefined ? { api: input.api } : {}),
      ...(input.baseUrl !== undefined ? { baseUrl: normalizeBaseUrl(input.baseUrl) } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    }
    const next = [...providers]
    next[index] = updated
    this.commitProviders(next, () => {
      if (input.apiKey !== undefined) this.credentials.set(providerId, input.apiKey)
    })
    return this.toView(updated)
  }

  /** 删除未被当前 Agent 引用的供应商及其凭据；携带 expectedRevision 时校验乐观锁。 */
  deleteProvider(providerId: string, expectedRevision?: string): void {
    const providers = this.loadProviders()
    const provider = providers.find((item) => item.id === providerId)
    if (!provider) throw serviceError(GATEWAY_ERROR_CODES.MODEL_PROVIDER_NOT_FOUND, 'Model provider not found')
    if (expectedRevision !== undefined) {
      const currentRevision = this.providerRevision(provider)
      if (currentRevision !== expectedRevision) {
        throw resourceVersionConflict('模型供应商已被其他操作修改，请刷新后重试', currentRevision)
      }
    }
    this.assertModelsNotInUse(provider.id, provider.models)
    this.commitProviders(providers.filter((item) => item.id !== providerId), () => {
      this.credentials.set(providerId, null)
    })
  }

  /** 在指定 Provider 下新增实际请求使用的模型 ID；maxOutputTokens 必须显式提供正整数。 */
  createModel(providerId: string, input: CreateModelConfigInput): ModelConfigView {
    if (!isValidMaxOutputTokens(input.maxOutputTokens)) {
      throw serviceError('INVALID_ARGUMENTS', 'Model maxOutputTokens is required and must be a positive integer')
    }
    const providers = this.loadProviders()
    const provider = requireProvider(providers, providerId)
    if (provider.models.some((model) => model.id === input.id)) {
      throw serviceError(GATEWAY_ERROR_CODES.MODEL_ID_CONFLICT, 'Model ID already exists for this provider')
    }
    const model: EffectiveModelSetting = {
      id: input.id,
      name: input.name,
      enabled: input.enabled ?? true,
      capabilities: input.capabilities ?? [],
      maxOutputTokens: input.maxOutputTokens,
      ...(input.thinkingLevels !== undefined ? { thinkingLevels: input.thinkingLevels } : {}),
      ...(input.thinkingMode !== undefined ? { thinkingMode: input.thinkingMode } : {}),
      ...(input.defaultThinkingLevel !== undefined ? { defaultThinkingLevel: input.defaultThinkingLevel } : {}),
      ...(input.reasoningSummary !== undefined ? { reasoningSummary: input.reasoningSummary } : {}),
      ...(input.strictTools !== undefined ? { strictTools: input.strictTools } : {}),
      ...(input.promptCacheKeyMode !== undefined ? { promptCacheKeyMode: input.promptCacheKeyMode } : {}),
      ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
    }
    this.fillModelThinking(provider, model)
    provider.models.push(model)
    this.settings.saveSettings({ modelProviders: providers })
    return this.toModelView(provider.id, model)
  }

  /** 更新模型展示元数据与限额；稳定 modelId 不可原地修改，携带 expectedRevision 时先核验单模型乐观锁。 */
  updateModel(
    providerId: string,
    modelId: string,
    input: UpdateModelConfigInput,
    expectedRevision?: string,
  ): ModelConfigView {
    if (input.maxOutputTokens !== undefined && !isValidMaxOutputTokens(input.maxOutputTokens)) {
      throw serviceError('INVALID_ARGUMENTS', 'Model maxOutputTokens must be a positive integer')
    }
    const providers = this.loadProviders()
    const provider = requireProvider(providers, providerId)
    const index = provider.models.findIndex((model) => model.id === modelId)
    if (index < 0) throw serviceError(GATEWAY_ERROR_CODES.MODEL_NOT_FOUND, 'Model not found')
    if (expectedRevision !== undefined) {
      const currentRevision = computeModelRevision(provider.id, provider.models[index])
      if (currentRevision !== expectedRevision) {
        throw resourceVersionConflict('模型配置已被其他操作修改，请刷新后重试', currentRevision)
      }
    }
    if (input.enabled === false) this.assertModelsNotInUse(provider.id, [provider.models[index]])
    const updated: EffectiveModelSetting = {
      ...provider.models[index],
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.capabilities !== undefined ? { capabilities: [...input.capabilities] } : {}),
      ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    }
    if (input.thinkingLevels !== undefined) updated.thinkingLevels = input.thinkingLevels
    if (input.thinkingMode === null) delete updated.thinkingMode
    else if (input.thinkingMode !== undefined) updated.thinkingMode = input.thinkingMode
    if (input.defaultThinkingLevel === null) delete updated.defaultThinkingLevel
    else if (input.defaultThinkingLevel !== undefined) updated.defaultThinkingLevel = input.defaultThinkingLevel
    if (input.reasoningSummary === null) delete updated.reasoningSummary
    else if (input.reasoningSummary !== undefined) updated.reasoningSummary = input.reasoningSummary
    if (input.strictTools === null) delete updated.strictTools
    else if (input.strictTools !== undefined) updated.strictTools = input.strictTools
    if (input.promptCacheKeyMode === null) delete updated.promptCacheKeyMode
    else if (input.promptCacheKeyMode !== undefined) updated.promptCacheKeyMode = input.promptCacheKeyMode
    if (input.contextWindow === null) {
      delete updated.contextWindow
    } else if (input.contextWindow !== undefined) {
      updated.contextWindow = input.contextWindow
    }
    this.fillModelThinking(provider, updated)
    provider.models[index] = updated
    this.settings.saveSettings({ modelProviders: providers })
    return this.toModelView(provider.id, updated)
  }

  /** 删除未被当前 Agent 引用的模型；携带 expectedRevision 时核验单模型乐观锁。 */
  deleteModel(providerId: string, modelId: string, expectedRevision?: string): void {
    const providers = this.loadProviders()
    const provider = requireProvider(providers, providerId)
    const model = provider.models.find((item) => item.id === modelId)
    if (!model) throw serviceError(GATEWAY_ERROR_CODES.MODEL_NOT_FOUND, 'Model not found')
    if (expectedRevision !== undefined) {
      const currentRevision = computeModelRevision(provider.id, model)
      if (currentRevision !== expectedRevision) {
        throw resourceVersionConflict('模型配置已被其他操作修改，请刷新后重试', currentRevision)
      }
    }
    this.assertModelsNotInUse(provider.id, [model])
    provider.models = provider.models.filter((item) => item.id !== modelId)
    this.settings.saveSettings({ modelProviders: providers })
  }

  /**
   * 把已启用模型分配给 Agent，并同步持久化与运行时绑定；携带 expectedRevision 时核验 Agent 分域乐观锁。
   * AppConfig 显式托管且无法持久化的 Agent 会被拒绝，避免重启后悄然失效。
   */
  bindAgentModel(agentId: string, modelId: string, expectedRevision?: string): AgentSummary {
    agentId = normalizeAgentId(agentId)
    const agent = this.runtime.getAgents().find((item) => item.id === agentId)
    if (!agent) throw serviceError('AGENT_NOT_FOUND', 'Agent not found')
    if (expectedRevision !== undefined && agent.revision !== expectedRevision) {
      throw resourceVersionConflict('智能体配置已被其他操作修改，请刷新后重试', agent.revision)
    }
    if (!this.findEnabledModel(modelId)) {
      throw serviceError(GATEWAY_ERROR_CODES.MODEL_NOT_FOUND, 'Configured model not found or disabled')
    }
    if (!this.runtime.applyAgentModel) {
      throw serviceError(
        GATEWAY_ERROR_CODES.MODEL_BINDING_MANAGED_EXTERNALLY,
        'Agent model binding is managed by the application host',
      )
    }

    const previous = this.settings.loadSettings()
    if (previous.agents) {
      if (!previous.agents.some((item) => normalizeAgentId(item.id) === agentId)) {
        throw serviceError(
          GATEWAY_ERROR_CODES.MODEL_BINDING_MANAGED_EXTERNALLY,
          'Agent model binding is managed by the application host',
        )
      }
      this.settings.saveSettings({
        agents: previous.agents.map((item) =>
          normalizeAgentId(item.id) === agentId ? { ...item, modelId } : item,
        ),
      })
    } else {
      if (this.runtime.getAgents().length !== 1) {
        throw serviceError(
          GATEWAY_ERROR_CODES.MODEL_BINDING_MANAGED_EXTERNALLY,
          'Agent model binding is managed by the application host',
        )
      }
      // 单 Agent 在线分配模型时直接落盘到 agents[] 并清理顶层 defaultModelId，避免后续新增智能体静默继承。
      this.settings.saveSettings({
        defaultAgentId: agentId,
        agents: [{ id: agentId, modelId }],
        defaultModelId: undefined,
      })
    }

    const applied = this.runtime.applyAgentModel(agentId, modelId)
    if (!applied) {
      this.settings.saveSettings({
        defaultAgentId: previous.defaultAgentId,
        agents: previous.agents,
        defaultModelId: previous.defaultModelId,
      })
      throw serviceError('AGENT_NOT_FOUND', 'Agent not found')
    }
    return this.runtime.getAgents().find((item) => item.id === agentId) ?? { ...agent, modelId }
  }

  /** 按 Provider 协议发现远端模型；Anthropic 和 Gemini 最多读取首批 1000 项，不修改本地配置。 */
  async discoverModels(providerId: string): Promise<DiscoveredModel[]> {
    const provider = requireProvider(this.loadProviders(), providerId)
    const headers: Record<string, string> = { Accept: 'application/json' }
    const apiKey = this.credentials.read(providerId)
    const baseUrl = normalizeBaseUrl(provider.baseUrl)
    const anthropic = provider.api === 'anthropic-messages'
    const gemini = provider.api === 'google-generative-ai'
    if (anthropic) {
      headers['anthropic-version'] = '2023-06-01'
      if (apiKey) headers['x-api-key'] = apiKey
    } else if (gemini) {
      if (apiKey) headers['x-goog-api-key'] = apiKey
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }
    const modelsUrl = anthropic
      ? `${baseUrl}/v1/models?limit=1000`
      : gemini ? `${baseUrl}/models?pageSize=1000` : `${baseUrl}/models`

    let response: Response
    try {
      response = await fetch(modelsUrl, {
        headers,
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      throw serviceError(
        GATEWAY_ERROR_CODES.MODEL_PROVIDER_REQUEST_FAILED,
        error instanceof Error ? `Unable to reach model provider: ${error.message}` : 'Unable to reach model provider',
      )
    }
    if (!response.ok) {
      throw serviceError(
        GATEWAY_ERROR_CODES.MODEL_PROVIDER_REQUEST_FAILED,
        `Model provider returned HTTP ${response.status}`,
      )
    }
    let payload: any
    try {
      payload = await response.json()
    } catch {
      throw serviceError(GATEWAY_ERROR_CODES.MODEL_PROVIDER_REQUEST_FAILED, 'Model provider returned invalid JSON')
    }
    const items = gemini ? payload?.models : payload?.data
    if (!Array.isArray(items)) {
      throw serviceError(GATEWAY_ERROR_CODES.MODEL_PROVIDER_REQUEST_FAILED, 'Model provider response does not contain a model list')
    }
    const models = new Map<string, DiscoveredModel>()
    for (const item of items) {
      // Gemini 的列表还包含 embedding 等模型，只展示可用于 Agent 对话的模型。
      if (gemini && (!Array.isArray(item?.supportedGenerationMethods) || !item.supportedGenerationMethods.includes('generateContent'))) continue
      const id = gemini && typeof item?.name === 'string' ? item.name.replace(/^models\//, '') : item?.id
      if (typeof id === 'string' && id.trim()) {
        const providerLimit = gemini && isValidMaxOutputTokens(item?.outputTokenLimit) ? item.outputTokenLimit : undefined
        const maxOutputTokens = providerLimit ?? getPiThinkingDefaults(provider.api, id, provider.baseUrl).maxOutputTokens
        models.set(id, {
          id,
          name: formatModelName(id),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        })
      }
    }
    return [...models.values()].sort((left, right) => left.id.localeCompare(right.id))
  }

  /** 判断一个 modelId 当前是否指向已启用的配置模型。 */
  hasConfiguredModel(modelId: string): boolean {
    return Boolean(this.findEnabledModel(modelId))
  }

  /** 读取启用模型声明的上下文上限；未设置时返回 undefined，不施加本地限制。 */
  getContextWindow(modelId: string): number | undefined {
    return this.findEnabledModel(modelId)?.model.contextWindow
  }

  /** 返回 Pi ModelRuntime 可直接注册的当前配置和凭据快照。 */
  getPiProviderDefinitions(): PiProviderDefinition[] {
    return this.loadProviders()
      .filter((provider) => provider.enabled)
      .map((provider) => ({
        id: provider.id,
        name: provider.name,
        api: provider.api === 'openai-chat-completions'
          ? 'openai-completions'
          : provider.api,
        baseUrl: provider.baseUrl,
        apiKey: this.credentials.read(provider.id),
        models: provider.models
          .filter((model) => model.enabled)
          .map((model) => ({
            modelId: composeModelId(provider.id, model.id),
            providerModelId: model.id,
            name: model.name,
            reasoning: getModelThinkingLevels(model).some((level) => level !== 'off'),
            thinkingMode: model.thinkingMode,
            // 仅显式配置时透传；缺省由 pi-runtime 按默认处理，保持存量模型配置指纹稳定。
            ...(model.reasoningSummary !== undefined ? { reasoningSummary: model.reasoningSummary } : {}),
            ...(model.strictTools !== undefined ? { strictTools: model.strictTools } : {}),
            ...(model.promptCacheKeyMode !== undefined ? { promptCacheKeyMode: model.promptCacheKeyMode } : {}),
            ...(model.thinkingLevels !== undefined || model.defaultThinkingLevel !== undefined ? {
              thinkingLevels: getModelThinkingLevels(model),
              defaultThinkingLevel: getDefaultThinkingLevel(model),
            } : {}),
            input: model.capabilities.includes('vision') ? ['text', 'image'] : ['text'],
            supportsTools: model.capabilities.includes('tools'),
            contextWindow: model.contextWindow,
            maxTokens: model.maxOutputTokens,
          })),
      }))
  }

  /** 为表单与运行时读取相同目录；reasoning 标签由等级派生，不再单独配置。 */
  private fillModelThinking(provider: ModelProviderSetting, model: ModelSetting): void {
    if (typeof model.id !== 'string' || !Array.isArray(model.capabilities) ||
      (model.thinkingLevels !== undefined && (!Array.isArray(model.thinkingLevels) || !model.thinkingLevels.every(isThinkingLevel)))) {
      throw serviceError('INVALID_ARGUMENTS', 'Model id, capabilities or thinkingLevels are invalid')
    }
    const defaults = getPiThinkingDefaults(provider.api, model.id, provider.baseUrl)
    if (model.thinkingMode === undefined && defaults.thinkingMode) model.thinkingMode = defaults.thinkingMode
    if (model.thinkingLevels === undefined) {
      model.thinkingLevels = defaults.recognized ? defaults.thinkingLevels : []
    }
    if (model.defaultThinkingLevel === undefined) model.defaultThinkingLevel = getDefaultThinkingLevel(model)
    model.capabilities = model.capabilities.filter((capability) => capability !== 'reasoning')
    if (getModelThinkingLevels({ ...model, capabilities: [] }).some((level) => level !== 'off')) model.capabilities.push('reasoning')
  }

  /** 供模型编辑器读取无需凭据的内置默认设置。 */
  getThinkingDefaults(providerId: string, modelId: string) {
    const provider = requireProvider(this.loadProviders(), providerId)
    return getPiThinkingDefaults(provider.api, modelId, provider.baseUrl)
  }

  private findEnabledModel(modelId: string): { provider: EffectiveModelProviderSetting; model: EffectiveModelSetting } | undefined {
    const separator = modelId.indexOf('/')
    if (separator <= 0 || separator === modelId.length - 1) return undefined
    const providerId = modelId.slice(0, separator)
    const provider = this.loadProviders().find((item) => item.id === providerId && item.enabled)
    if (!provider) return undefined
    const localModelId = modelId.slice(separator + 1)
    const model = provider.models.find((item) => item.id === localModelId && item.enabled)
    return model ? { provider, model } : undefined
  }

  /** 存量 keiko.json 缺失 maxOutputTokens 时在内存中补齐为 128000，避免升级后启动失败。 */
  private loadProviders(): EffectiveModelProviderSetting[] {
    return (this.settings.loadSettings().modelProviders ?? []).map((provider) => ({
      ...provider,
      models: provider.models.map((model) => {
        const effective: EffectiveModelSetting = {
          ...model,
          capabilities: [...model.capabilities],
          maxOutputTokens: model.maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
        }
        this.fillModelThinking(provider, effective)
        return effective
      }),
    }))
  }

  private toView(provider: EffectiveModelProviderSetting): ModelProviderView {
    const apiKey = this.credentials.read(provider.id)
    return {
      ...provider,
      hasApiKey: Boolean(apiKey),
      ...(apiKey ? { apiKey } : {}),
      models: provider.models.map((model) => this.toModelView(provider.id, model)),
      revision: computeProviderRevision(provider, apiKey),
    }
  }

  private toModelView(providerId: string, model: EffectiveModelSetting): ModelConfigView {
    return {
      ...model,
      capabilities: [...model.capabilities],
      revision: computeModelRevision(providerId, model),
    }
  }

  private providerRevision(provider: EffectiveModelProviderSetting): string {
    return computeProviderRevision(provider, this.credentials.read(provider.id))
  }

  private assertModelsNotInUse(providerId: string, models: readonly ModelSetting[]): void {
    const active = new Set(this.runtime.getAgents().map((agent) => agent.modelId))
    const used = models.find((model) => active.has(composeModelId(providerId, model.id)))
    if (used) {
      throw serviceError(
        GATEWAY_ERROR_CODES.MODEL_IN_USE,
        `Model ID "${composeModelId(providerId, used.id)}" is used by an active Agent`,
      )
    }
  }

  private commitProviders(providers: EffectiveModelProviderSetting[], writeCredential: () => void): void {
    const previous = this.loadProviders()
    this.settings.saveSettings({ modelProviders: providers })
    try {
      writeCredential()
    } catch (error) {
      this.settings.saveSettings({ modelProviders: previous })
      throw error
    }
  }
}

function composeModelId(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`
}

function requireProvider(providers: EffectiveModelProviderSetting[], providerId: string): EffectiveModelProviderSetting {
  const provider = providers.find((item) => item.id === providerId)
  if (!provider) throw serviceError(GATEWAY_ERROR_CODES.MODEL_PROVIDER_NOT_FOUND, 'Model provider not found')
  return provider
}

function normalizeBaseUrl(baseUrl: unknown): string {
  return typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : ''
}

function serviceError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

function assertOptionalApiKey(apiKey: string | null | undefined): void {
  if (apiKey !== undefined && apiKey !== null && (typeof apiKey !== 'string' || !apiKey.trim())) {
    throw serviceError('INVALID_ARGUMENTS', 'Model provider API key must be non-empty')
  }
}

/** 计算单个模型供应商本体及凭据摘要的分域修订号（不含下属 models，避免增改模型触发供应商伪冲突）。 */
function computeProviderRevision(provider: EffectiveModelProviderSetting, apiKey: string | null | undefined): string {
  return hashCanonicalRevision({
    id: provider.id,
    name: provider.name,
    api: provider.api,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled,
    apiKeyHash: apiKey ? crypto.createHash('sha256').update(apiKey).digest('hex') : null,
  })
}

/** 计算单个模型配置的分域修订号，同供应商下并发修改不同模型互不冲突。 */
function computeModelRevision(providerId: string, model: EffectiveModelSetting): string {
  return hashCanonicalRevision({
    providerId,
    id: model.id,
    name: model.name,
    enabled: model.enabled,
    capabilities: model.capabilities,
    maxOutputTokens: model.maxOutputTokens,
    thinkingLevels: model.thinkingLevels ?? null,
    thinkingMode: model.thinkingMode ?? null,
    defaultThinkingLevel: model.defaultThinkingLevel ?? null,
    reasoningSummary: model.reasoningSummary ?? null,
    ...(model.strictTools !== undefined ? { strictTools: model.strictTools } : {}),
    ...(model.promptCacheKeyMode !== undefined ? { promptCacheKeyMode: model.promptCacheKeyMode } : {}),
    contextWindow: model.contextWindow ?? null,
  })
}
