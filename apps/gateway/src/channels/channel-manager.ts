import { isDeepStrictEqual } from 'node:util'
import type {
  AgentCatalog,
  ChannelAccountIdentity,
  ChannelAccountStatus,
  ChannelAccountSummary,
  ChannelAdapter,
  ChannelBinding,
  ChannelInboundConsumer,
  ChannelMessageStore,
  ChannelRouter,
} from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import type {
  ChannelSettings,
  WecomChannelAccountSetting,
  WecomReasoningDisplay,
} from '../infrastructure/settings-manager.js'
import type { ChannelCredentialStore } from '../infrastructure/channel-credential-store.js'
import {
  DEFAULT_CHANNEL_INGRESS_LIMITS,
  type ChannelIngressAccount,
  type ChannelOrchestrator,
} from './channel-orchestrator.js'
import { ChannelAccessPolicy } from './channel-access-policy.js'

interface ConfiguredAccount {
  channelType: 'wecom'
  accountId: string
  enabled: boolean
  setting: WecomChannelAccountSetting
}

export interface ChannelManagerOptions {
  channels?: ChannelSettings
  bindings?: readonly ChannelBinding[]
  adapters?: readonly ChannelAdapter[]
  noRunTerminalPerAccountLimit?: number
  noRunTerminalGlobalLimit?: number
  now?: () => string
}

/** 管理消息渠道账号状态、身份门禁及按当前配置收口待处理记录。 */
export class ChannelManager {
  private readonly configuredAccounts = new Map<string, ConfiguredAccount>()
  private readonly authenticatedIdentities = new Map<string, ChannelAccountIdentity>()
  private bindings: readonly ChannelBinding[]
  private readonly adapters = new Map<string, ChannelAdapter>()
  private readonly coordinatingAccounts = new Set<string>()
  private readonly activeDeliveryTasks = new Map<string, Set<Promise<unknown>>>()
  private readonly pendingConfigurationAccounts = new Set<string>()
  private readonly candidates = new Set<ChannelAdapter>()
  private readonly quarantined = new Map<string, string>()
  private readonly noRunTerminalPerAccountLimit: number
  private readonly noRunTerminalGlobalLimit: number
  private readonly now: () => string
  private started = false
  private draining = false
  private configurationTask?: Promise<void>
  private ingressAccountsTarget?: Map<string, ChannelIngressAccount>
  private deliveryAvailable: () => void = () => undefined

  /** 已认证的新连接可继续尚未认领的正式发件。 */
  installDeliveryWake(wake: () => void): void { this.deliveryAvailable = wake }

  constructor(
    private readonly store: ChannelMessageStore,
    private readonly credentials: ChannelCredentialStore,
    private readonly agents: AgentCatalog,
    private readonly orchestrator: ChannelOrchestrator,
    options: ChannelManagerOptions = {},
  ) {
    this.orchestrator.installAccountAdmission((channelType, accountId) => this.isAccountAdmissionOpen(channelType, accountId),
      (source) => this.deliveryBlockCode(source))
    this.bindings = options.bindings ?? []
    this.noRunTerminalPerAccountLimit =
      options.noRunTerminalPerAccountLimit ??
      DEFAULT_CHANNEL_INGRESS_LIMITS.maxNoRunTerminalPerAccount
    this.noRunTerminalGlobalLimit =
      options.noRunTerminalGlobalLimit ??
      DEFAULT_CHANNEL_INGRESS_LIMITS.maxNoRunTerminalGlobal
    this.now = options.now ?? (() => new Date().toISOString())

    const wecom = options.channels?.wecom
    for (const [accountId, setting] of Object.entries(wecom?.accounts ?? {})) {
      this.configuredAccounts.set(accountKey('wecom', accountId), {
        channelType: 'wecom',
        accountId,
        enabled: wecom?.enabled === true && setting.enabled === true,
        setting,
      })
    }
    for (const adapter of options.adapters ?? []) {
      this.adapters.set(accountKey(adapter.channelType, adapter.accountId), adapter)
    }
  }

  /** 从当前 JSON 配置编译队列来源与访问策略；新入站仍须通过适配器的连接认证。 */
  async populateIngressAccounts(target: Map<string, ChannelIngressAccount>): Promise<void> {
    const retired = await this.listRetiredKeys()
    const historical = await this.store.listRecordedAccounts()
    const recorded = new Set(historical.map(({ channelType, accountId }) => accountKey(channelType, accountId)))
    this.quarantined.clear()
    for (const [key, account] of this.configuredAccounts) {
      if (retired.has(key)) this.quarantined.set(key, 'CHANNEL_ACCOUNT_ID_RETIRED')
      else if (account.setting.botId) {
        try { this.credentials.bindWecomAccount(account.accountId, account.setting.botId, recorded.has(key)) }
        catch (error) {
          this.quarantined.set(key, (error as { code?: string }).code === 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH'
            ? 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH' : 'CHANNEL_CREDENTIALS_UNAVAILABLE')
        }
      } else if (account.enabled) this.quarantined.set(key, 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH')
    }
    await this.syncRegistry(this.configuredAccounts, retired, historical)
    this.ingressAccountsTarget = target
    target.clear()
    for (const [key, configured] of this.configuredAccounts) {
      if (!configured.enabled || !configured.setting.botId || this.quarantined.has(key)) continue
      target.set(key, {
        identity: {
          channelType: configured.channelType,
          accountId: configured.accountId,
          providerAccountId: configured.setting.botId,
        },
        accessPolicy: new ChannelAccessPolicy(configured.setting),
        ingressAllowed: !this.routeIsInvalid(configured.channelType, configured.accountId),
      })
    }
  }

  private async listRetiredKeys(): Promise<Set<string>> {
    return new Set((await this.store.listChannelAccounts()).filter(({ status }) => status === 'retired')
      .map(({ channelType, accountId }) => accountKey(channelType, accountId)))
  }

  /** JSON 为配置提交点；注册表记录不可复用的旧 ID，重启也能从已提交配置继续对账。 */
  private syncRegistry(configured: ReadonlyMap<string, ConfiguredAccount>, retired: ReadonlySet<string>,
    historical: Awaited<ReturnType<ChannelMessageStore['listRecordedAccounts']>>): Promise<void> {
    return this.store.syncChannelAccountRegistry({
      configured: [...configured].filter(([key]) => !retired.has(key)).map(([key, account]) => ({
        channelType: account.channelType, accountId: account.accountId,
        status: account.enabled && !this.quarantined.has(key) ? 'active' : 'disabled',
      })),
      historical, updatedAt: this.now(),
    })
  }

  /** 连接前按当前配置逐库收口旧消息；中断后重新筛选，已有 Run 保留。 */
  async reconcileConfiguredLifecycle(): Promise<void> {
    for (const identity of await this.store.listRecordedAccounts()) {
      const key = accountKey(identity.channelType, identity.accountId)
      const configured = this.configuredAccounts.get(key)
      const isolated = this.quarantined.get(key)
      const reason = !configured
        ? 'CHANNEL_ACCOUNT_REMOVED' as const
        : !configured.enabled ? 'CHANNEL_ACCOUNT_DISABLED' as const
          : isolated === 'CHANNEL_ACCOUNT_ID_RETIRED' || isolated === 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH' ? 'CHANNEL_ACCOUNT_RECONFIGURED' as const : null
      const statistics = await this.store.getAccountStatistics(
        identity.channelType,
        identity.accountId,
      )
      if (statistics.queuedCount + statistics.startingCount +
          statistics.pendingDeliveryCount === 0) continue
      if (reason) {
        await this.coordinateLifecycle(
          identity.channelType,
          identity.accountId,
          async () => {
            await this.orchestrator.reconcileStartingForAccount(
              identity.channelType,
              identity.accountId,
            )
            await this.store.abandonPendingAtomic({
              channelType: identity.channelType,
              accountId: identity.accountId,
              reason,
              updatedAt: this.now(),
            })
          },
        )
        continue
      }
      if (!configured) continue
      await this.coordinateLifecycle(
        identity.channelType,
        identity.accountId,
        async () => {
          await this.orchestrator.reconcileStartingForAccount(
            identity.channelType,
            identity.accountId,
          )
          const accessPolicy = new ChannelAccessPolicy(configured.setting)
          const revoked = (await this.store.listPendingAccountMessages(
            identity.channelType,
            identity.accountId,
          )).filter((record) => !accessPolicy.allows(record.peer, record.senderId))
          await this.store.revokeAccessAtomic({
            channelType: identity.channelType,
            accountId: identity.accountId,
            messageIds: revoked.map((record) => record.id),
            updatedAt: this.now(),
          })
          const missingAgent = (await this.store.listPendingAccountMessages(
            identity.channelType,
            identity.accountId,
          )).filter(
            (record) =>
              record.status === 'queued' &&
              accessPolicy.allows(record.peer, record.senderId) &&
              !this.agents.has(record.agentId),
          )
          await this.store.failQueuedAtomic({
            channelType: identity.channelType,
            accountId: identity.accountId,
            messageIds: missingAgent.map((record) => record.id),
            outcomeCode: 'AGENT_NOT_FOUND',
            updatedAt: this.now(),
          })
        },
      )
    }
  }

  /** 启动已配置适配器；单账号失败隔离，启动取消或停机后不再拉起后续账号。 */
  async start(signal?: AbortSignal): Promise<void> {
    if (this.started || this.draining || signal?.aborted) return
    this.started = true
    await this.startAdapters(this.adapters, signal)
  }

  /** Agent 移除须等待旧路由退出；在线应用期间保守阻止，包含宿主注入的活动绑定。 */
  hasAgentReferences(agentId: string): boolean {
    return Boolean(this.configurationTask) || this.bindings.some((binding) => binding.agentId === agentId)
  }

  /** 活动路由副本包含尚未成功应用的绑定，删除须与保存配置取并集。 */
  getBindings(): readonly ChannelBinding[] { return structuredClone(this.bindings) }
  isApplyingConfiguration(): boolean { return Boolean(this.configurationTask) }

  /** 在线替换配置与路由；旧连接完全退出后才启用新连接，不取消已有 Run。 */
  applyConfiguration(
    options: ChannelManagerOptions,
    router: ChannelRouter,
    reconnectAccountId?: string,
    beforeReplace?: () => Promise<void>,
    replacement?: { accountId: string; commit: () => void },
  ): Promise<void> {
    if (this.draining) {
      return Promise.reject(channelError('GATEWAY_NOT_READY', 'Gateway is draining'))
    }
    if (this.configurationTask) {
      return Promise.reject(channelError('CHANNEL_ACCOUNT_BUSY', 'Channel configuration is being applied'))
    }
    const task = this.replaceConfiguration(options, router, reconnectAccountId, beforeReplace, replacement).finally(() => {
      this.configurationTask = undefined
    })
    this.configurationTask = task
    return task
  }

  /** 按账号比较配置和路由；凭据更新只强制重建对应账号，失败后允许重新保存续做。 */
  private async replaceConfiguration(
    options: ChannelManagerOptions,
    router: ChannelRouter,
    reconnectAccountId?: string,
    beforeReplace?: () => Promise<void>,
    replacement?: { accountId: string; commit: () => void },
  ): Promise<void> {
    const bindings = options.bindings ?? []
    const configuredAccounts = new Map<string, ConfiguredAccount>()
    const wecom = options.channels?.wecom
    for (const [accountId, setting] of Object.entries(wecom?.accounts ?? {})) {
      configuredAccounts.set(accountKey('wecom', accountId), {
        channelType: 'wecom', accountId,
        enabled: wecom?.enabled === true && setting.enabled === true,
        setting,
      })
    }
    const adapters = new Map((options.adapters ?? []).map((adapter) => [
      accountKey(adapter.channelType, adapter.accountId), adapter,
    ]))
    const accountBindings = (values: readonly ChannelBinding[], key: string) => values.filter(
      (binding) => accountKey(binding.match.channel, binding.match.accountId) === key,
    )
    const keys = new Set([...this.configuredAccounts.keys(), ...configuredAccounts.keys(), ...this.pendingConfigurationAccounts])
    if (reconnectAccountId) keys.add(accountKey('wecom', reconnectAccountId))
    const affected = [...keys].filter((key) =>
      this.pendingConfigurationAccounts.has(key) ||
      key === accountKey('wecom', reconnectAccountId ?? '') ||
      !isDeepStrictEqual(this.configuredAccounts.get(key), configuredAccounts.get(key)) ||
      !isDeepStrictEqual(accountBindings(this.bindings, key), accountBindings(bindings, key)) ||
      (adapters.has(key) && (!this.adapters.has(key) || this.adapters.get(key)?.getStatus().status === 'stopped')),
    )
    const candidateKey = replacement ? accountKey('wecom', replacement.accountId) : null
    const candidate = candidateKey ? adapters.get(candidateKey) : undefined
    const candidateConfig = candidateKey ? configuredAccounts.get(candidateKey) : undefined
    let stagedIdentity: ChannelAccountIdentity | undefined
    let adopted = false
    try {
      for (const adapter of this.candidates) {
        await adapter.stop()
        this.candidates.delete(adapter)
      }
      if (replacement) {
        if (!candidate?.prepare || !candidate.activate || !candidateConfig?.enabled || !candidateKey ||
            [...this.configuredAccounts.values()].some((account) => account.setting.botId === candidateConfig.setting.botId)) {
          throw channelError('CHANNEL_CONFIG_INVALID', 'Replacement requires a new, distinct robot and an enabled account')
        }
        this.candidates.add(candidate)
        await candidate.prepare(async (identity) => {
          if (!this.identityMatches(candidateConfig, identity)) throw channelError('CHANNEL_ACCOUNT_IDENTITY_MISMATCH', 'Candidate identity differs from configuration')
          stagedIdentity = identity
          if (this.adapters.get(candidateKey) === candidate) {
            this.authenticatedIdentities.set(candidateKey, identity)
            this.deliveryAvailable()
          }
        })
        if (this.draining || candidate.getStatus().status !== 'connected' || !stagedIdentity) {
          throw channelError('CHANNEL_AUTH_FAILED', 'Candidate is no longer authenticated')
        }
        replacement.commit()
      }
      for (const key of affected) this.pendingConfigurationAccounts.add(key)
      if (!beforeReplace && [...this.configuredAccounts.keys()].some((key) => !configuredAccounts.has(key))) {
        // 已保存的移除或换号即使旧连接停不下来，退役 ID 也不能经另一次配置保存复用。
        await this.syncRegistry(configuredAccounts, await this.listRetiredKeys(), await this.store.listRecordedAccounts())
      }
      await this.replaceAffectedAccounts(affected, configuredAccounts, adapters, bindings, router, beforeReplace)
      // 旧连接已经退出，收口权限和队列后才给已认证的新连接开放准入。
      await this.reconcileConfiguredLifecycle()
      if (this.started && !this.draining) {
        await this.startAdapters(affected.flatMap((key): [string, ChannelAdapter][] => {
          const adapter = this.adapters.get(key)
          return adapter && adapter !== candidate ? [[key, adapter]] : []
        }))
        if (!this.draining && candidate && candidateKey && candidateConfig && stagedIdentity) {
          if (candidate.getStatus().status === 'connected') {
            this.authenticatedIdentities.set(candidateKey, stagedIdentity)
            candidate.activate!(this.inboundConsumer(candidateKey, candidateConfig, candidate))
          } else {
            // 提交后的断线只重连新身份；先确认候选客户端退出再按已保存的配置启动。
            await candidate.stop()
            await this.startAdapters([[candidateKey, candidate]])
          }
          adopted = true
        }
      }
      for (const key of affected) this.pendingConfigurationAccounts.delete(key)
      this.deliveryAvailable()
    } finally {
      if (candidate && this.candidates.has(candidate)) {
        if (!adopted) await candidate.stop()
        this.candidates.delete(candidate)
      }
    }
  }

  /** 同时协调受影响账号后替换连接和路由；连接未退出时不发布新准入。 */
  private async replaceAffectedAccounts(affected: readonly string[], configuredAccounts: Map<string, ConfiguredAccount>,
    adapters: Map<string, ChannelAdapter>, bindings: readonly ChannelBinding[], router: ChannelRouter,
    beforeReplace?: () => Promise<void>): Promise<void> {
    await this.coordinateConfiguration(affected, 0, async () => {
      await beforeReplace?.()
      const previous = affected.flatMap((key) => {
        const adapter = this.adapters.get(key)
        return adapter ? [adapter] : []
      })
      // 任一旧资源未确认退出时保留原装配，避免同时运行两条同账号连接。
      for (const operation of [
        (adapter: ChannelAdapter) => adapter.beginDrain(),
        (adapter: ChannelAdapter) => adapter.stop(),
      ]) {
        const results = await Promise.allSettled(previous.map(async (adapter) => operation(adapter)))
        const failed = results.find((result) => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      }
      for (const key of affected) {
        this.ingressAccountsTarget?.delete(key)
        this.authenticatedIdentities.delete(key)
      }
      this.configuredAccounts.clear()
      for (const [key, configured] of configuredAccounts) this.configuredAccounts.set(key, configured)
      this.bindings = bindings
      for (const key of affected) {
        this.adapters.delete(key)
        const adapter = adapters.get(key)
        if (adapter) this.adapters.set(key, adapter)
      }
      this.orchestrator.updateRouter(router)
      if (this.ingressAccountsTarget) await this.populateIngressAccounts(this.ingressAccountsTarget)
    })
  }

  /** 同时持有全部受影响账号门禁，再一次性替换共享路由快照。 */
  private async coordinateConfiguration(
    keys: readonly string[],
    index: number,
    operation: () => Promise<void>,
  ): Promise<void> {
    const key = keys[index]
    if (key === undefined) return operation()
    const [channelType, accountId] = splitAccountKey(key)
    await this.coordinateLifecycle(channelType, accountId, () =>
      this.coordinateConfiguration(keys, index + 1, operation))
  }

  private async startAdapters(adapters: Iterable<[string, ChannelAdapter]>, signal?: AbortSignal): Promise<void> {
    for (const [key, adapter] of adapters) {
      if (this.draining || signal?.aborted) return
      const configured = this.configuredAccounts.get(key)
      if (
        !configured?.enabled ||
        !configured.setting.botId || this.quarantined.has(key)
      ) {
        continue
      }
      try {
        if (!this.credentials.has(configured.channelType, configured.accountId)) continue
      } catch {
        continue
      }
      if (this.routeIsInvalid(configured.channelType, configured.accountId)) {
        const recorded = (await this.store.listRecordedAccounts()).some((account) =>
          account.channelType === configured.channelType && account.accountId === configured.accountId)
        if (!recorded) continue
      }
      if (this.draining || signal?.aborted) return
      try {
        await adapter.start(
          this.inboundConsumer(key, configured, adapter),
          async (identity) => {
            if (this.adapters.get(key) !== adapter || !this.identityMatches(configured, identity)) {
              throw channelError(
                GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_IDENTITY_MISMATCH,
                'Authenticated channel identity does not match its configured account',
              )
            }
            this.authenticatedIdentities.set(key, identity)
            this.deliveryAvailable()
          },
        )
      } catch {
        // 适配器负责把认证或连接失败投影为非敏感状态；其他账号继续启动。
      }
    }
  }

  /** 迟到的连接回调按原适配器和已认证配置核验，不可进入替换后的账号。 */
  private inboundConsumer(key: string, configured: ConfiguredAccount, adapter: ChannelAdapter): ChannelInboundConsumer {
    return async (message, connectionIsCurrent, readImage) => {
      const isCurrent = () => {
        const authenticated = this.authenticatedIdentities.get(key)
        return this.isAccountAdmissionOpen(configured.channelType, configured.accountId) && this.adapters.get(key) === adapter &&
          message.channelType === configured.channelType && message.accountId === configured.accountId &&
          Boolean(authenticated && this.identityMatches(configured, authenticated)) && adapter.getStatus().status === 'connected' &&
          (connectionIsCurrent?.() ?? true)
      }
      if (!isCurrent()) {
        throw channelError(GATEWAY_ERROR_CODES.CHANNEL_AUTH_FAILED, 'Inbound channel connection has not authenticated its current configuration')
      }
      return readImage ? this.orchestrator.acceptInbound(message, isCurrent, readImage) : this.orchestrator.acceptInbound(message, isCurrent)
    }
  }

  private accountDeletionPending: (channelType: string, accountId: string) => boolean = () => false

  /** Agent 删除任务从登记到成功期间，持续关闭受影响账号的新操作。 */
  installDeletionAdmission(isPending: (channelType: string, accountId: string) => boolean): void {
    this.accountDeletionPending = isPending
  }

  /** 替换、删除或停机期间，关闭新接收、认领、发送及卡片决策。 */
  isAccountAdmissionOpen(channelType: string, accountId: string): boolean {
    const key = accountKey(channelType, accountId)
    return !this.draining && !this.coordinatingAccounts.has(key) && !this.pendingConfigurationAccounts.has(key) &&
      !this.accountDeletionPending(channelType, accountId)
  }

  /** 同步封闭新连接、入站和认领；等待启动阶段收口后再异步关闭适配器。 */
  closeAdmission(): void {
    this.draining = true
    this.orchestrator.closeAdmission()
  }

  /** 同时停止新入站与队列认领，再等待两侧已开始的工作退出。 */
  async beginDrain(): Promise<void> {
    this.closeAdmission()
    const orchestratorDrain = this.orchestrator.beginDrain()
    await this.configurationTask?.catch(() => undefined)
    const adapterDrains = [...this.adapters.values()].map(async (adapter) => adapter.beginDrain())
    const results = await Promise.allSettled([
      orchestratorDrain,
      ...adapterDrains,
    ])
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  }

  /** 关闭全部适配器及其心跳、重连与发送任务。 */
  async stop(): Promise<void> {
    const results = await Promise.allSettled(
      [...new Set([...this.adapters.values(), ...this.candidates])].map(async (adapter) => adapter.stop()),
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    this.authenticatedIdentities.clear()
    this.candidates.clear()
    this.started = false
  }

  /** 返回当前配置及仍有接收凭据的账号的非敏感状态聚合。 */
  async listAccounts(): Promise<readonly ChannelAccountSummary[]> {
    const recorded = await this.store.listRecordedAccounts()
    const registered = await this.store.listChannelAccounts()
    const keys = new Set([
      ...this.configuredAccounts.keys(),
      ...recorded.map((account) => accountKey(account.channelType, account.accountId)),
      ...registered.map((account) => accountKey(account.channelType, account.accountId)),
      ...this.pendingConfigurationAccounts,
    ])
    const globalNoRunTerminalCount = await this.store.getGlobalNoRunTerminalCount()
    const summaries: ChannelAccountSummary[] = []
    for (const key of [...keys].sort()) {
      const configured = this.configuredAccounts.get(key)
      const [channelType, accountId] = splitAccountKey(key)
      const statistics = await this.store.getAccountStatistics(channelType, accountId)
      summaries.push(this.buildSummary(
        channelType,
        accountId,
        configured,
        statistics,
        globalNoRunTerminalCount,
      ))
    }
    return summaries
  }

  /** 返回通过配置、身份、凭据、连接与当前访问规则门禁的投递适配器。 */
  async resolveDeliveryAdapter(record: {
    id: string
    channelType: string
    accountId: string
    peer: { kind: 'direct' | 'group' | 'channel'; id: string }
    senderId: string
  }): Promise<ChannelAdapter | null> {
    const key = accountKey(record.channelType, record.accountId)
    if (!this.isAccountAdmissionOpen(record.channelType, record.accountId) || this.deliveryBlockCode(record)) return null
    const configured = this.configuredAccounts.get(key)
    const adapter = this.adapters.get(key)
    if (!configured?.enabled || !adapter || adapter.getStatus().status !== 'connected') return null
    try {
      if (!this.credentials.has(record.channelType, record.accountId)) return null
    } catch {
      return null
    }
    const authenticated = this.authenticatedIdentities.get(key)
    if (!authenticated || !this.identityMatches(configured, authenticated)) return null
    return adapter
  }

  /** 持久发件区分永久关闭和临时断线，不把权限撤销留成待重试。 */
  deliveryBlockCode(record: { channelType: string; accountId: string; peer: import('@keiko/protocol').ChannelPeer; senderId: string }): string | null {
    const key = accountKey(record.channelType, record.accountId)
    const account = this.configuredAccounts.get(key)
    if (!account) return 'CHANNEL_ACCOUNT_REMOVED'
    if (!account.enabled) return 'CHANNEL_ACCOUNT_DISABLED'
    const isolated = this.quarantined.get(key)
    if (isolated && isolated !== 'CHANNEL_CREDENTIALS_UNAVAILABLE') return isolated
    return new ChannelAccessPolicy(account.setting).allows(record.peer, record.senderId) ? null : 'CHANNEL_ACCESS_REVOKED'
  }

  /** 解析当前账号与群级企微思考展示配置；未知账号默认关闭。 */
  getReasoningDisplay(
    channelType: string,
    accountId: string,
    peer: { kind: 'direct' | 'group' | 'channel'; id: string },
  ): WecomReasoningDisplay {
    const configured = this.configuredAccounts.get(accountKey(channelType, accountId))
    if (!configured) return 'off'
    return new ChannelAccessPolicy(configured.setting).reasoningDisplay(
      peer,
      configured.setting.reasoningDisplay ?? 'summary',
    )
  }

  /** 将 SDK 发送和 SQLite 回执提交纳入账号协调；false 表示操作开始前已暂停。 */
  async executeDeliveryTask(
    channelType: string,
    accountId: string,
    operation: () => Promise<void>,
  ): Promise<boolean> {
    const key = accountKey(channelType, accountId)
    if (!this.isAccountAdmissionOpen(channelType, accountId)) return false
    const task = operation()
    const active = this.activeDeliveryTasks.get(key) ?? new Set<Promise<unknown>>()
    active.add(task)
    this.activeDeliveryTasks.set(key, active)
    try {
      await task
      return true
    } finally {
      active.delete(task)
      if (active.size === 0) this.activeDeliveryTasks.delete(key)
    }
  }

  private buildSummary(
    channelType: string,
    accountId: string,
    configured: ConfiguredAccount | undefined,
    statistics: Awaited<ReturnType<ChannelMessageStore['getAccountStatistics']>>,
    globalNoRunTerminalCount: number,
  ): ChannelAccountSummary {
    const key = accountKey(channelType, accountId)
    const adapterStatus = this.adapters.get(key)?.getStatus()
    const pending = this.pendingConfigurationAccounts.has(key)
    const accountBindings = this.bindings.filter(
      (binding) =>
        binding.match.channel === channelType && binding.match.accountId === accountId,
    )
    const defaultBinding = accountBindings.find((binding) => !binding.match.peer)
    const routeInvalid = this.routeIsInvalid(channelType, accountId)
    const identity = this.authenticatedIdentities.get(accountKey(channelType, accountId))
    const identityStatus = !pending && adapterStatus?.status === 'connected' && configured && identity && this.identityMatches(configured, identity)
      ? 'verified' as const
      : 'unbound' as const

    let hasCredentials = false
    let credentialsUnavailable = false
    if (configured) {
      try {
        hasCredentials = this.credentials.has(channelType, accountId)
      } catch {
        credentialsUnavailable = true
      }
    }
    const configuredError = this.quarantined.get(key) ?? (configured && !configured.setting.botId
      ? GATEWAY_ERROR_CODES.CHANNEL_CONFIG_INVALID : null)
    const routeError = configured && routeInvalid
      ? GATEWAY_ERROR_CODES.CHANNEL_ROUTE_INVALID
      : null
    const credentialError = configured && (credentialsUnavailable || !hasCredentials)
      ? GATEWAY_ERROR_CODES.CHANNEL_CREDENTIALS_UNAVAILABLE
      : null

    const ingressBlockedCode = pending ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_BUSY : !configured
      ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
      : !configured.enabled
        ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_DISABLED
        : configuredError ?? routeError ?? credentialError ??
          (adapterStatus?.status === 'connected'
            ? null
            : adapterStatus?.lastErrorCode ?? GATEWAY_ERROR_CODES.CHANNEL_CONNECTION_FAILED)
    const queueBlockedCode = pending ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_BUSY : !configured
      ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
      : !configured.enabled
        ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_DISABLED
        : configuredError
    const deliveryBlockedCode = pending ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_BUSY : !configured
      ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
      : !configured.enabled
        ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_DISABLED
        : configuredError ?? credentialError ??
          (adapterStatus?.status === 'connected'
            ? null
            : adapterStatus?.lastErrorCode ?? GATEWAY_ERROR_CODES.CHANNEL_CONNECTION_FAILED)

    const status: ChannelAccountStatus = pending ? 'misconfigured' : !configured
      ? 'stopped'
      : !configured.enabled
        ? 'disabled'
        : routeError || configuredError || credentialError
          ? 'misconfigured'
          : adapterStatus?.status ?? 'stopped'

    return {
      channelType,
      accountId,
      configured: Boolean(configured),
      enabled: configured?.enabled ?? false,
      defaultAgentId:
        defaultBinding && this.agents.has(defaultBinding.agentId) ? defaultBinding.agentId : null,
      agentIds: [...new Set(accountBindings.map((binding) => binding.agentId))].sort(),
      peerBindingCount: accountBindings.filter((binding) => binding.match.peer).length,
      status,
      identityStatus,
      hasCredentials,
      ingressBlockedCode,
      queueBlockedCode,
      deliveryBlockedCode,
      ...statistics,
      ingressRecordLimitReached:
        statistics.noRunTerminalCount >= this.noRunTerminalPerAccountLimit ||
        globalNoRunTerminalCount >= this.noRunTerminalGlobalLimit,
      lastConnectedAt: adapterStatus?.lastConnectedAt ?? null,
      lastErrorCode: adapterStatus?.lastErrorCode ?? null,
      lastErrorMessage: adapterStatus?.lastErrorMessage ?? null,
      lastErrorAt: adapterStatus?.lastErrorAt ?? null,
    }
  }

  private identityMatches(
    configured: ConfiguredAccount,
    identity: ChannelAccountIdentity,
  ): boolean {
    return Boolean(
      configured.setting.botId &&
      identity.channelType === configured.channelType &&
      identity.accountId === configured.accountId &&
      identity.providerAccountId === configured.setting.botId,
    )
  }

  private routeIsInvalid(channelType: string, accountId: string): boolean {
    const accountBindings = this.bindings.filter(
      (binding) =>
        binding.match.channel === channelType && binding.match.accountId === accountId,
    )
    return (
      !accountBindings.some((binding) => !binding.match.peer) ||
      accountBindings.some((binding) => !this.agents.has(binding.agentId))
    )
  }

  /** 生命周期收口同时暂停账号队列认领与出站投递。 */
  private async coordinateLifecycle<T>(
    channelType: string,
    accountId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = accountKey(channelType, accountId)
    if (this.coordinatingAccounts.has(key)) {
      throw channelError(GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_BUSY, 'Channel account is already being coordinated')
    }
    this.coordinatingAccounts.add(key)
    try {
      return await this.orchestrator.coordinateAccount(channelType, accountId, async () => {
        await Promise.allSettled([...(this.activeDeliveryTasks.get(key) ?? [])])
        return operation()
      })
    } finally {
      this.coordinatingAccounts.delete(key)
    }
  }
}

function accountKey(channelType: string, accountId: string): string {
  return `${channelType}\u0000${accountId}`
}

function splitAccountKey(key: string): [string, string] {
  const separator = key.indexOf('\u0000')
  return [key.slice(0, separator), key.slice(separator + 1)]
}

function channelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
