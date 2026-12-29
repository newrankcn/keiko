import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { normalizeAgentId } from '@keiko/protocol'
import type { AgentCatalog, ChannelMessageStore } from '@keiko/protocol'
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
import { validateSettingsSchema, type KeikoSettings, type SettingsManager } from './settings-manager.js'

/** 待认证的企微凭据只在候选适配器和提交闭包中使用。 */
interface CandidateConnection { accountId: string; secret: string; commit: () => void }

/** 管理企业微信持久化配置，并串行应用到当前实例的渠道连接和路由。 */
export class ChannelConfigurationService {
  private mutationQueue: Promise<void> = Promise.resolve()
  private agentAdmission: (agentId: string) => void = () => undefined
  private accountDeletionPending: (accountId: string) => boolean = () => false
  /** 删除任务占用的停用账号可随整份配置原样保存。 */
  installDeletionAdmission(isPending: (accountId: string) => boolean): void { this.accountDeletionPending = isPending }
  installAgentAdmission(assert: (agentId: string) => void): void { this.agentAdmission = assert }

  constructor(
    private readonly settings: SettingsManager,
    private readonly credentials: ChannelCredentialStore,
    private readonly agents: AgentCatalog,
    private readonly messages: Pick<ChannelMessageStore, 'listRecordedAccounts' | 'assertChannelAccountAvailable'>,
    private readonly applyConfiguration: (configuration: WecomChannelConfiguration, reconnectAccountId?: string,
      beforeReplace?: () => Promise<void>, candidate?: CandidateConnection) => Promise<void>,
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
      assertBody(input, ['expectedRevision', 'configuration', 'bindings', 'replacement'])
      this.assertEditableRevision(input.expectedRevision)
      if (!input.configuration || typeof input.configuration !== 'object' || Array.isArray(input.configuration) || !Array.isArray(input.bindings)) {
        throw invalidConfiguration('企业微信配置和路由格式不正确')
      }
      const current = this.settings.loadSettings()
      const otherBindings = (current.bindings ?? []).filter((binding) => binding.match.channel !== 'wecom')
      validateSettingsSchema({ ...current, channels: { ...current.channels, wecom: input.configuration }, bindings: [...otherBindings, ...input.bindings] })
      const { channels, bindings } = this.validateAccountChanges(current, input)
      const changes = Object.entries(input.configuration.accounts).filter(([id, next]) => {
        const previous = current.channels?.wecom?.accounts[id]
        return previous?.botId && previous.botId !== next.botId
      })
      const replace = input.replacement
      if (replace !== undefined) {
        assertBody(replace, ['accountId', 'secret'])
        if (changes.length !== 1 || changes[0]?.[0] !== replace.accountId || !validSecret(replace.secret)) {
          throw invalidConfiguration('请为本次更换的单个机器人提交有效的新 Secret')
        }
      } else if (changes.length) {
        throw Object.assign(new Error('更换企业微信机器人时必须提供新 Secret 并通过连接认证'), { code: 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH' })
      }
      if (replace) {
        const next = channels.wecom.accounts[replace.accountId]
        if (!next?.botId || channels.wecom.enabled !== true || next.enabled !== true) throw invalidConfiguration('新机器人必须启用后才能验证连接')
        const replacementId = `wecom-${randomUUID()}`
        this.assertWritableAccount(replacementId)
        channels.wecom.accounts[replacementId] = next
        delete channels.wecom.accounts[replace.accountId]
        const updatedBindings = bindings.map((binding) => binding.match.accountId === replace.accountId
          ? { ...binding, match: { ...binding.match, accountId: replacementId } } : binding)
        return this.applyReplacement(input.expectedRevision, channels, updatedBindings, otherBindings, replacementId, next.botId, replace)
      }
      this.settings.saveSettings({ channels, bindings: [...otherBindings, ...bindings] })
      return this.applySavedConfiguration()
    })
  }

  /** 整份替换也要检查被移除的账号。保留原对象及路由次序，确保删除重试时摘要一致。 */
  private validateAccountChanges(current: KeikoSettings, input: UpdateWecomChannelConfigurationInput) {
    const accounts = { ...input.configuration.accounts }
    const previous: typeof accounts = current.channels?.wecom?.accounts ?? {}
    const frozen = new Set<string>()
    for (const id of new Set([...Object.keys(previous), ...Object.keys(accounts)])) {
      if (Object.hasOwn(accounts, id)) this.messages.assertChannelAccountAvailable('wecom', id)
      if (!this.accountDeletionPending(id)) continue
      const saved = previous[id]
      if (!saved || saved.enabled || !isDeepStrictEqual(saved, accounts[id])) throw accountBusy()
      accounts[id] = saved
      frozen.add(id)
    }
    const isFrozen = (binding: ChannelBindingSetting) => frozen.has(binding.match.accountId)
    const savedBindings = (current.bindings ?? []).filter(isFrozen)
    if (!isDeepStrictEqual(savedBindings, input.bindings.filter(isFrozen))) throw accountBusy()
    let savedIndex = 0
    const bindings = input.bindings.map((binding) => {
      if (binding.match.channel !== 'wecom') throw invalidConfiguration('只能通过此接口保存企业微信路由')
      if (isFrozen(binding)) return savedBindings[savedIndex++]!
      const agentId = normalizeAgentId(binding.agentId)
      this.agentAdmission(agentId)
      if (!this.agents.has(agentId)) throw invalidConfiguration(`路由智能体不存在：${agentId}`)
      const agent = typeof this.agents.get === 'function' ? this.agents.get(agentId) : undefined
      if (agent?.executionMode === 'sandbox') {
        throw invalidConfiguration(`沙盒模式智能体不支持绑定消息渠道：${agentId}`)
      }
      return { ...binding, agentId }
    })
    return { channels: { ...current.channels, wecom: { ...input.configuration, accounts } }, bindings }
  }

  /** 换号提交与凭据写入前重新检查永久退役和删除任务占用。 */
  private assertWritableAccount(id: string): void {
    this.messages.assertChannelAccountAvailable('wecom', id)
    if (this.accountDeletionPending(id)) throw accountBusy()
  }

  /** 候选认证后复核修订和新旧账号准入；提交之后的应用失败单独报告。 */
  private async applyReplacement(revision: string, channels: ChannelSettings & { wecom: NonNullable<ChannelSettings['wecom']> },
    bindings: ChannelBindingSetting[], otherBindings: ChannelBindingSetting[], accountId: string, botId: string,
    { accountId: previousAccountId, secret }: NonNullable<UpdateWecomChannelConfigurationInput['replacement']>): Promise<WecomChannelConfiguration> {
    let committed = false
    try {
      await this.applyConfiguration({ settingsRevision: revision, configuration: channels.wecom, bindings, credentials: {}, editable: true },
        undefined, undefined, { accountId, secret, commit: () => {
          this.assertEditableRevision(revision)
          this.assertWritableAccount(previousAccountId)
          this.assertWritableAccount(accountId)
          try {
            this.credentials.set('wecom', accountId, secret, botId)
            this.settings.saveSettings({ channels, bindings: [...otherBindings, ...bindings] })
          } catch (error) {
            // 文件可能已经 rename、仅目录同步失败。只有确定新账号未提交才移除候选凭据。
            if (this.settings.loadSettings().channels?.wecom?.accounts[accountId]?.botId !== botId) {
              this.credentials.discardUncommittedWecomAccount(accountId, botId)
              throw error
            }
          }
          committed = true
        } })
      if (!committed) throw invalidConfiguration('机器人切换未提交')
      return this.getWecomConfiguration()
    } catch (error) {
      if (!committed) throw error
      return { ...this.getWecomConfiguration(), applyErrorCode: 'CHANNEL_CONFIG_APPLY_FAILED' }
    }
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
      this.assertWritableAccount(accountId)
      if (input.secret !== null && !validSecret(input.secret)) {
        throw invalidConfiguration('Secret 必须为非空且无首尾空白的字符串')
      }
      // 历史收件可能属于已改绑的 Agent。跨库查询后再复核修订及删除门禁。
      const recorded = (await this.messages.listRecordedAccounts()).some((item) =>
        item.channelType === 'wecom' && item.accountId === accountId)
      this.assertEditableRevision(input.expectedRevision)
      this.assertWritableAccount(accountId)
      this.credentials.set('wecom', accountId, input.secret, account[accountId]?.botId, recorded)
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

function validSecret(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value) && value !== '...' && value.trim() === value
}

function accountBusy() {
  return Object.assign(new Error('关联智能体的数据清理尚未完成，暂时无法修改该账号或路由'), { code: 'CHANNEL_ACCOUNT_BUSY' })
}

function assertBody(value: unknown, keys: string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw invalidConfiguration('请求包含未知字段或不是配置对象')
  }
}

function invalidConfiguration(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'CHANNEL_CONFIG_INVALID' })
}
