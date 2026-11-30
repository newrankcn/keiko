import { normalizeAgentId } from '@keiko/protocol'
import type { AgentCatalog } from '@keiko/protocol'
import type {
  ChannelBindingSetting,
  ChannelCredentialStatus,
  ChannelSettings,
  UpdateWecomChannelConfigurationInput,
  UpdateWecomChannelCredentialInput,
  UpdateWecomChannelCredentialResult,
  WecomChannelConfiguration,
} from '@keiko/protocol/gateway'
import type { ChannelCredentialStore } from './channel-credential-store.js'
import { validateSettingsSchema, type SettingsManager } from './settings-manager.js'

/** 管理企业微信持久化配置，并串行应用到当前实例的渠道连接和路由。 */
export class ChannelConfigurationService {
  private mutationQueue: Promise<void> = Promise.resolve()
  private agentAdmission: (agentId: string) => void = () => undefined
  private accountAdmission: (accountId: string) => void = () => undefined
  /** 删除尚未收口的账号不能被重新启用。 */
  installAccountAdmission(assert: (accountId: string) => void): void { this.accountAdmission = assert }
  installAgentAdmission(assert: (agentId: string) => void): void { this.agentAdmission = assert }

  constructor(
    private readonly settings: SettingsManager,
    private readonly credentials: ChannelCredentialStore,
    private readonly agents: AgentCatalog,
    private readonly applyConfiguration: (configuration: WecomChannelConfiguration, reconnectAccountId?: string, beforeReplace?: () => Promise<void>) => Promise<void>,
    private readonly overrides: { channels?: ChannelSettings; bindings?: ChannelBindingSetting[]; hostManaged?: boolean } = {},
  ) {}

  /** 返回非敏感配置和凭据存在性，读取失败不影响查看、修正普通设置。 */
  getWecomConfiguration(): WecomChannelConfiguration {
    const settings = this.settings.loadSettings()
    const configuration = (this.overrides.channels ?? settings.channels)?.wecom ?? { enabled: false, accounts: {} }
    return {
      settingsRevision: this.settings.revision(),
      configuration,
      bindings: (this.overrides.bindings ?? settings.bindings ?? []).filter((binding) => binding.match.channel === 'wecom'),
      credentials: Object.fromEntries(Object.keys(configuration.accounts).map((id) => [id, this.credentialStatus(id)])),
      editable: !this.isHostManaged(),
    }
  }

  /** 严格复用文件配置校验并按修订保存，只替换企业微信及其路由，保留其他应用设置。 */
  updateWecomConfiguration(input: UpdateWecomChannelConfigurationInput): Promise<WecomChannelConfiguration> {
    return this.serialize(async () => {
      assertBody(input, ['expectedRevision', 'configuration', 'bindings'])
      this.assertEditableRevision(input.expectedRevision)
      if (!input.configuration || typeof input.configuration !== 'object' || Array.isArray(input.configuration) || !Array.isArray(input.bindings)) {
        throw invalidConfiguration('企业微信配置和路由格式不正确')
      }
      const current = this.settings.loadSettings()
      const channels = { ...current.channels, wecom: input.configuration }
      // 配置结构及重复身份、精确路由冲突由唯一的文件校验器统一判断。
      const otherBindings = (current.bindings ?? []).filter((binding) => binding.match.channel !== 'wecom')
      validateSettingsSchema({ ...current, channels, bindings: [...otherBindings, ...input.bindings] })
      const bindings = input.bindings.map((binding) => {
        if (binding.match.channel !== 'wecom') throw invalidConfiguration('只能通过此接口保存企业微信路由')
        const agentId = normalizeAgentId(binding.agentId)
        this.agentAdmission(agentId)
        if (!this.agents.has(agentId)) throw invalidConfiguration(`路由智能体不存在：${agentId}`)
        return { ...binding, agentId }
      })
      for (const id of Object.keys(input.configuration.accounts)) {
        if (input.configuration.accounts[id]?.enabled) this.accountAdmission(id)
        if (input.configuration.accounts[id]?.enabled && !bindings.some((binding) => binding.match.accountId === id && !binding.match.userIds && !binding.match.groupIds)) {
          throw invalidConfiguration(`账号「${id}」缺少默认智能体路由`)
        }
      }
      this.settings.saveSettings({ channels, bindings: [...otherBindings, ...bindings] })
      return this.applySavedConfiguration()
    })
  }

  /** 与普通配置/凭据写入串行，账号暂停后复核并一次保存名单、路由和账号停用。 */
  removeAgent(agentId: string, accounts: readonly string[], verifyAndCommit: (save: () => void) => Promise<void>): Promise<void> {
    return this.serialize(async () => {
      if (accounts.length && this.isHostManaged()) throw invalidConfiguration('受影响渠道由宿主管理')
      const current = this.settings.loadSettings()
      const wecom = current.channels?.wecom
      const configuration = wecom ? { ...wecom, accounts: Object.fromEntries(Object.entries(wecom.accounts)
        .map(([id, account]) => [id, accounts.includes(id) ? { ...account, enabled: false } : account])) } : { enabled: false, accounts: {} }
      const bindings = (current.bindings ?? []).filter((binding) => normalizeAgentId(binding.agentId) !== agentId)
      const revision = this.settings.revision()
      const save = () => {
        if (revision !== this.settings.revision()) throw Object.assign(new Error('配置已变化'), { code: 'CONFIG_REVISION_CONFLICT' })
        this.settings.saveSettings({ agents: current.agents?.filter((agent) => normalizeAgentId(agent.id) !== agentId),
          ...(accounts.length ? { channels: { ...current.channels, wecom: configuration }, bindings } : {}) })
      }
      if (!accounts.length) { await verifyAndCommit(save); return }
      await this.applyConfiguration({ settingsRevision: revision, configuration, bindings: bindings.filter((binding) => binding.match.channel === 'wecom'),
        credentials: {}, editable: true }, undefined, () => verifyAndCommit(save))
    })
  }

  /** 单独写入 Secret，避免配置和凭据跨文件提交失败时产生含糊的保存结果。 */
  updateWecomCredential(accountId: string, input: UpdateWecomChannelCredentialInput): Promise<UpdateWecomChannelCredentialResult> {
    return this.serialize(async () => {
      assertBody(input, ['expectedRevision', 'secret'])
      this.assertEditableRevision(input.expectedRevision)
      const account = this.settings.loadSettings().channels?.wecom?.accounts
      if (!account || !Object.hasOwn(account, accountId)) {
        throw Object.assign(new Error('请先保存该企业微信账号的配置'), { code: 'CHANNEL_ACCOUNT_NOT_FOUND' })
      }
      if (input.secret !== null && (typeof input.secret !== 'string' || !input.secret || input.secret === '...' || input.secret.trim() !== input.secret)) {
        throw invalidConfiguration('Secret 必须为非空且无首尾空白的字符串')
      }
      this.credentials.set('wecom', accountId, input.secret)
      const result = await this.applySavedConfiguration(accountId)
      return { hasCredentials: input.secret !== null, ...(result.applyErrorCode ? { applyErrorCode: result.applyErrorCode } : {}) }
    })
  }

  /** 文件已提交后单独报告在线应用失败，不能把已保存内容误报为未写入。 */
  private async applySavedConfiguration(reconnectAccountId?: string): Promise<WecomChannelConfiguration> {
    const configuration = this.getWecomConfiguration()
    try {
      await this.applyConfiguration(configuration, reconnectAccountId)
      return configuration
    } catch {
      return { ...configuration, applyErrorCode: 'CHANNEL_CONFIG_APPLY_FAILED' }
    }
  }

  /** 配置和 Secret 共用队列；轮到写入时再复核修订，避免较旧的连接覆盖新配置。 */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.mutationQueue.then(operation)
    this.mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  private isHostManaged(): boolean {
    return this.overrides.hostManaged === true || this.overrides.channels !== undefined || this.overrides.bindings !== undefined
  }

  private credentialStatus(accountId: string): ChannelCredentialStatus {
    try {
      return this.credentials.has('wecom', accountId) ? 'configured' : 'missing'
    } catch {
      return 'unavailable'
    }
  }

  private assertEditableRevision(expectedRevision: string): void {
    if (this.isHostManaged()) {
      throw invalidConfiguration('渠道配置由宿主管理，请在宿主配置中修改')
    }
    if (typeof expectedRevision !== 'string' || !expectedRevision) throw invalidConfiguration('缺少配置修订号')
    const settingsRevision = this.settings.revision()
    if (settingsRevision !== expectedRevision) {
      throw Object.assign(new Error('配置已变更，请重新加载后合并修改'), { code: 'CONFIG_REVISION_CONFLICT', settingsRevision })
    }
  }
}

function assertBody(value: unknown, keys: string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw invalidConfiguration('请求包含未知字段或不是配置对象')
  }
}

function invalidConfiguration(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'CHANNEL_CONFIG_INVALID' })
}
