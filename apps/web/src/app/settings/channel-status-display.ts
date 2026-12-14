import type { ChannelAccountSummary } from '@keiko/protocol'
import type { BadgeProps } from '../../ui/badge.js'

/** 渠道账号运行状态中文展示文案。 */
export const CHANNEL_STATUS_LABELS: Record<ChannelAccountSummary['status'], string> = {
  disabled: '已停用',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  degraded: '连接异常',
  misconfigured: '配置异常',
  stopped: '已停止',
}

const CHANNEL_ERROR_CODE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  CHANNEL_AUTH_FAILED: '企业微信认证失败，请检查 Bot ID 和 Secret 是否正确。',
  CHANNEL_CONNECTION_REPLACED: '当前机器人的长连接已在其他实例建立，本机连接已被企业微信服务端断开。',
  CHANNEL_CONNECTION_FAILED: '企业微信长连接建立或维持失败，请检查网络连通性后重试。',
  CHANNEL_CONFIG_INVALID: '账号配置不完整（例如缺少 Bot ID），请补充后保存配置。',
  CHANNEL_ROUTE_INVALID: '账号路由配置无效，请确认已设置可用的“所有消息（默认兜底）”智能体路由。',
  CHANNEL_CREDENTIALS_UNAVAILABLE: '未配置或无法读取机器人 Secret，请重新设置 Secret 并保存。',
  CHANNEL_ACCOUNT_IDENTITY_MISMATCH: '当前认证身份与已保存的机器人配置不一致，请检查账号配置。',
}

/** 渠道运行状态异常告警模型。 */
export interface ChannelStatusAlert {
  readonly tone: 'error' | 'warning'
  readonly title: string
  readonly detail: string | null
  readonly code: string | null
  readonly occurredAt: string | null
}

/** 将渠道账号运行状态映射为离散状态徽章样式。 */
export function getChannelStatusBadgeVariant(
  status: ChannelAccountSummary['status'] | undefined,
): BadgeProps['variant'] {
  if (status === 'connected') return 'success'
  if (status === 'degraded' || status === 'misconfigured') return 'destructive'
  if (status === 'connecting' || status === 'reconnecting') return 'warning'
  return 'secondary'
}

/** 根据账号状态、最近错误码与阻断码生成运行状态卡片的异常说明；健康或停用态返回 null。 */
export function describeChannelStatusAlert(
  status: ChannelAccountSummary | undefined,
): ChannelStatusAlert | null {
  if (!status || status.status === 'connected' || status.status === 'disabled') return null

  const code = status.lastErrorCode ?? status.ingressBlockedCode ?? status.deliveryBlockedCode ?? status.queueBlockedCode
  const detail = status.lastErrorMessage?.trim() || null
  const occurredAt = status.lastErrorAt ?? null

  if (status.status === 'connecting') {
    if (!status.lastErrorCode && !detail) return null
    return {
      tone: 'warning',
      title: describeCode(status.lastErrorCode, '正在重新连接企业微信，最近一次连接出现异常。'),
      detail,
      code: status.lastErrorCode,
      occurredAt,
    }
  }

  if (status.status === 'reconnecting') {
    return {
      tone: 'warning',
      title: describeCode(code, '长连接已断开，正在尝试自动重连。'),
      detail,
      code,
      occurredAt,
    }
  }

  if (status.status === 'stopped') {
    if (!status.enabled || (!code && !detail)) return null
    return {
      tone: 'error',
      title: describeCode(code, '账号连接尚未启动，请刷新状态或重新保存配置。'),
      detail,
      code,
      occurredAt,
    }
  }

  const fallback = status.status === 'misconfigured'
    ? '账号配置或凭据异常，机器人当前无法建立连接。'
    : '企业微信连接异常，请检查 Bot ID、Secret 与网络连通性，或查看 Gateway 日志。'
  return {
    tone: 'error',
    title: describeCode(code, fallback),
    detail,
    code,
    occurredAt,
  }
}

function describeCode(code: string | null, fallback: string): string {
  if (!code) return fallback
  return CHANNEL_ERROR_CODE_DESCRIPTIONS[code] ?? fallback
}
