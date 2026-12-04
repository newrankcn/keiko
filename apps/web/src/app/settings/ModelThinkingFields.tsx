import { THINKING_LEVELS, type ReasoningSummary, type ThinkingLevel, type ThinkingMode } from '@keiko/protocol/domain'

import { THINKING_LEVEL_LABELS } from '../../models/gateway/thinking-labels.js'

/** 编辑可选思考等级；Claude 的协议模式与 OpenAI 推理摘要各自独立于等级选择。 */
export function ModelThinkingFields({ levels, defaultLevel, mode, isClaude, reasoningSummary, isOpenAIResponses, loading, error, onChange, onModeChange, onReasoningSummaryChange }: {
  levels: ThinkingLevel[]
  defaultLevel: ThinkingLevel
  mode?: ThinkingMode
  isClaude: boolean
  reasoningSummary: ReasoningSummary
  isOpenAIResponses: boolean
  loading: boolean
  error: string | null
  onChange: (levels: ThinkingLevel[], defaultLevel: ThinkingLevel) => void
  onModeChange: (mode: ThinkingMode) => void
  onReasoningSummaryChange: (summary: ReasoningSummary) => void
}) {
  const available: readonly ThinkingLevel[] = levels.length ? levels : ['off']
  return (
    <div className="space-y-2">
      {isClaude && (
        <label className="flex items-center gap-2 text-xs">
          思考模式
          <select aria-label="Claude 思考模式" value={mode ?? ''} disabled={loading}
            onChange={(event) => onModeChange(event.target.value as ThinkingMode)}
            className="rounded border border-border bg-background px-2 py-1">
            <option value="" disabled>请选择思考模式</option>
            <option value="adaptive">自适应（Adaptive）</option>
            <option value="budget">预算（Budget）</option>
          </select>
        </label>
      )}
      {isOpenAIResponses && (
        <label className="flex items-center gap-2 text-xs">
          推理摘要
          <select aria-label="OpenAI 推理摘要" value={reasoningSummary} disabled={loading}
            onChange={(event) => onReasoningSummaryChange(event.target.value as ReasoningSummary)}
            className="rounded border border-border bg-background px-2 py-1">
            <option value="off">关闭</option>
            <option value="auto">自动</option>
          </select>
        </label>
      )}
      <span className="block text-[12px] font-medium">思考等级</span>
      <div className="flex flex-wrap gap-3">
        {THINKING_LEVELS.map((level) => (
          <label key={level} className="flex items-center gap-1 text-xs">
            <input type="checkbox" checked={levels.includes(level)}
              disabled={loading}
              onChange={(event) => {
                const next = THINKING_LEVELS.filter((item) => item === level ? event.target.checked : levels.includes(item))
                onChange(next, next.includes(defaultLevel) ? defaultLevel : next[0] ?? 'off')
              }} />
            {THINKING_LEVEL_LABELS[level]}
          </label>
        ))}
      </div>
      <label className="flex items-center gap-2 text-xs">
        默认等级
        <select value={available.includes(defaultLevel) ? defaultLevel : available[0]} disabled={loading}
          onChange={(event) => onChange(levels, event.target.value as ThinkingLevel)}
          className="rounded border border-border bg-background px-2 py-1">
          {available.map((level) => <option key={level} value={level}>{THINKING_LEVEL_LABELS[level]}</option>)}
        </select>
      </label>
      <p className="text-xs text-muted-foreground">{loading ? '正在填充模型思考设置…' : error ?? '已知模型自动填充；可按供应商实际支持情况调整，全部取消时关闭思考。'}</p>
    </div>
  )
}
