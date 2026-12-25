import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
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

describe('createThinkingLevelMap and Pi model defaults', () => {
  it('maps Google xhigh natively while keeping max placeholder mapping', () => {
    const map = createThinkingLevelMap(['off', 'low', 'medium', 'high', 'xhigh', 'max'], undefined, 'google-generative-ai')
    expect(map).toEqual({
      minimal: null,
      xhigh: 'xhigh',
      max: 'high',
    })
  })

  it('recognizes built-in GPT models in getPiThinkingDefaults', () => {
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

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

describe('Gemini Developer API', () => {
  it('uses the updated default thinking levels for gemini-flash-latest', () => {
    expect(getPiThinkingDefaults('google-generative-ai', 'gemini-flash-latest', GEMINI_BASE_URL)).toMatchObject({
      recognized: true,
      thinkingLevels: ['low', 'medium', 'high'],
      defaultThinkingLevel: 'medium',
    })
  })

  it.each([
    ['gemini-pro-latest', undefined, 'medium', 'MEDIUM'],
    ['gemini-flash-latest', undefined, 'medium', 'MEDIUM'],
    ['gemini-pro-latest', false, 'medium', 'MEDIUM'],
    ['gemini-helium', undefined, 'xhigh', 'XHIGH'],
    ['gemini-helium', undefined, 'max', 'MAX'],
  ] as const)('serializes %s with strictTools=%s and reasoning=%s', async (id, strictTools, reasoning, expectedLevel) => {
    const dir = await mkdtemp(join(tmpdir(), 'keiko-gemini-'))
    try {
      const { runtime, model } = await createGeminiCatalog(dir, id, `${GEMINI_BASE_URL}/`, strictTools).resolve(`fixture/${id}`)
      try {
        const timestamp = Date.now()
        const toolName = 'inspect_fixture'
        const toolCallId = 'call_fixture'
        const chunk = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }] })
        const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(`data: ${chunk}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }))
        const reply = await runtime.completeSimple(model, {
          tools: [{ name: toolName, description: 'Inspect the fixture', parameters: { type: 'object', properties: {} },
            constrainedSampling: { type: 'json_schema', strict: 'prefer' } }],
          messages: [
            { role: 'user', content: 'Inspect the fixture.', timestamp },
            { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp, stopReason: 'toolUse',
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: {} }] },
            { role: 'toolResult', toolName, toolCallId, content: [{ type: 'text', text: 'OK' }], isError: false, timestamp },
          ],
        }, { reasoning, fetch })
        expect(reply).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'done' }] })
        expect(fetch).toHaveBeenCalledTimes(1)
        const [input, init] = fetch.mock.calls[0]!
        const body = await new Request(input, init).json()
        expect(body.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: expectedLevel })
        expect(body.contents).toEqual(expect.arrayContaining([
          expect.objectContaining({ parts: [expect.objectContaining({ functionCall: { id: toolCallId, name: toolName, args: {} } })] }),
          expect.objectContaining({ parts: [expect.objectContaining({ functionResponse: { id: toolCallId, name: toolName, response: { output: 'OK' } } })] }),
        ]))
        if (strictTools === false) {
          expect(body.toolConfig?.functionCallingConfig?.mode).not.toBe('VALIDATED')
        } else {
          expect(body.toolConfig?.functionCallingConfig?.mode).toBe('VALIDATED')
        }
      } finally { await runtime.dispose() }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it.each([
    ['gemini-pro-latest', 'https://proxy.example.test/v1beta'],
    ['gemini-pro-latest', 'https://generativelanguage.googleapis.com/v1'],
    ['models/gemini-pro-latest', GEMINI_BASE_URL],
    ['custom-gemini', GEMINI_BASE_URL],
  ])('leaves default protocol inference in place for %s at %s', async (id, baseUrl) => {
    const dir = await mkdtemp(join(tmpdir(), 'keiko-gemini-'))
    try {
      const { runtime, model } = await createGeminiCatalog(dir, id, baseUrl).resolve(`fixture/${id}`)
      try { expect(model.compat).toBeUndefined() }
      finally { await runtime.dispose() }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})

function createGeminiCatalog(dir: string, id: string, baseUrl: string, strictTools?: boolean): PiModelCatalog {
  return new PiModelCatalog(dir, () => [{
    id: 'fixture', name: 'Test provider', api: 'google-generative-ai', baseUrl, apiKey: 'fixture-key',
    models: [{
      modelId: `fixture/${id}`, providerModelId: id, name: id, reasoning: true, input: ['text'], maxTokens: 8192,
      thinkingLevels: id === 'gemini-helium' ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : undefined,
      strictTools,
    }],
  }])
}
