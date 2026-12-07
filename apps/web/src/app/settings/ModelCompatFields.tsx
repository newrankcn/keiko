import type { PromptCacheKeyMode } from '@keiko/protocol/domain'
import type { ModelProviderApi } from '@keiko/protocol/gateway'

/** 表单层工具严格模式选项；default 表示省略配置并跟随 Pi 默认。 */
export type StrictToolsOption = 'default' | 'true' | 'false'
/** 表单层提示词缓存键选项；default 表示省略配置并跟随 Pi 默认。 */
export type PromptCacheKeyOption = 'default' | PromptCacheKeyMode

/** 判断指定协议是否支持 strictTools 兼容开关。 */
export function supportsStrictToolsOption(api?: ModelProviderApi): boolean {
  return api === 'google-generative-ai' || api === 'openai-responses' || api === 'openai-chat-completions'
}

/** 判断指定协议是否支持 promptCacheKeyMode 兼容开关。 */
export function supportsPromptCacheKeyOption(api?: ModelProviderApi): boolean {
  return api === 'openai-responses' || api === 'openai-chat-completions'
}

/** 将持久化的布尔覆盖值转换为表单三态选项。 */
export function toStrictToolsOption(value?: boolean): StrictToolsOption {
  return value === undefined ? 'default' : value ? 'true' : 'false'
}

/** 将表单三态选项还原为持久化布尔值或 undefined。 */
export function fromStrictToolsOption(option: StrictToolsOption): boolean | undefined {
  return option === 'default' ? undefined : option === 'true'
}

/** 将持久化的缓存键模式转换为表单四态选项。 */
export function toPromptCacheKeyOption(value?: PromptCacheKeyMode): PromptCacheKeyOption {
  return value ?? 'default'
}

/** 将表单四态选项还原为持久化模式或 undefined。 */
export function fromPromptCacheKeyOption(option: PromptCacheKeyOption): PromptCacheKeyMode | undefined {
  return option === 'default' ? undefined : option
}

/** 按供应商协议条件渲染可折叠的高级协议兼容选项；无可用选项时不渲染。 */
export function ModelCompatFields({
  api,
  strictTools,
  promptCacheKeyMode,
  disabled,
  defaultOpen,
  onStrictToolsChange,
  onPromptCacheKeyModeChange,
}: {
  api?: ModelProviderApi
  strictTools: StrictToolsOption
  promptCacheKeyMode: PromptCacheKeyOption
  disabled: boolean
  defaultOpen: boolean
  onStrictToolsChange: (value: StrictToolsOption) => void
  onPromptCacheKeyModeChange: (value: PromptCacheKeyOption) => void
}) {
  const showStrictTools = supportsStrictToolsOption(api)
  const showPromptCacheKey = supportsPromptCacheKeyOption(api)
  if (!showStrictTools && !showPromptCacheKey) return null

  return (
    <details open={defaultOpen} className="rounded-md border border-border px-3 py-2">
      <summary className="cursor-pointer select-none text-[12px] font-medium text-foreground">
        高级协议兼容（可选）
      </summary>
      <div className="mt-2.5 space-y-2.5">
        {showStrictTools && (
          <label className="block space-y-1 text-xs">
            <span className="block text-[12px] font-medium text-foreground">工具严格模式（Strict Tools）</span>
            <select
              aria-label="工具严格模式"
              value={strictTools}
              disabled={disabled}
              onChange={(event) => onStrictToolsChange(event.target.value as StrictToolsOption)}
              className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs"
            >
              <option value="default">跟随默认</option>
              <option value="true">强制开启</option>
              <option value="false">强制关闭</option>
            </select>
            <span className="block text-[11px] leading-relaxed text-muted-foreground">
              仅用于代理或改名模型调整工具 Schema 严格校验；官方直连建议保持默认。
            </span>
          </label>
        )}
        {showPromptCacheKey && (
          <label className="block space-y-1 text-xs">
            <span className="block text-[12px] font-medium text-foreground">提示词缓存键（Prompt Cache Key）</span>
            <select
              aria-label="提示词缓存键模式"
              value={promptCacheKeyMode}
              disabled={disabled}
              onChange={(event) => onPromptCacheKeyModeChange(event.target.value as PromptCacheKeyOption)}
              className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs"
            >
              <option value="default">跟随默认</option>
              <option value="auto">自动（仅官方域名发送）</option>
              <option value="enabled">强制开启（兼容中转网关）</option>
              <option value="disabled">强制禁用</option>
            </select>
            <span className="block text-[11px] leading-relaxed text-muted-foreground">
              支持透传缓存键的代理网关可强制开启；不识别 prompt_cache_key 的端点可禁用。
            </span>
          </label>
        )}
      </div>
    </details>
  )
}
