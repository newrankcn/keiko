import type { DmScope } from '../domain/channel.js'

/** 企业微信可见思考内容的展示策略。 */
export type WecomReasoningDisplay = 'off' | 'summary'

/** 企业微信私聊访问策略；缺省 disabled。 */
export type WecomDmPolicy = 'open' | 'allowlist' | 'disabled'

/** 企业微信群聊访问策略；缺省 disabled。 */
export type WecomGroupPolicy = 'open' | 'allowlist' | 'disabled'

/** 单个企业微信群的发送者限制与展示覆盖。 */
export interface WecomGroupSetting {
  allowFrom?: string[]
  reasoningDisplay?: WecomReasoningDisplay
}

/** 企业微信账号的非敏感配置；Secret 必须保存到独立凭据文件。 */
export interface WecomChannelAccountSetting {
  enabled?: boolean
  botId?: string
  endpoint?: string
  welcomeMessage?: string
  reasoningDisplay?: WecomReasoningDisplay
  dmPolicy?: WecomDmPolicy
  allowFrom?: string[]
  groupPolicy?: WecomGroupPolicy
  groupAllowFrom?: string[]
  groups?: Record<string, WecomGroupSetting>
}

/** 企业微信渠道根配置；根和账号均启用时账号才可连接。 */
export interface WecomChannelSetting {
  enabled?: boolean
  accounts: Record<string, WecomChannelAccountSetting>
}

/** Gateway 当前支持的消息渠道配置集合。 */
export interface ChannelSettings {
  wecom?: WecomChannelSetting
}

/** 配置文件中的渠道路由；用户和群的精确路由优先于账号默认路由。 */
export interface ChannelBindingSetting {
  agentId: string
  match: {
    channel: string
    accountId: string
    userIds?: string[]
    groupIds?: string[]
  }
  session?: { dmScope?: DmScope }
}

/** 凭据只返回存在性；读取异常与尚未配置分别展示。 */
export type ChannelCredentialStatus = 'configured' | 'missing' | 'unavailable'

/** 企业微信设置与运行时连接状态分开读取；宿主覆盖配置时只允许查看。 */
export interface WecomChannelConfiguration {
  settingsRevision: string
  configuration: WecomChannelSetting
  bindings: ChannelBindingSetting[]
  credentials: Record<string, ChannelCredentialStatus>
  editable: boolean
  /** 内容已保存但当前实例在线应用失败；可重新保存续做，认证结果另读账号状态。 */
  applyErrorCode?: 'CHANNEL_CONFIG_APPLY_FAILED'
}

/** 完整替换企业微信非敏感设置和路由；修订冲突必须重读并合并，保存后在线应用。 */
export interface UpdateWecomChannelConfigurationInput {
  expectedRevision: string
  configuration: WecomChannelSetting
  bindings: ChannelBindingSetting[]
  /** 更换该账号的 Bot ID 时使用；先验证新凭据，成功后由 Gateway 分配新的账号 ID。 */
  replacement?: { accountId: string; secret: string }
}

/** 单独更新已保存账号的 Secret；null 删除，响应不返回正文，保存后在线重建连接。 */
export interface UpdateWecomChannelCredentialInput {
  expectedRevision: string
  secret: string | null
}

/** 凭据写入成功仅确认存在性，不返回 Secret 或修改非敏感配置修订。 */
export interface UpdateWecomChannelCredentialResult {
  hasCredentials: boolean
  /** 凭据已写入但在线应用失败；重新保存配置可重试应用已保存凭据。 */
  applyErrorCode?: 'CHANNEL_CONFIG_APPLY_FAILED'
}
