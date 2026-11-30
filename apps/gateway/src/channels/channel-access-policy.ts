import type { ChannelPeer } from '@keiko/protocol'
import type {
  WecomChannelAccountSetting,
  WecomGroupSetting,
  WecomReasoningDisplay,
} from '../infrastructure/settings-manager.js'

/** 按企业微信账号策略校验私聊用户、群与群内发送者；缺省策略拒绝访问。 */
export class ChannelAccessPolicy {
  private readonly directUsers: ReadonlySet<string>
  private readonly allowedGroups: ReadonlySet<string>
  private readonly groups: ReadonlyMap<string, WecomGroupSetting>

  constructor(private readonly setting: WecomChannelAccountSetting = {}) {
    this.directUsers = new Set(setting.allowFrom)
    this.allowedGroups = new Set(setting.groupAllowFrom)
    this.groups = new Map(Object.entries(setting.groups ?? {}))
  }

  /** 返回消息发送者是否被账号的私聊或群聊策略授权。 */
  allows(peer: ChannelPeer, senderId: string): boolean {
    if (peer.kind === 'direct') {
      if (senderId !== peer.id) return false
      const policy = this.setting.dmPolicy ?? 'disabled'
      return policy === 'open' || (policy === 'allowlist' && this.directUsers.has(senderId))
    }
    if (peer.kind !== 'group') return false
    const policy = this.setting.groupPolicy ?? 'disabled'
    if (policy === 'disabled') return false
    if (policy === 'allowlist' && !this.allowedGroups.has(peer.id)) return false
    const senderAllowlist = this.groups.get(peer.id)?.allowFrom
    return senderAllowlist === undefined || senderAllowlist.includes(senderId)
  }

  /** 群配置优先于账号默认值；私聊始终使用账号级展示策略。 */
  reasoningDisplay(
    peer: ChannelPeer,
    accountDefault: WecomReasoningDisplay = 'summary',
  ): WecomReasoningDisplay {
    if (peer.kind !== 'group') return accountDefault
    return this.groups.get(peer.id)?.reasoningDisplay ?? accountDefault
  }
}
