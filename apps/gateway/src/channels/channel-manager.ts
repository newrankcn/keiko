import { isDeepStrictEqual } from 'node:util'
import type {
  AgentCatalog,
  ChannelAccountIdentity,
  ChannelAccountStatus,
  ChannelAccountSummary,
  ChannelAdapter,
  ChannelBinding,
  ChannelMessageStore,
  ChannelRouter,
} from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import type {
  ChannelSettings,
  WecomChannelAccountSetting,
  WecomReasoningDisplay,
} from '../infrastructure/settings-manager.js'
import { normalizeWecomEndpoint } from '../infrastructure/settings-manager.js'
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
  private readonly noRunTerminalPerAccountLimit: number
  private readonly noRunTerminalGlobalLimit: number
  private readonly now: () => string
  private started = false
  private draining = false
  private configurationTask?: Promise<void>
  private ingressAccountsTarget?: Map<string, ChannelIngressAccount>

  constructor(
    private readonly store: ChannelMessageStore,
    private readonly credentials: ChannelCredentialStore,
    private readonly agents: AgentCatalog,
    private readonly orchestrator: ChannelOrchestrator,
    options: ChannelManagerOptions = {},
  ) {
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
    this.ingressAccountsTarget = target
    target.clear()
    for (const [key, configured] of this.configuredAccounts) {
      if (!configured.enabled || !configured.setting.botId) continue
      target.set(key, {
        identity: {
          channelType: configured.channelType,
          accountId: configured.accountId,
          providerScope: normalizeWecomEndpoint(configured.setting.endpoint),
          providerAccountId: configured.setting.botId,
        },
        accessPolicy: new ChannelAccessPolicy(configured.setting),
        ingressAllowed: !this.routeIsInvalid(configured.channelType, configured.accountId),
      })
    }
  }

  /** 连接前按当前配置逐库收口旧消息；中断后重新筛选，已有 Run 保留。 */
  async reconcileConfiguredLifecycle(): Promise<void> {
    for (const identity of await this.store.listRecordedAccounts()) {
      const key = accountKey(identity.channelType, identity.accountId)
      const configured = this.configuredAccounts.get(key)
      const reason = !configured
        ? 'CHANNEL_ACCOUNT_REMOVED' as const
        : !configured.enabled ? 'CHANNEL_ACCOUNT_DISABLED' as const : null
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
  ): Promise<void> {
    if (this.draining) {
      return Promise.reject(channelError('GATEWAY_NOT_READY', 'Gateway is draining'))
    }
    if (this.configurationTask) {
      return Promise.reject(channelError('CHANNEL_ACCOUNT_BUSY', 'Channel configuration is being applied'))
    }
    const task = this.replaceConfiguration(options, router, reconnectAccountId, beforeReplace).finally(() => {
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
    for (const key of affected) this.pendingConfigurationAccounts.add(key)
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
    // 新门禁已生效；收口停用、移除、更换机器人及撤权的旧队列和投递后再连接。
    await this.reconcileConfiguredLifecycle()
    if (this.started && !this.draining) {
      await this.startAdapters(affected.flatMap((key): [string, ChannelAdapter][] => {
        const adapter = this.adapters.get(key)
        return adapter ? [[key, adapter]] : []
      }))
    }
    for (const key of affected) this.pendingConfigurationAccounts.delete(key)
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
        !configured.setting.botId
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
          async (message) => {
            const authenticated = this.authenticatedIdentities.get(key)
            if (this.adapters.get(key) !== adapter || !authenticated ||
                !this.identityMatches(configured, authenticated)) {
              throw channelError(GATEWAY_ERROR_CODES.CHANNEL_AUTH_FAILED,
                'Inbound channel connection has not authenticated its current configuration')
            }
            return this.orchestrator.acceptInbound(message)
          },
          async (identity) => {
            if (
              identity.channelType !== configured.channelType ||
              identity.accountId !== configured.accountId ||
              identity.providerScope !== normalizeWecomEndpoint(configured.setting.endpoint) ||
              identity.providerAccountId !== configured.setting.botId
            ) {
              throw channelError(
                GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_IDENTITY_MISMATCH,
                'Authenticated channel identity does not match its configured account',
              )
            }
            this.authenticatedIdentities.set(key, identity)
            if (this.ingressAccountsTarget) {
              await this.populateIngressAccounts(this.ingressAccountsTarget)
            }
          },
        )
      } catch {
        // 适配器负责把认证或连接失败投影为非敏感状态；其他账号继续启动。
      }
    }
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
      [...this.adapters.values()].map(async (adapter) => adapter.stop()),
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    this.authenticatedIdentities.clear()
    this.started = false
  }

  /** 返回当前配置及仍有接收凭据的账号的非敏感状态聚合。 */
  async listAccounts(): Promise<readonly ChannelAccountSummary[]> {
    const recorded = await this.store.listRecordedAccounts()
    const keys = new Set([
      ...this.configuredAccounts.keys(),
      ...recorded.map((account) => accountKey(account.channelType, account.accountId)),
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
    if (this.coordinatingAccounts.has(key)) return null
    const configured = this.configuredAccounts.get(key)
    const adapter = this.adapters.get(key)
    if (!configured?.enabled || !adapter || adapter.getStatus().status !== 'connected') return null
    if (!new ChannelAccessPolicy(configured.setting).allows(record.peer, record.senderId)) {
      return null
    }
    try {
      if (!this.credentials.has(record.channelType, record.accountId)) return null
    } catch {
      return null
    }
    const authenticated = this.authenticatedIdentities.get(key)
    if (!authenticated || !this.identityMatches(configured, authenticated)) return null
    return adapter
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
    if (this.coordinatingAccounts.has(key)) return false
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
    const adapterStatus = this.adapters.get(accountKey(channelType, accountId))?.getStatus()
    const accountBindings = this.bindings.filter(
      (binding) =>
        binding.match.channel === channelType && binding.match.accountId === accountId,
    )
    const defaultBinding = accountBindings.find((binding) => !binding.match.peer)
    const routeInvalid = this.routeIsInvalid(channelType, accountId)
    const identity = this.authenticatedIdentities.get(accountKey(channelType, accountId))
    const identityStatus = configured && identity && this.identityMatches(configured, identity)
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
    const configuredError = configured && !configured.setting.botId
      ? GATEWAY_ERROR_CODES.CHANNEL_CONFIG_INVALID
      : null
    const routeError = configured && routeInvalid
      ? GATEWAY_ERROR_CODES.CHANNEL_ROUTE_INVALID
      : null
    const credentialError = configured && (credentialsUnavailable || !hasCredentials)
      ? GATEWAY_ERROR_CODES.CHANNEL_CREDENTIALS_UNAVAILABLE
      : null

    const ingressBlockedCode = !configured
      ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
      : !configured.enabled
        ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_DISABLED
        : configuredError ?? routeError ?? credentialError ??
          (adapterStatus?.status === 'connected'
            ? null
            : adapterStatus?.lastErrorCode ?? GATEWAY_ERROR_CODES.CHANNEL_CONNECTION_FAILED)
    const queueBlockedCode = !configured
      ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
      : !configured.enabled
        ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_DISABLED
        : configuredError
    const deliveryBlockedCode = !configured
      ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
      : !configured.enabled
        ? GATEWAY_ERROR_CODES.CHANNEL_ACCOUNT_DISABLED
        : configuredError ?? credentialError ??
          (adapterStatus?.status === 'connected'
            ? null
            : adapterStatus?.lastErrorCode ?? GATEWAY_ERROR_CODES.CHANNEL_CONNECTION_FAILED)

    const status: ChannelAccountStatus = !configured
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
      identity.providerScope === normalizeWecomEndpoint(configured.setting.endpoint) &&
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
