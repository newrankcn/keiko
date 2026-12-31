import { Bot, ChevronDown, Shield } from 'lucide-react'
import type { AccessMode } from '@keiko/protocol/domain'
import type { AgentSummary } from '../../models/types.js'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip.js'

interface PromptAgentSelectProps {
  agents: readonly AgentSummary[]
  currentAgent?: AgentSummary | null
  defaultAgentId?: string
  permissionMode?: AccessMode | null
  effectiveAccessMode?: AccessMode
  isSandbox: boolean
  allowMcp: boolean
  disabled: boolean
  onSelectAgent?: (agentId: string) => void
}

/** 已知名称优先；默认智能体未命名时不向用户显示内部 ID。 */
function agentLabel(agent: AgentSummary, defaultAgentId?: string): string {
  return agent.name || (agent.id === defaultAgentId ? '默认智能体' : agent.id)
}

/** 保留原生智能体菜单；访问模式只用于胶囊配色和说明，不授权目录或工具。 */
export function PromptAgentSelect({
  agents, currentAgent, defaultAgentId, permissionMode, effectiveAccessMode, isSandbox, allowMcp, disabled, onSelectAgent,
}: PromptAgentSelectProps) {
  const selected = currentAgent ?? agents.find((agent) => agent.id === defaultAgentId) ?? agents[0]
  const selectedId = selected?.id ?? ''
  const name = selected ? agentLabel(selected, defaultAgentId) : '默认智能体'
  const unavailable = disabled || !onSelectAgent || agents.length === 0
  const mode = effectiveAccessMode ?? permissionMode ?? selected?.accessMode ?? 'auto'
  const accessLabel = isSandbox
    ? (allowMcp ? (mode === 'full' ? 'MCP 免审批' : 'MCP 按需审批') : undefined)
    : (mode === 'full' ? '完全访问' : '自动访问')
  const warning = mode === 'full' && accessLabel !== undefined
  const summary = accessLabel ? `${name} · ${accessLabel}` : name
  const hasSelectedOption = agents.some((agent) => agent.id === selectedId)

  return <Tooltip>
    <TooltipTrigger asChild>
      <div
        role={unavailable ? 'group' : undefined}
        tabIndex={unavailable ? 0 : undefined}
        aria-label={unavailable ? summary : undefined}
        className={`relative inline-flex h-7 min-w-0 max-w-44 items-center gap-1 rounded-full border pl-2.5 pr-2 text-[12px] font-medium text-foreground/85 outline-none transition-[border-color,background-color] duration-150 focus-within:ring-2 focus-within:ring-ring/30 ${
          warning
            ? `border-destructive/35 bg-destructive-muted ${unavailable ? '' : 'hover:border-destructive/50'}`
            : `border-border bg-secondary/60 ${unavailable ? '' : 'hover:border-border-strong hover:bg-secondary'}`
        }`}
      >
        {warning ? <Shield aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
          : <Bot aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
        <span aria-hidden="true" className="min-w-0 truncate">{name}</span>
        <ChevronDown aria-hidden="true" className={`size-3 shrink-0 text-muted-foreground ${unavailable ? 'opacity-40' : ''}`} />
        <select
          aria-label={`选择智能体：${summary}`}
          aria-hidden={unavailable ? true : undefined}
          value={selectedId}
          disabled={unavailable}
          onChange={(event) => {
            if (event.target.value !== selectedId) onSelectAgent?.(event.target.value)
          }}
          className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:pointer-events-none"
        >
          {!hasSelectedOption && <option value={selectedId} hidden>{name}</option>}
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agentLabel(agent, defaultAgentId)}</option>)}
        </select>
      </div>
    </TooltipTrigger>
    <TooltipContent side="top">{summary}{isSandbox && accessLabel ? '（不开放宿主访问）' : ''}</TooltipContent>
  </Tooltip>
}
