import type { ChannelInboundRecord, ChannelPeer, ChannelRoute, DmScope } from './channel.js'
import { normalizeAgentId } from './agent.js'

/**
 * Session 路由键；实体 ID 与逻辑路由键保持独立。
 * 统一采用固定 6 段格式：`agent:<agentId>:<channel>:<account>:<kind>:<targetId>`。
 */
export type SessionKey = string

/** 普通独立本地会话键。 */
export interface LocalSessionKeyParts {
  kind: 'local'
  agentId: string
  routeId: string
}

/** 自动化专属会话键；reuse 模式 routeId 为 automationId，isolated 模式 routeId 为触发日志 ID。 */
export interface AutomationSessionKeyParts {
  kind: 'automation'
  agentId: string
  routeId: string
}

/** 外部私信会话键；字段形态与 dmScope 一一对应。 */
export type DirectSessionKeyParts =
  | {
      kind: 'direct'
      agentId: string
      dmScope: 'main'
    }
  | {
      kind: 'direct'
      agentId: string
      dmScope: 'per-channel-peer'
      channel: string
      peerId: string
    }
  | {
      kind: 'direct'
      agentId: string
      dmScope: 'per-account-channel-peer'
      channel: string
      accountId: string
      peerId: string
    }

/** 群组或频道会话键；始终按对端独立会话，不按机器人账号拆分历史。 */
export interface SharedPeerSessionKeyParts {
  kind: 'group' | 'channel'
  agentId: string
  channel: string
  peerId: string
}

/** canonical SessionKey 的判别联合。 */
type CanonicalSessionKeyParts =
  | LocalSessionKeyParts
  | AutomationSessionKeyParts
  | DirectSessionKeyParts
  | SharedPeerSessionKeyParts

/** 只读字段视图；调用方应优先按 `kind` 分支读取结构化字段。 */
export type SessionKeyParts = CanonicalSessionKeyParts & {
  readonly channel?: string
  readonly accountId?: string
  readonly peerKind?: string
  readonly peerId?: string
}

/** 渠道路由构造历史基础键所需的可信身份。 */
export interface ChannelSessionKeyInput {
  agentId: string
  channel: string
  accountId: string
  peer: ChannelPeer
  dmScope: DmScope
}

/**
 * 构造固定 6 段 canonical SessionKey：`agent:<agentId>:<channel>:<account>:<kind>:<targetId>`。
 * @throws INVALID_ARGUMENTS 当字段形态、保留词边界或动态段非法。
 */
export function buildSessionKey(parts: SessionKeyParts): SessionKey {
  const agentId = canonicalSegment(normalizeAgentId(parts.agentId))
  if (parts.kind === 'local') {
    return [
      'agent', agentId, 'keiko', 'desktop', 'local',
      canonicalSegment(parts.routeId),
    ].join(':')
  }

  if (parts.kind === 'automation') {
    return [
      'agent', agentId, 'keiko', 'automation', 'automation',
      canonicalSegment(parts.routeId),
    ].join(':')
  }

  if (parts.kind === 'direct') {
    return directSessionSegments(agentId, parts).join(':')
  }

  return [
    'agent', agentId, encodeChannelSegment(parts.channel), 'shared', parts.kind,
    encodeTargetSegment(parts.peerId),
  ].join(':')
}

/** 使用独立路由 ID 构造本地会话键；路由 ID 不等于实体 Session ID。 */
export function buildKeikoSessionKey(agentId: string, routeId: string): SessionKey {
  return buildSessionKey({ kind: 'local', agentId, routeId })
}

/** 构造自动化专属会话键；reuse 模式传 automationId，isolated 模式传触发日志 ID。 */
export function buildAutomationSessionKey(agentId: string, routeId: string): SessionKey {
  return buildSessionKey({ kind: 'automation', agentId, routeId })
}

/**
 * 从可信渠道身份构造固定 6 段逻辑会话基础键。
 * 私信按 dmScope 归并，群组和频道始终按渠道与对端独立归并。
 */
export function buildChannelSessionKey(input: ChannelSessionKeyInput): SessionKey {
  if (input.peer.kind === 'direct') {
    if (input.dmScope === 'main') {
      return buildSessionKey({
        kind: 'direct',
        agentId: input.agentId,
        dmScope: 'main',
      })
    }
    if (input.dmScope === 'per-channel-peer') {
      return buildSessionKey({
        kind: 'direct',
        agentId: input.agentId,
        dmScope: 'per-channel-peer',
        channel: input.channel,
        peerId: input.peer.id,
      })
    }
    return buildSessionKey({
      kind: 'direct',
      agentId: input.agentId,
      dmScope: 'per-account-channel-peer',
      channel: input.channel,
      accountId: input.accountId,
      peerId: input.peer.id,
    })
  }
  return buildSessionKey({
    kind: input.peer.kind,
    agentId: input.agentId,
    channel: input.channel,
    peerId: input.peer.id,
  })
}

/**
 * 构造渠道 Run 的执行身份；该键不是 SessionKey，始终保留账号和完整 Peer 身份。
 */
export function buildChannelRuntimeKey(input: Omit<ChannelSessionKeyInput, 'dmScope'>): string {
  const segments = [
    'agent', canonicalSegment(normalizeAgentId(input.agentId)),
    encodeChannelSegment(input.channel), 'account', encodeAccountSegment(input.accountId),
    input.peer.kind, canonicalSegment(input.peer.id),
  ]
  return segments.join(':')
}

/**
 * 从所属 Agent 和接收时保存的来源恢复路由视图，不读取当前 bindings 或私信配置。
 * @throws INVALID_ARGUMENTS 当 SessionKey 与 Agent 或 Peer 身份不一致。
 */
export function restoreChannelRoute(
  agentId: string,
  source: Pick<ChannelInboundRecord, 'channelType' | 'accountId' | 'peer' | 'sessionKey'>,
): ChannelRoute {
  const owner = normalizeAgentId(agentId)
  const parts = parseSessionKey(source.sessionKey)
  if (parts.agentId !== owner) throw invalidSessionKey('Channel route belongs to another Agent')
  const dmScope = source.peer.kind === 'direct'
    ? parts.kind === 'direct' ? parts.dmScope : undefined
    : undefined
  if (source.peer.kind === 'direct' && !dmScope) {
    throw invalidSessionKey('Channel direct route has no private session scope')
  }
  const input = {
    agentId: owner, channel: source.channelType, accountId: source.accountId,
    peer: source.peer,
  }
  if (buildChannelSessionKey({
    ...input, dmScope: dmScope ?? 'main',
  }) !== source.sessionKey) {
    throw invalidSessionKey('Channel route differs from its original source')
  }
  return {
    agentId: owner, channelType: source.channelType, accountId: source.accountId,
    peer: source.peer,
    baseSessionKey: source.sessionKey, runtimeKey: buildChannelRuntimeKey(input),
    ...(dmScope ? { dmScope } : {}),
  }
}

/** 为渠道消息构造稳定的进程内 Run 创建幂等键；跨重启排重由入站记录维护。 */
export function buildChannelRunIdempotencyKey(
  channelType: string,
  accountId: string,
  externalMessageId: string,
): string {
  return [
    'channel', canonicalSegment(channelType), canonicalSegment(accountId),
    'message', canonicalSegment(externalMessageId),
  ].join(':')
}

/**
 * 完整解析并校验固定 6 段 SessionKey；仅 Agent 段允许大小写变体并返回规范小写值。
 * @throws INVALID_ARGUMENTS 当键不属于当前 6 段规格或不是 canonical 编码。
 */
export function parseSessionKey(sessionKey: SessionKey): SessionKeyParts {
  if (typeof sessionKey !== 'string' || !sessionKey) {
    throw invalidSessionKey('SessionKey must be a non-empty string')
  }
  const segments = sessionKey.split(':')
  if (segments[0] !== 'agent' || segments.length !== 6) {
    throw invalidSessionKey('SessionKey has an invalid structure')
  }
  const agentId = normalizeAgentId(decodeCanonicalSegment(segments[1], 'Agent'))
  const normalizedInput = ['agent', canonicalSegment(agentId), ...segments.slice(2)].join(':')
  const parts = parseSessionKeySegments(agentId, segments)
  if (buildSessionKey(parts) !== normalizedInput) {
    throw invalidSessionKey('SessionKey is not canonical')
  }
  return parts
}

/** 完整校验 SessionKey，并仅将其中的 Agent 段转换为规范小写形式。 */
export function normalizeSessionKey(sessionKey: SessionKey): SessionKey {
  return buildSessionKey(parseSessionKey(sessionKey))
}

/**
 * 从 `agent:<id>:...` 会话键提取 Agent。
 * 仅读取 Agent 前缀；需要信任完整路由边界时必须使用 parseSessionKey。
 */
export function getSessionKeyAgentId(sessionKey: SessionKey): string | undefined {
  if (!sessionKey.startsWith('agent:')) return undefined
  const segment = sessionKey.split(':')[1]
  return normalizeAgentId(decodeCanonicalSegment(segment, 'Agent'))
}

function parseSessionKeySegments(agentId: string, segments: string[]): SessionKeyParts {
  const [, , channelSeg, accountSeg, kindSeg, targetSeg] = segments

  if (kindSeg === 'local') {
    if (channelSeg !== 'keiko' || accountSeg !== 'desktop') {
      throw invalidSessionKey('Local SessionKey must use keiko:desktop')
    }
    return { kind: 'local', agentId, routeId: decodeCanonicalSegment(targetSeg, 'route') }
  }

  if (kindSeg === 'automation') {
    if (channelSeg !== 'keiko' || accountSeg !== 'automation') {
      throw invalidSessionKey('Automation SessionKey must use keiko:automation')
    }
    return { kind: 'automation', agentId, routeId: decodeCanonicalSegment(targetSeg, 'route') }
  }

  if (kindSeg === 'direct') {
    if (channelSeg === 'shared') {
      if (accountSeg !== 'shared' || targetSeg !== 'shared') {
        throw invalidSessionKey('Shared direct SessionKey must use shared:shared:direct:shared')
      }
      return { kind: 'direct', agentId, dmScope: 'main' }
    }
    const channel = decodeChannelSegment(channelSeg)
    const peerId = decodeTargetSegment(targetSeg, 'peer')
    if (accountSeg === 'shared') {
      return { kind: 'direct', agentId, dmScope: 'per-channel-peer', channel, peerId }
    }
    const accountId = decodeAccountSegment(accountSeg)
    return {
      kind: 'direct', agentId, dmScope: 'per-account-channel-peer',
      channel, accountId, peerId,
    }
  }

  if (kindSeg === 'group' || kindSeg === 'channel') {
    if (accountSeg !== 'shared') {
      throw invalidSessionKey('Group and channel SessionKeys must use shared account segment')
    }
    const channel = decodeChannelSegment(channelSeg)
    const peerId = decodeTargetSegment(targetSeg, 'peer')
    return { kind: kindSeg, agentId, channel, peerId }
  }

  throw invalidSessionKey('SessionKey contains an invalid session kind')
}

function directSessionSegments(agentId: string, parts: DirectSessionKeyParts): string[] {
  if (parts.dmScope === 'main') {
    return ['agent', agentId, 'shared', 'shared', 'direct', 'shared']
  }
  if (parts.dmScope === 'per-channel-peer') {
    return [
      'agent', agentId, encodeChannelSegment(parts.channel), 'shared', 'direct',
      encodeTargetSegment(parts.peerId),
    ]
  }
  return [
    'agent', agentId, encodeChannelSegment(parts.channel),
    encodeAccountSegment(parts.accountId), 'direct', encodeTargetSegment(parts.peerId),
  ]
}

function encodeChannelSegment(channel: string): string {
  const encoded = canonicalSegment(channel)
  if (encoded === 'keiko' || encoded === 'shared') {
    throw invalidSessionKey(`Channel name "${channel}" is reserved`)
  }
  return encoded
}

function encodeAccountSegment(accountId: string): string {
  const encoded = canonicalSegment(accountId)
  if (encoded === 'shared') {
    throw invalidSessionKey('Channel accountId "shared" is reserved')
  }
  return encoded
}

/** 外部传入的对端 ID 若恰好为字面量 shared，将首字母编码为 %73hared 以免与共享保留词碰撞。 */
function encodeTargetSegment(targetId: string): string {
  const encoded = canonicalSegment(targetId)
  return encoded === 'shared' ? '%73hared' : encoded
}

function decodeChannelSegment(segment: string | undefined): string {
  const value = decodeCanonicalSegment(segment, 'channel')
  if (value === 'keiko' || value === 'shared') {
    throw invalidSessionKey(`SessionKey contains a reserved channel segment "${value}"`)
  }
  return value
}

function decodeAccountSegment(segment: string | undefined): string {
  const value = decodeCanonicalSegment(segment, 'account')
  if (value === 'shared') {
    throw invalidSessionKey('SessionKey contains a reserved account segment')
  }
  return value
}

function decodeTargetSegment(segment: string | undefined, label: string): string {
  if (segment === undefined || segment === 'shared') {
    throw invalidSessionKey(`SessionKey contains an invalid ${label} segment`)
  }
  try {
    const value = decodeURIComponent(segment)
    if (encodeTargetSegment(value) !== segment) throw new Error()
    return value
  } catch {
    throw invalidSessionKey(`SessionKey contains an invalid ${label} segment`)
  }
}

function canonicalSegment(value: string): string {
  if (
    typeof value !== 'string' || !value || value.trim() !== value ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw invalidSessionKey('SessionKey dynamic segments must be non-empty and canonical')
  }
  return encodeURIComponent(value)
}

function decodeCanonicalSegment(segment: string | undefined, label: string): string {
  try {
    if (segment === undefined) throw new Error()
    const value = decodeURIComponent(segment)
    if (canonicalSegment(value) !== segment) throw new Error()
    return value
  } catch {
    throw invalidSessionKey(`SessionKey contains an invalid ${label} segment`)
  }
}

function invalidSessionKey(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
