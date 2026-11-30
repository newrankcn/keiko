import {
  buildChannelRuntimeKey,
  buildChannelSessionKey,
  DEFAULT_SESSION_ROUTING_SETTINGS,
  normalizeAgentId,
  type AgentCatalog,
  type ChannelBinding,
  type ChannelPeer,
  type ChannelRoute,
  type ChannelRouter,
  type ResolvedSessionRoutingSettings,
} from '@keiko/protocol'

/** 基于当前配置快照实现账号默认路由与精确 Peer 覆盖。 */
export class ConfiguredChannelRouter implements ChannelRouter {
  private readonly accountBindings = new Map<string, ChannelBinding>()
  private readonly peerBindings = new Map<string, ChannelBinding>()

  constructor(
    bindings: readonly ChannelBinding[],
    private readonly agents: AgentCatalog,
    private readonly sessionSettings: ResolvedSessionRoutingSettings = DEFAULT_SESSION_ROUTING_SETTINGS,
  ) {
    for (const configuredBinding of bindings) {
      const binding = { ...configuredBinding, agentId: normalizeAgentId(configuredBinding.agentId) }
      const key = binding.match.peer
        ? peerKey(binding.match.channel, binding.match.accountId, binding.match.peer)
        : accountKey(binding.match.channel, binding.match.accountId)
      const target = binding.match.peer ? this.peerBindings : this.accountBindings
      if (target.has(key)) {
        throw channelError(
          'CHANNEL_CONFIG_INVALID',
          'Channel bindings contain a duplicate match condition',
        )
      }
      target.set(key, binding)
    }
  }

  /** 精确 Peer 优先；命中规则不可用时不得回退账号默认 Agent。 */
  resolve(
    channelType: string,
    accountId: string,
    peer: ChannelPeer,
  ): ChannelRoute {
    const exact = this.peerBindings.get(peerKey(channelType, accountId, peer))
    const binding = exact ?? this.accountBindings.get(accountKey(channelType, accountId))
    if (!binding || !this.agents.has(binding.agentId)) {
      throw channelError(
        'CHANNEL_ROUTE_INVALID',
        `Channel account ${channelType}/${accountId} has no available route`,
      )
    }
    const dmScope = peer.kind === 'direct'
      ? binding.session?.dmScope ?? this.sessionSettings.dmScope
      : undefined
    const routeInput = {
      agentId: binding.agentId,
      channel: channelType,
      accountId,
      peer,
    }
    const baseSessionKey = buildChannelSessionKey({
      ...routeInput,
      dmScope: dmScope ?? this.sessionSettings.dmScope,
    })
    return {
      channelType,
      accountId,
      agentId: binding.agentId,
      peer,
      baseSessionKey,
      runtimeKey: buildChannelRuntimeKey(routeInput),
      ...(dmScope ? { dmScope } : {}),
    }
  }
}

function accountKey(channelType: string, accountId: string): string {
  return `${channelType}\u0000${accountId}`
}

function peerKey(channelType: string, accountId: string, peer: ChannelPeer): string {
  return `${accountKey(channelType, accountId)}\u0000${peer.kind}\u0000${peer.id}`
}

function channelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
