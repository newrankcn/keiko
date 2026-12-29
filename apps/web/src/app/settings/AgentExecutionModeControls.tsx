import {
  resolveAgentToolCapabilities,
  type AgentExecutionMode,
  type AgentToolCapabilities,
  type ResolvedAgentToolCapabilities,
} from '@keiko/protocol/domain'
import { AlertTriangle, Box, Laptop, Loader2, RefreshCw, Wrench } from 'lucide-react'
import { Badge } from '../../ui/badge.js'
import type { SandboxSelectionState } from '../../models/gateway/capabilities-store.js'

interface ExecutionModeRadioGroupProps {
  /** 单选分组唯一 name，避免页面同时存在对话框与详情页时相互干扰。 */
  name: string
  /** 当前表单选中的执行模式。 */
  value: AgentExecutionMode
  /** 服务端已持久化的执行模式（新增场景省略）。 */
  persistedMode?: AgentExecutionMode
  sandboxState: SandboxSelectionState
  disabled?: boolean
  onChange: (mode: AgentExecutionMode) => void
  /** Linux 自检未通过时可选提供的内联重新自检回调（仅 system:manage 传入）。 */
  onReprobe?: () => void
  /** 是否正在重新自检。 */
  reprobing?: boolean
}

/**
 * 新增智能体与智能体详情共用的「执行模式：本机 / 沙盒」单选控件。
 * 严格使用原生 disabled 属性，确保鼠标、标签点击和键盘方向键均无法选中禁用项，
 * 并紧邻「沙盒」选项直接展示不可用原因。
 */
export function ExecutionModeRadioGroup({
  name,
  value,
  persistedMode,
  sandboxState,
  disabled = false,
  onChange,
  onReprobe,
  reprobing = false,
}: ExecutionModeRadioGroupProps) {
  const sandboxDisabled = disabled || !sandboxState.selectable
  const persistedUnavailableSandbox = persistedMode === 'sandbox' && !sandboxState.selectable
  const draftInvalidSandbox = persistedMode !== 'sandbox' && value === 'sandbox' && !sandboxState.selectable

  return (
    <fieldset disabled={disabled} className="space-y-2.5">
      <legend className="sr-only">选择智能体的执行模式</legend>

      <label
        className={`flex items-start gap-3 rounded-lg border p-3 transition-colors ${
          disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
        } ${value === 'host' ? 'border-primary/40 bg-primary/5' : 'border-border'}`}
      >
        <input
          type="radio"
          name={name}
          value="host"
          checked={value === 'host'}
          disabled={disabled}
          onChange={() => onChange('host')}
          className="mt-0.5 accent-primary"
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-[13px] font-medium">
            <Laptop className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>本机</span>
          </span>
          <span className="mt-1 block text-xs leading-5 text-muted-foreground">
            在 Gateway 宿主机上按目录授权和工具策略运行，跨平台可用，支持工作区文件、终端、Git 与 Skill。
          </span>
        </span>
      </label>

      <div
        aria-disabled={sandboxDisabled || undefined}
        className={`rounded-lg border p-3 transition-colors ${
          sandboxDisabled
            ? 'border-border/70 bg-muted/40 text-muted-foreground'
            : value === 'sandbox'
              ? 'border-primary/40 bg-primary/5'
              : 'border-border'
        }`}
      >
        <label className={`flex items-start gap-3 ${sandboxDisabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
          <input
            type="radio"
            name={name}
            value="sandbox"
            checked={value === 'sandbox'}
            disabled={sandboxDisabled}
            onChange={() => {
              if (!sandboxDisabled) onChange('sandbox')
            }}
            className="mt-0.5 accent-primary disabled:cursor-not-allowed"
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
              <Box className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{persistedUnavailableSandbox ? '沙盒（不可用）' : '沙盒'}</span>
              {persistedUnavailableSandbox && (
                <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                  当前不可用
                </Badge>
              )}
            </span>
            <span className="mt-1 block text-xs leading-5 text-muted-foreground">
              每个会话独立隔离且断网运行 Python，读取本会话只读文件并生成图表或报告；不绑定宿主目录，不开放宿主终端与文件工具。
            </span>
          </span>
        </label>
        {!sandboxState.selectable && (
          <div
            role={sandboxState.kind === 'error' ? 'alert' : 'status'}
            className={`ml-6 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs leading-5 ${
              sandboxState.kind === 'loading'
                ? 'bg-secondary/70 text-muted-foreground'
                : 'bg-warning-muted/70 text-warning'
            }`}
          >
            <span className="flex min-w-0 flex-1 items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{sandboxState.reason}</span>
            </span>
            {onReprobe && (
              <button
                type="button"
                disabled={reprobing}
                onClick={onReprobe}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-current/30 bg-background/80 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-background disabled:opacity-60"
              >
                {reprobing ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3 w-3" aria-hidden="true" />}
                {reprobing ? '自检中…' : '重新自检'}
              </button>
            )}
          </div>
        )}
      </div>

      {persistedUnavailableSandbox && value === 'sandbox' && (
        <p className="rounded-md border border-warning/30 bg-warning-muted/40 px-3 py-2 text-xs leading-5 text-warning">
          当前智能体已保留既有「沙盒」配置，不会自动改为本机执行；历史会话仍可查看和下载报告，但无法继续运行。仅当您主动切换为「本机」并保存后，后续新会话才会使用本机模式。
        </p>
      )}
      {draftInvalidSandbox && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs leading-5 text-destructive">
          服务端沙盒能力已不可用，当前草稿中的「沙盒」选择无法保存。请恢复服务端能力后重试，或显式切换为「本机」。
        </p>
      )}
    </fieldset>
  )
}

interface ToolCapabilityItem {
  key: keyof ResolvedAgentToolCapabilities
  label: string
  description: string
}

const TOOL_CAPABILITY_ITEMS: readonly ToolCapabilityItem[] = [
  {
    key: 'mcp',
    label: 'MCP 业务工具',
    description: '允许发现并调用已启用的原生 MCP 工具（mcp_search 及业务取数工具）；沙盒大结果自动存为会话只读文件。',
  },
  {
    key: 'memoryRead',
    label: '记忆检索',
    description: '允许检索智能体知识记忆与口径文档（memory_search / memory_get / memory_explain）；沙盒模式历史召回仅限当前会话。',
  },
  {
    key: 'memoryWrite',
    label: '记忆写入',
    description: '允许写入或删除智能体共享长期记忆（memory_write / memory_delete）；数据分析沙盒默认关闭以防跨会话写入。',
  },
  {
    key: 'todo',
    label: '任务进度清单',
    description: '允许维护本会话的步骤与分析进度（todo_write / todo_read）。',
  },
  {
    key: 'question',
    label: '交互式提问卡片',
    description: '允许任务中途向用户弹出选项/输入提问卡片（question）；无交互自动化或纯报告场景建议关闭。',
  },
]

interface AgentToolCapabilitiesChecklistProps {
  executionMode: AgentExecutionMode
  value: ResolvedAgentToolCapabilities
  disabled?: boolean
  onChange: (next: ResolvedAgentToolCapabilities) => void
}

/** 新增智能体与详情页共用的「可用工具」能力组勾选面板。 */
export function AgentToolCapabilitiesChecklist({
  executionMode,
  value,
  disabled = false,
  onChange,
}: AgentToolCapabilitiesChecklistProps) {
  return (
    <fieldset disabled={disabled} className="space-y-2.5">
      <legend className="sr-only">配置智能体可用工具能力组</legend>
      {executionMode === 'sandbox' && (
        <div className="flex items-start gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs leading-5 text-muted-foreground">
          <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            沙盒模式始终启用 <code className="font-mono text-foreground">sandbox_python</code> 与{' '}
            <code className="font-mono text-foreground">sandbox_files</code>；宿主文件、Shell、网络、Vault、计划与扩展工具由隔离边界强制禁用。
          </span>
        </div>
      )}
      <div className="space-y-2">
        {TOOL_CAPABILITY_ITEMS.map((item) => {
          const checked = value[item.key]
          return (
            <label
              key={item.key}
              className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors ${
                disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
              } ${checked ? 'border-primary/35 bg-primary/5' : 'border-border'}`}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={(event) => onChange({ ...value, [item.key]: event.target.checked })}
                className="mt-0.5 accent-primary"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium">{item.label}</span>
                <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">{item.description}</span>
              </span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

/** 比较两组已解析的工具能力是否完全一致。 */
export function areToolCapabilitiesEqual(
  left: ResolvedAgentToolCapabilities,
  right: ResolvedAgentToolCapabilities,
): boolean {
  return left.mcp === right.mcp &&
    left.memoryRead === right.memoryRead &&
    left.memoryWrite === right.memoryWrite &&
    left.todo === right.todo &&
    left.question === right.question
}

/** 按目标执行模式解析完整工具能力，供表单草稿初始化使用。 */
export function toResolvedToolCapabilities(
  executionMode: AgentExecutionMode,
  configured?: AgentToolCapabilities,
): ResolvedAgentToolCapabilities {
  return resolveAgentToolCapabilities(executionMode, configured)
}

/** 生成已启用工具能力组的简短中文摘要，供折叠态展示。 */
export function summarizeToolCapabilities(value: ResolvedAgentToolCapabilities): string {
  const enabled = TOOL_CAPABILITY_ITEMS.filter((item) => value[item.key]).map((item) => item.label)
  if (enabled.length === 0) return '已关闭全部可选工具'
  return `已启用：${enabled.join('、')}`
}
