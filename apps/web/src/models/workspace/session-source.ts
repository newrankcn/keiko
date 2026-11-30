import { parseSessionKey, type Session } from '@keiko/protocol'

export interface SessionSource {
  channel: string
  accountId?: string
  isExternal: boolean
}

const CHANNEL_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  wecom: '企业微信',
  mixed: '多渠道',
  shared: '外部私聊',
}

/** 从服务端固定 6 段 canonical SessionKey 提取只读来源；非法键按不可驱动外部会话处理。 */
export function getSessionSource(sessionKey: string): SessionSource {
  try {
    const parts = parseSessionKey(sessionKey)
    return {
      channel: parts.kind === 'local' ? 'keiko' : parts.channel ?? 'shared',
      ...(parts.accountId ? { accountId: parts.accountId } : {}),
      isExternal: parts.kind !== 'local',
    }
  } catch {
    return { channel: 'unknown', isExternal: true }
  }
}

/** 将渠道标识映射为界面展示标签；本地会话返回 null。 */
export function getChannelDisplayLabel(channel?: string | null): string | null {
  if (!channel || channel === 'keiko') return null
  return CHANNEL_DISPLAY_LABELS[channel] ?? channel
}

/** 提取外部渠道会话的展示标签（优先使用服务端按入站消息推导的真实渠道）。 */
export function getSessionChannelLabel(session: Pick<Session, 'sessionKey' | 'channel'>): string | null {
  const source = getSessionSource(session.sessionKey)
  if (!source.isExternal) return null
  const effectiveChannel = session.channel && session.channel !== 'keiko'
    ? session.channel
    : source.channel
  return getChannelDisplayLabel(effectiveChannel) ?? '外部渠道'
}
