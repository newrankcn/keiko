import { describe, expect, it } from 'vitest'
import type { ModelProviderView, OrcaModelOption } from '@keiko/protocol/gateway'
import { conversationModels, draftModelId, isOrcaSelection } from '../src/features/conversation/conversation-models.js'

const model: OrcaModelOption = {
  modelId: 'orca-pkg00001/vendor/model-x', packageName: '研发', name: 'Model X', capabilities: ['vision'], maxOutputTokens: 1024,
}
const custom: ModelProviderView = {
  id: 'orca-pkg00001', name: '自定义', enabled: true, api: 'openai-responses', baseUrl: 'https://example.invalid', hasApiKey: true,
  models: [{ id: 'vendor/model-x', name: '自定义 X', capabilities: [], enabled: true, maxOutputTokens: 1024 }],
}

describe('对话套餐模型选择', () => {
  it('按套餐分组，换号后同一引用可以继续选中，失效时不回退到其它套餐或默认模型', () => {
    const other = { ...model, modelId: 'orca-pkg00002/vendor/model-x' }
    const options = conversationModels([], [model, other])
    expect(options.map((item) => item.providerName)).toEqual(['Orca · 研发（pkg00001）', 'Orca · 研发（pkg00002）'])
    expect(draftModelId(options, undefined, 'default/x')).toBe('default/x')
    expect(draftModelId(options, model.modelId, 'default/x')).toBe(model.modelId)
    expect(draftModelId(conversationModels([], [other]), model.modelId, 'default/x')).toBe(model.modelId)
    expect(draftModelId([], model.modelId, 'default/x')).toBe(model.modelId)
  })

  it('对话模型保留套餐声明的档位和默认值，不补上未声明的 off', () => {
    const options = conversationModels([], [{ ...model, capabilities: ['vision', 'reasoning'],
      thinkingLevels: ['medium', 'high', 'max'], defaultThinkingLevel: 'medium' }])
    expect(options[0]).toMatchObject({ thinkingLevels: ['medium', 'high', 'max'], defaultThinkingLevel: 'medium' })
  })

  it('同名自定义提供商优先，停用后也不会选中套餐模型', () => {
    expect(isOrcaSelection(model.modelId, [custom])).toBe(false)
    const options = conversationModels([custom], [model])
    expect(options).toHaveLength(1)
    expect(options[0]).toMatchObject({ compositeId: model.modelId, providerName: '自定义', supportsImages: false })
    const disabled = [{ ...custom, enabled: false }]
    expect(conversationModels(disabled, [model])).toEqual([])
    expect(draftModelId([], model.modelId, 'default/x', disabled)).toBe('default/x')
  })
})
