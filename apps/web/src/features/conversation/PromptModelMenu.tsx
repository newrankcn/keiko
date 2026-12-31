import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { ThinkingLevel } from '@keiko/protocol/domain'
import type { AvailableModelOption } from './PromptComposer.js'
import { THINKING_LEVEL_LABELS } from '../../models/gateway/thinking-labels.js'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js'

/** 复用输入区现有模型与推理等级选择回调，不另行保存配置。 */
interface PromptModelMenuProps {
  /** 上下文键变化时自动收起浮层，无需卸载重建按钮本身。 */
  contextKey?: string
  models: readonly AvailableModelOption[]
  currentModelId: string
  modelLabel: string
  /** 当前模型所属供应商，与模型名同行展示以区分同名模型。 */
  providerName?: string
  thinkingLevels: readonly ThinkingLevel[]
  thinkingLevel?: ThinkingLevel
  disabled: boolean
  onOpen?: () => void
  loading?: boolean
  onSelectModel?: (modelId: string) => void | Promise<void>
  onSelectThinkingLevel: (level: ThinkingLevel) => void
}

/** 同一入口下分别选择供应商模型和推理等级，焦点与浮层避让交给 Radix。 */
export function PromptModelMenu({
  contextKey, models, currentModelId, modelLabel, providerName, thinkingLevels, thinkingLevel, disabled,
  onSelectModel, onSelectThinkingLevel, onOpen, loading,
}: PromptModelMenuProps) {
  const [open, setOpen] = useState(false)
  const canSelectModel = models.length > 0 && Boolean(onSelectModel)
  const canSelectThinking = thinkingLevels.some((level) => level !== 'off')
  const unavailable = disabled || (!canSelectModel && !canSelectThinking && !onOpen)
  const thinkingLabel = thinkingLevel ? THINKING_LEVEL_LABELS[thinkingLevel] : '关闭'
  const displayName = providerName ? `${providerName} / ${modelLabel}` : modelLabel
  const triggerLabel = canSelectThinking ? `${displayName}，${thinkingLabel}` : displayName
  const triggerTitle = currentModelId && currentModelId !== displayName ? `${triggerLabel}\n${currentModelId}` : triggerLabel

  useEffect(() => {
    if (unavailable) setOpen(false)
  }, [unavailable])

  useEffect(() => {
    setOpen(false)
  }, [contextKey, currentModelId])

  // 按供应商 ID 分组，保留配置顺序并区分同名供应商。
  const providers = new Map<string, { name: string; models: AvailableModelOption[] }>()
  for (const model of models) {
    const providerId = model.compositeId.split('/', 1)[0]
    const group = providers.get(providerId)
    if (group) group.models.push(model)
    else providers.set(providerId, { name: model.providerName, models: [model] })
  }

  return (
    <DropdownMenu modal={false} open={open && !unavailable} onOpenChange={(next) => {
      setOpen(next)
      if (next) onOpen?.()
    }}>
      <DropdownMenuTrigger type="button" disabled={unavailable} title={triggerTitle}
        aria-label={`模型与推理设置：${triggerLabel}`}
        className={`group flex h-7 max-w-[320px] items-center gap-1.5 rounded-full border border-border bg-secondary/60 px-3 text-[12px] font-medium text-foreground/85 transition-[transform,border-color,background-color] duration-150 ease-[var(--ease-keiko-out)] hover:border-border-strong hover:bg-secondary active:scale-[0.98] motion-reduce:active:scale-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-default disabled:opacity-50 ${
          canSelectThinking ? 'min-w-24' : 'min-w-14'
        }`}>
        <span className="min-w-0 truncate">
          {providerName && <span className="text-muted-foreground">{providerName}<span className="px-1 text-border-strong" aria-hidden="true">/</span></span>}
          {modelLabel}
        </span>
        {canSelectThinking && <><span className="text-border-strong" aria-hidden="true">|</span><span className="shrink-0 whitespace-nowrap text-muted-foreground">{thinkingLabel}</span></>}
        <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground transition-transform duration-200 ease-[var(--ease-keiko-spring)] group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="w-[min(16rem,46vw)]">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={!canSelectModel}>
            <span className="shrink-0 font-semibold">模型</span>
            <span className="ml-auto min-w-0 truncate text-muted-foreground" title={displayName}>
              {canSelectModel ? displayName : loading ? '正在加载…' : '暂无可用模型'}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label="选择模型" className="w-[18.75rem]">
            <DropdownMenuRadioGroup value={currentModelId} onValueChange={(value) => {
              if (value !== currentModelId) void onSelectModel?.(value)
            }}>
              {Array.from(providers, ([providerId, provider]) => (
                <DropdownMenuGroup key={providerId} aria-label={provider.name} className="border-t border-border py-1 first:border-t-0 first:pt-0 last:pb-0">
                  <DropdownMenuLabel className="truncate px-3 py-2 text-[12px] font-medium text-muted-foreground" title={provider.name}>
                    {provider.name}
                  </DropdownMenuLabel>
                  {provider.models.map((model) => (
                    <DropdownMenuRadioItem key={model.compositeId} value={model.compositeId} title={model.compositeId}>
                      <span className="min-w-0 flex-1 truncate">{model.label}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuGroup>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={!canSelectThinking}>
            <span className="shrink-0 font-semibold">推理强度</span>
            <span className="ml-auto min-w-0 truncate text-muted-foreground">{canSelectThinking ? thinkingLabel : '不可用'}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label="选择推理强度" className="w-44">
            <DropdownMenuRadioGroup value={thinkingLevel} onValueChange={(value) => {
              const level = thinkingLevels.find((option) => option === value)
              if (level !== undefined) onSelectThinkingLevel(level)
            }}>
              {thinkingLevels.map((level) => (
                <DropdownMenuRadioItem key={level} value={level}>
                  <span className="min-w-0 flex-1 truncate">{THINKING_LEVEL_LABELS[level]}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
