import { parseSessionKey, type Session } from '@keiko/protocol'

export interface SessionSource {
  channel: string
  accountId?: string
  isExternal: boolean
  isAutomation: boolean
}

const CHANNEL_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  wecom: '企业微信',
  mixed: '多渠道',
  shared: '外部私聊',
  automation: '自动化',
}

/** 从服务端固定 6 段 canonical SessionKey 提取只读来源；非法键按不可驱动外部会话处理。 */
export function getSessionSource(sessionKey: string): SessionSource {
  try {
    const parts = parseSessionKey(sessionKey)
    if (parts.kind === 'automation') {
      return {
        channel: 'automation',
        isExternal: false,
        isAutomation: true,
      }
    }
    return {
      channel: parts.kind === 'local' ? 'keiko' : parts.channel ?? 'shared',
      ...(parts.accountId ? { accountId: parts.accountId } : {}),
      isExternal: parts.kind !== 'local',
      isAutomation: false,
    }
  } catch {
    return { channel: 'unknown', isExternal: true, isAutomation: false }
  }
}

/** 将渠道标识映射为界面展示标签；本地会话返回 null。 */
export function getChannelDisplayLabel(channel?: string | null): string | null {
  if (!channel || channel === 'keiko') return null
  return CHANNEL_DISPLAY_LABELS[channel] ?? channel
}

/** 提取外部渠道或自动化专属会话的展示标签（优先使用服务端投影的真实渠道）。 */
export function getSessionChannelLabel(session: Pick<Session, 'sessionKey' | 'channel'>): string | null {
  const source = getSessionSource(session.sessionKey)
  if (source.isAutomation) {
    return getChannelDisplayLabel('automation') ?? '自动化'
  }
  if (!source.isExternal) return null
  const effectiveChannel = session.channel && session.channel !== 'keiko'
    ? session.channel
    : source.channel
  return getChannelDisplayLabel(effectiveChannel) ?? '外部渠道'
}
