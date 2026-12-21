import { KEIKO_UPDATE_STAGES } from '@keiko/protocol/gateway'
import type { KeikoUpdateStage } from '@keiko/protocol/gateway'
import type { UpdateSnapshot } from './system-updates.js'

const serviceStageLabels: Record<KeikoUpdateStage, string> = {
  preparing: '准备更新', checking: '检查版本', installing: '下载并安装',
  staging: '校验更新文件', restarting: '切换并重启服务', verifying: '确认更新结果',
}
const desktopStageLabels: Record<KeikoUpdateStage, string> = {
  ...serviceStageLabels,
  checking: '下载并校验更新包', installing: '准备应用文件',
  staging: '等待原应用退出', restarting: '替换并重新打开应用',
}

/** 入口与详情使用相同的阶段名称，桌面更新按整个应用而非 Gateway 描述。 */
export function getSystemUpdateStageLabel(stage: KeikoUpdateStage, desktop: boolean): string {
  return (desktop ? desktopStageLabels : serviceStageLabels)[stage]
}

type RingStageState = 'pending' | 'completed' | 'current' | 'failed'
type SystemUpdateActivity =
  | { kind: 'indeterminate'; label: string }
  | { kind: 'stages'; label: string; stages: ReadonlyArray<{ stage: KeikoUpdateStage; state: RingStageState }> }

/** 只用执行器记录的阶段填充圆环。断线时保留上次进度，执行器退出前不将最后阶段涂满。 */
export function getSystemUpdateActivity({ settings, status, submitting, connectionLost }:
  Pick<UpdateSnapshot, 'settings' | 'status' | 'submitting' | 'connectionLost'>): SystemUpdateActivity | null {
  if (!status?.active && !submitting && !connectionLost) return null

  // 连接中断或提交期间，不能把不活跃的历史操作当成当前进度。
  const operation = status?.active ? status.operation : null
  const label = connectionLost ? '等待重连' : operation
    ? operation.state === 'running' ? '正在更新' : '正在收尾'
    : submitting ? '正在提交更新' : '等待确认更新状态'
  const latest = operation?.progress.at(-1)
  if (!operation || !latest) return { kind: 'indeterminate', label }

  const recorded = new Set(operation.progress.map(({ stage }) => stage))
  const failed = operation.state === 'failed' || operation.state === 'interrupted'
  const desktop = operation.candidate ? operation.candidate.manifest.kind === 'desktop' : settings?.product === 'desktop'
  const step = connectionLost || operation.state !== 'running' ? '最后步骤' : '当前步骤'
  return {
    kind: 'stages',
    label: `${label} · ${step}：${getSystemUpdateStageLabel(latest.stage, desktop)}`,
    stages: KEIKO_UPDATE_STAGES.map((stage) => ({
      stage,
      state: !recorded.has(stage) ? 'pending' : stage !== latest.stage ? 'completed' : failed ? 'failed' : 'current',
    })),
  }
}
