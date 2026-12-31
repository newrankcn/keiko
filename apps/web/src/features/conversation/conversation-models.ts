import { isOrcaModelId, parseOrcaModelId } from '@keiko/protocol/domain'
import type { ModelProviderView, OrcaModelOption } from '@keiko/protocol/gateway'
import type { AvailableModelOption } from './PromptComposer.js'

/** 已有自定义提供商（含停用项）优先；仅凭 orca- 前缀不能推断请求的计费来源。 */
export function isOrcaSelection(id: string | undefined, providers: readonly ModelProviderView[]): boolean {
  if (!isOrcaModelId(id)) return false
  const providerId = id.slice(0, id.indexOf('/'))
  return !providers.some((provider) => provider.id === providerId)
}

/** 只合并对话选项，不构造可编辑提供商。不同套餐即使同名也使用独立的模型分组。 */
export function conversationModels(providers: readonly ModelProviderView[], orca: readonly OrcaModelOption[]): AvailableModelOption[] {
  const options: AvailableModelOption[] = []
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (!model.enabled) continue
      options.push({
        compositeId: `${provider.id}/${model.id}`,
        label: model.name || model.id,
        providerName: provider.name || provider.id,
        supportsImages: model.capabilities.includes('vision'),
        contextWindow: model.contextWindow,
        capabilities: model.capabilities,
        thinkingLevels: model.thinkingLevels,
        defaultThinkingLevel: model.defaultThinkingLevel,
      })
    }
  }
  const names = new Map<string, Set<string>>()
  const packages = orca.filter((model) => isOrcaSelection(model.modelId, providers))
  for (const model of packages) {
    const ref = parseOrcaModelId(model.modelId)!
    const ids = names.get(model.packageName) ?? new Set<string>()
    ids.add(ref.packageId)
    names.set(model.packageName, ids)
  }
  for (const model of packages) {
    const ref = parseOrcaModelId(model.modelId)!
    const suffix = names.get(model.packageName)!.size > 1 ? `（${ref.packageId}）` : ''
    options.push({
      compositeId: model.modelId, label: model.name, providerName: `Orca · ${model.packageName}${suffix}`,
      supportsImages: model.capabilities.includes('vision'), contextWindow: model.contextWindow, capabilities: model.capabilities,
      thinkingLevels: model.thinkingLevels, defaultThinkingLevel: model.defaultThinkingLevel,
    })
  }
  return options
}

/** 保留失效的显式套餐选择，等待用户重选，不因目录加载中、换号或请求失败而改用另一计费模型。 */
export function draftModelId(options: readonly AvailableModelOption[], last?: string, agentDefault?: string,
  providers: readonly ModelProviderView[] = []): string | undefined {
  return isOrcaSelection(last, providers) || options.some((model) => model.compositeId === last) ? last : agentDefault
}
