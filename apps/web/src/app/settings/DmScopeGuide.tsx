import type { DmScope } from '@keiko/protocol'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { CircleQuestionMark } from 'lucide-react'
import { Badge } from '../../ui/badge.js'
import { cn } from '../../ui/utils.js'

interface SourceNode {
  label: string
  centerY: number
  color: string
  ringOnly?: boolean
}

interface TargetBox {
  y: number
  height: number
  title: string
  subtitle?: string
  color: string
  centerY: number
}

interface FlowPath {
  d: string
  color: string
  begin: string
}

interface ScopeDiagramSpec {
  scope: DmScope
  title: string
  summary: string
  targets: readonly TargetBox[]
  paths: readonly FlowPath[]
}

const SOURCES: readonly SourceNode[] = [
  { label: '张三 · 机器人 A', centerY: 12, color: 'var(--brand-accent)' },
  { label: '张三 · 机器人 B', centerY: 38, color: 'var(--brand-accent)', ringOnly: true },
  { label: '李四 · 机器人 A', centerY: 64, color: 'var(--success)' },
]

const SPECS: readonly ScopeDiagramSpec[] = [
  {
    scope: 'main',
    title: '不隔离（共享上下文）',
    summary: '不同用户与不同机器人的私聊全部汇入同一个主会话。',
    targets: [
      { y: 18, height: 40, centerY: 38, title: '共享主会话', subtitle: '3 条消息共用 1 份上下文', color: 'var(--brand-accent)' },
    ],
    paths: [
      { d: 'M 118 12 C 176 12, 186 38, 244 38', color: 'var(--brand-accent)', begin: '0s' },
      { d: 'M 118 38 C 176 38, 186 38, 244 38', color: 'var(--brand-accent)', begin: '-0.8s' },
      { d: 'M 118 64 C 176 64, 186 38, 244 38', color: 'var(--success)', begin: '-1.6s' },
    ],
  },
  {
    scope: 'per-channel-peer',
    title: '按渠道和用户隔离',
    summary: '按人隔离；同一用户找不同企微机器人仍共享上下文。',
    targets: [
      { y: 4, height: 38, centerY: 23, title: '张三的企微会话', subtitle: '机器人 A / B 共享', color: 'var(--brand-accent)' },
      { y: 48, height: 24, centerY: 60, title: '李四的企微会话', color: 'var(--success)' },
    ],
    paths: [
      { d: 'M 118 12 C 176 12, 186 23, 244 23', color: 'var(--brand-accent)', begin: '0s' },
      { d: 'M 118 38 C 176 38, 186 23, 244 23', color: 'var(--brand-accent)', begin: '-1.1s' },
      { d: 'M 118 64 C 176 64, 186 60, 244 60', color: 'var(--success)', begin: '-0.55s' },
    ],
  },
  {
    scope: 'per-account-channel-peer',
    title: '按机器人和用户隔离',
    summary: '每个“用户 × 机器人”组合拥有独立会话，互不串上下文。',
    targets: [
      { y: 2, height: 20, centerY: 12, title: '张三 × 机器人 A', color: 'var(--brand-accent)' },
      { y: 28, height: 20, centerY: 38, title: '张三 × 机器人 B', color: 'var(--brand-accent)' },
      { y: 54, height: 20, centerY: 64, title: '李四 × 机器人 A', color: 'var(--success)' },
    ],
    paths: [
      { d: 'M 118 12 L 244 12', color: 'var(--brand-accent)', begin: '0s' },
      { d: 'M 118 38 L 244 38', color: 'var(--brand-accent)', begin: '-0.8s' },
      { d: 'M 118 64 L 244 64', color: 'var(--success)', begin: '-1.6s' },
    ],
  },
]

/** 智能体路由的 dmScope 悬停动画引导；使用 Portal 防止被外层滚动容器裁剪。 */
export function DmScopeGuide({ activeScopes = [] }: { activeScopes?: readonly DmScope[] }) {
  return (
    <TooltipPrimitive.Root delayDuration={120}>
      <TooltipPrimitive.Trigger asChild>
        <span
          role="button"
          tabIndex={0}
          aria-label="查看私聊会话范围（dmScope）运行逻辑"
          className="inline-flex h-5 w-5 cursor-help items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CircleQuestionMark className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side="right"
          align="start"
          sideOffset={8}
          collisionPadding={16}
          className={cn(
            'z-50 w-[448px] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover/95 p-3.5 text-popover-foreground shadow-[var(--shadow-keiko-float)] backdrop-blur-md',
            '[transform-origin:var(--radix-tooltip-content-transform-origin)] data-[state=delayed-open]:animate-keiko-popover-in data-[state=instant-open]:animate-keiko-popover-in data-[state=closed]:animate-keiko-popover-out',
          )}
        >
          <div className="mb-2.5 space-y-0.5">
            <p className="text-xs font-semibold text-foreground">私聊会话范围（dmScope）运行逻辑</p>
            <p className="text-[11px] leading-4 text-muted-foreground">对比 3 条私聊消息在不同策略下如何进入智能体上下文（群聊始终按群独立）。</p>
          </div>
          <div className="space-y-2">
            {SPECS.map((spec) => {
              const active = activeScopes.includes(spec.scope)
              return (
                <div
                  key={spec.scope}
                  className={cn(
                    'rounded-lg border p-2.5 transition-colors',
                    active ? 'border-brand-accent/45 bg-brand-accent/5' : 'border-border bg-card/70',
                  )}
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-foreground">{spec.title}</span>
                    <div className="flex items-center gap-1.5">
                      {active && <Badge variant="outline" className="h-4 border-brand-accent/40 px-1.5 text-[10px] text-brand-accent">当前使用</Badge>}
                      <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{spec.scope}</code>
                    </div>
                  </div>
                  <DmScopeDiagram spec={spec} />
                  <p className="mt-1 text-[11px] leading-4 text-muted-foreground">{spec.summary}</p>
                </div>
              )
            })}
          </div>
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}

function DmScopeDiagram({ spec }: { spec: ScopeDiagramSpec }) {
  return (
    <svg
      viewBox="0 0 400 76"
      role="img"
      aria-label={`${spec.title}消息流向示意图`}
      className="block h-auto w-full overflow-visible"
    >
      {/* 左侧消息来源 */}
      {SOURCES.map((source) => (
        <g key={source.label}>
          <rect
            x={2}
            y={source.centerY - 10}
            width={116}
            height={20}
            rx={6}
            fill="var(--secondary)"
            stroke="var(--border)"
            strokeWidth={1}
          />
          <circle
            cx={12}
            cy={source.centerY}
            r={3.2}
            fill={source.ringOnly ? 'var(--secondary)' : source.color}
            stroke={source.color}
            strokeWidth={1.5}
          />
          <text
            x={21}
            y={source.centerY + 3.5}
            fill="var(--foreground)"
            fontSize={10}
            fontFamily="var(--font-sans)"
          >
            {source.label}
          </text>
        </g>
      ))}

      {/* 中间流动连线与动态消息光点 */}
      {spec.paths.map((flow, index) => (
        <g key={index}>
          <path
            d={flow.d}
            fill="none"
            stroke={flow.color}
            strokeWidth={1.5}
            strokeOpacity={0.18}
          />
          <path
            d={flow.d}
            fill="none"
            stroke={flow.color}
            strokeWidth={1.5}
            strokeOpacity={0.55}
            strokeDasharray="4 4"
            className="animate-keiko-flow-dash motion-reduce:animate-none"
          />
          <g className="motion-reduce:hidden">
            <circle r={6} fill={flow.color} opacity={0}>
              <animateMotion dur="2.4s" begin={flow.begin} repeatCount="indefinite" path={flow.d} />
              <animate attributeName="opacity" values="0;0.24;0.24;0" keyTimes="0;0.12;0.86;1" dur="2.4s" begin={flow.begin} repeatCount="indefinite" />
            </circle>
            <circle r={3} fill={flow.color} opacity={0}>
              <animateMotion dur="2.4s" begin={flow.begin} repeatCount="indefinite" path={flow.d} />
              <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur="2.4s" begin={flow.begin} repeatCount="indefinite" />
            </circle>
          </g>
        </g>
      ))}

      {/* 右侧目标会话 */}
      {spec.targets.map((target) => (
        <g key={target.title}>
          <rect
            x={244}
            y={target.y}
            width={154}
            height={target.height}
            rx={7}
            fill="var(--background)"
            stroke={target.color}
            strokeOpacity={0.45}
            strokeWidth={1.1}
          />
          <circle
            cx={255}
            cy={target.subtitle ? target.y + 14 : target.centerY}
            r={3}
            fill={target.color}
            className="animate-pulse motion-reduce:animate-none"
          />
          <text
            x={264}
            y={target.subtitle ? target.y + 17.5 : target.centerY + 3.5}
            fill="var(--foreground)"
            fontSize={10}
            fontWeight={600}
            fontFamily="var(--font-sans)"
          >
            {target.title}
          </text>
          {target.subtitle && (
            <text
              x={264}
              y={target.y + 31}
              fill="var(--muted-foreground)"
              fontSize={9}
              fontFamily="var(--font-sans)"
            >
              {target.subtitle}
            </text>
          )}
        </g>
      ))}
    </svg>
  )
}
