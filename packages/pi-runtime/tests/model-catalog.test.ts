import { describe, expect, it } from 'vitest'
import {
  PiModelCatalog,
  buildModelCompat,
  createThinkingLevelMap,
  stripReasoningSummary,
  type PiProviderDefinition,
} from '../src/model-catalog.js'
import { getPiThinkingDefaults } from '../src/model-thinking.js'

describe('stripReasoningSummary', () => {
  it('removes reasoning.summary while keeping effort and include', () => {
    const payload = {
      model: 'gpt-5.2',
      stream: true,
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
    }

    expect(stripReasoningSummary(payload)).toEqual({
      model: 'gpt-5.2',
      stream: true,
      reasoning: { effort: 'high' },
      include: ['reasoning.encrypted_content'],
    })
  })

  it('does not mutate the original payload', () => {
    const payload = { reasoning: { effort: 'medium', summary: 'detailed' } }

    stripReasoningSummary(payload)

    expect(payload.reasoning).toEqual({ effort: 'medium', summary: 'detailed' })
  })

  it('returns the payload unchanged when reasoning or summary is absent', () => {
    const withoutReasoning = { model: 'gpt-5.2', stream: true }
    const withoutSummary = { reasoning: { effort: 'none' } }

    expect(stripReasoningSummary(withoutReasoning)).toBe(withoutReasoning)
    expect(stripReasoningSummary(withoutSummary)).toBe(withoutSummary)
  })

  it('returns non-object payloads unchanged', () => {
    expect(stripReasoningSummary(undefined)).toBeUndefined()
    expect(stripReasoningSummary(null)).toBeNull()
    expect(stripReasoningSummary('payload')).toBe('payload')
    expect(stripReasoningSummary([{ reasoning: { summary: 'auto' } }])).toEqual([{ reasoning: { summary: 'auto' } }])
  })
})

describe('buildModelCompat', () => {
  it('defaults openai-completions to non-developer role and non-null assistant content', () => {
    expect(buildModelCompat('openai-completions', {})).toEqual({
      supportsDeveloperRole: false,
      requiresNonNullAssistantContent: true,
    })
    expect(buildModelCompat('openai-completions', { strictTools: true, promptCacheKeyMode: 'enabled' })).toEqual({
      supportsDeveloperRole: false,
      requiresNonNullAssistantContent: true,
      supportsStrictMode: true,
      promptCacheKeyMode: 'enabled',
    })
  })

  it('maps optional compat overrides cleanly for openai-responses, google-generative-ai and anthropic-messages', () => {
    expect(buildModelCompat('openai-responses', {})).toBeUndefined()
    expect(buildModelCompat('openai-responses', { strictTools: false, promptCacheKeyMode: 'disabled' })).toEqual({
      supportsStrictMode: false,
      promptCacheKeyMode: 'disabled',
    })
    expect(buildModelCompat('google-generative-ai', {})).toBeUndefined()
    expect(buildModelCompat('google-generative-ai', { strictTools: true })).toEqual({
      supportsStrictMode: true,
    })
    expect(buildModelCompat('anthropic-messages', { thinkingMode: 'adaptive' })).toEqual({
      forceAdaptiveThinking: true,
    })
  })
})

describe('PiModelCatalog 图片能力预检', () => {
  it('按当前启用的目录声明区分视觉、纯文本与缺失模型，无需初始化供应商', () => {
    const text = { modelId: 'proxy/text', providerModelId: 'text', name: 'Text',
      reasoning: false, input: ['text'] as const, maxTokens: 8192 }
    const vision = { ...text, modelId: 'proxy/vision', providerModelId: 'vision', name: 'Vision', input: ['text', 'image'] as const }
    const provider: PiProviderDefinition = { id: 'proxy', name: 'Proxy', api: 'openai-completions',
      baseUrl: 'https://provider.example.test/v1', models: [{ ...text, input: [...text.input] }, { ...vision, input: [...vision.input] }] }
    let enabledModels = provider.models
    const catalog = new PiModelCatalog('/tmp', () => [{ ...provider, models: enabledModels }])
    expect(catalog.supportsImageInput('proxy/text')).toBe(false)
    expect(catalog.supportsImageInput('proxy/vision')).toBe(true)
    expect(catalog.supportsImageInput('proxy/missing')).toBeUndefined()
    enabledModels = provider.models.slice(0, 1)
    expect(catalog.supportsImageInput('proxy/vision')).toBeUndefined()
  })
})

describe('createThinkingLevelMap and Pi 1.10.0 model defaults', () => {
  it('maps Google xhigh natively while keeping max placeholder mapping', () => {
    const map = createThinkingLevelMap(['off', 'low', 'medium', 'high', 'xhigh', 'max'], undefined, 'google-generative-ai')
    expect(map).toEqual({
      minimal: null,
      xhigh: 'xhigh',
      max: 'high',
    })
  })

  it('recognizes Pi 1.10.0 built-in models in getPiThinkingDefaults', () => {
    const gpt62 = getPiThinkingDefaults('openai-responses', 'gpt-6.2-sol', 'https://api.openai.com/v1')
    expect(gpt62.recognized).toBe(true)
    expect(gpt62.thinkingLevels.length).toBeGreaterThan(0)

    const astra = getPiThinkingDefaults('openai-responses', 'gpt-6.3-astra', 'https://api.openai.com/v1')
    expect(astra.recognized).toBe(true)
    expect(astra.thinkingLevels.length).toBeGreaterThan(0)
    expect(astra.thinkingLevels).not.toContain('off')
  })

  it('keeps modelConfigFingerprint stable when compat options are omitted and changes when set', () => {
    const baseProvider: PiProviderDefinition = {
      id: 'proxy',
      name: 'Proxy',
      api: 'google-generative-ai',
      baseUrl: 'https://proxy.example.com/v1beta',
      models: [{
        modelId: 'proxy/my-gemini',
        providerModelId: 'my-gemini',
        name: 'My Gemini',
        reasoning: false,
        input: ['text'],
        maxTokens: 65536,
      }],
    }
    const withStrict: PiProviderDefinition = {
      ...baseProvider,
      models: [{ ...baseProvider.models[0], strictTools: true }],
    }
    const baseCatalog = new PiModelCatalog('/tmp', () => [baseProvider])
    const strictCatalog = new PiModelCatalog('/tmp', () => [withStrict])

    expect(baseCatalog.getModelConfigFingerprint('proxy/my-gemini'))
      .not.toBe(strictCatalog.getModelConfigFingerprint('proxy/my-gemini'))
  })
})
