/** 从模型 ID 生成默认显示名称：连字符分词、各段首字母大写，保留小数点。 */
export function formatModelName(modelId: string): string {
  return modelId.trim().split('-').filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** 已部署旧配置缺失 maxOutputTokens 时的兼容默认值，以及远端发现缺失输出上限时的默认导入值。 */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 128_000

/** 校验单次模型响应的最大输出 Token 上限；只接受安全正整数。 */
export function isValidMaxOutputTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** 与 Pi 原生运行时一致的模型思考等级。 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
/** Claude 思考请求的原生协议模式。 */
export type ThinkingMode = 'adaptive' | 'budget'

/**
 * OpenAI Responses 推理摘要请求模式；仅 `openai-responses` 协议生效。
 * `off` 表示请求体省略 `reasoning.summary`，供应商不返回推理摘要；`auto` 交由 Pi 按现有逻辑请求摘要。
 */
export type ReasoningSummary = 'off' | 'auto'

/** 校验外部输入的推理摘要模式；不接受未知字符串或空值。 */
export function isReasoningSummary(value: unknown): value is ReasoningSummary {
  return value === 'off' || value === 'auto'
}

/**
 * OpenAI 提示词缓存键（`prompt_cache_key`）发送策略；仅 `openai-responses` 与 `openai-chat-completions` 协议生效。
 * `auto` 沿用 Pi 默认（仅官方域名自动发送），`enabled` 强制发送，`disabled` 强制省略。
 */
export const PROMPT_CACHE_KEY_MODES = ['auto', 'enabled', 'disabled'] as const
export type PromptCacheKeyMode = (typeof PROMPT_CACHE_KEY_MODES)[number]

/** 校验外部输入的提示词缓存键模式；不接受未知字符串或空值。 */
export function isPromptCacheKeyMode(value: unknown): value is PromptCacheKeyMode {
  return value === 'auto' || value === 'enabled' || value === 'disabled'
}

export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

/** 校验外部输入的思考等级；不接受未知字符串或空值。 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
}

/** 只从 thinkingLevels 读取可选等级；缺省或空列表表示关闭应用控制的思考。 */
export function getModelThinkingLevels(model: { capabilities: readonly string[]; thinkingLevels?: readonly ThinkingLevel[] }): ThinkingLevel[] {
  return model.thinkingLevels?.length ? [...model.thinkingLevels] : ['off']
}

/** 缺省沿用 Pi 的中等级；未提供中等级时使用首个已配置等级。 */
export function getDefaultThinkingLevel(model: { capabilities: readonly string[]; thinkingLevels?: readonly ThinkingLevel[]; defaultThinkingLevel?: ThinkingLevel }): ThinkingLevel {
  const levels = getModelThinkingLevels(model)
  return model.defaultThinkingLevel ?? (levels.includes('medium') ? 'medium' : levels[0] ?? 'off')
}
