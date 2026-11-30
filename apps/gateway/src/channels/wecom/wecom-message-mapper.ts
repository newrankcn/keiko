import type { ChannelInboundMessage } from '@keiko/protocol'

export const DEFAULT_CHANNEL_INPUT_MAX_BYTES = 32 * 1024

export interface MapWecomMessageOptions {
  accountId: string
  authenticatedBotId: string
  maxInputBytes?: number
}

interface WecomMessageBody {
  msgid: string
  aibotid: string
  chattype: 'single' | 'group'
  chatid?: string
  from: { userid: string }
  msgtype: string
  text?: { content?: string }
  voice?: { content?: string }
  mixed?: { msg_item?: unknown[]; item?: unknown[]; items?: unknown[] }
  quote?: {
    msgtype?: string
    text?: { content?: string }
    voice?: { content?: string }
    mixed?: { msg_item?: unknown[]; item?: unknown[]; items?: unknown[] }
  }
  create_time?: string | number
}

/**
 * 将已认证企业微信连接收到的消息映射为供应商无关契约。
 * 非法身份或寻址字段抛出 CHANNEL_MESSAGE_INVALID；不支持媒体从不下载。
 */
export function mapWecomMessage(
  rawBody: unknown,
  options: MapWecomMessageOptions,
): ChannelInboundMessage {
  const body = parseBody(rawBody, options.authenticatedBotId)
  const occurredAt = normalizeOccurredAt(body.create_time)
  const common = {
    channelType: 'wecom',
    accountId: options.accountId,
    externalMessageId: body.msgid,
    peer: body.chattype === 'single'
      ? { kind: 'direct' as const, id: body.from.userid }
      : { kind: 'group' as const, id: body.chatid! },
    senderId: body.from.userid,
    ...(occurredAt ? { occurredAt } : {}),
  }

  if (body.msgtype === 'image' || body.msgtype === 'file' || body.msgtype === 'video') {
    return { ...common, kind: 'ignored', reason: 'CHANNEL_MESSAGE_UNSUPPORTED' }
  }

  let input: string | undefined
  if (body.msgtype === 'text') input = body.text?.content
  else if (body.msgtype === 'voice') input = body.voice?.content
  else if (body.msgtype === 'mixed') input = extractMixedText(body.mixed)
  else return { ...common, kind: 'ignored', reason: 'CHANNEL_MESSAGE_UNSUPPORTED' }

  const normalized = joinQuote(normalizeText(input), extractQuoteText(body.quote))
  if (!normalized) return { ...common, kind: 'ignored', reason: 'CHANNEL_INPUT_EMPTY' }
  // `/clear` 与 `/new` 切换空白 Session；`/stop` 只取消当前 Session 的活动 Run。
  if (normalized === '/new') return { ...common, kind: 'command', command: 'new' }
  if (normalized === '/clear') return { ...common, kind: 'command', command: 'clear' }
  if (normalized === '/stop') return { ...common, kind: 'command', command: 'stop' }
  const maxInputBytes = options.maxInputBytes ?? DEFAULT_CHANNEL_INPUT_MAX_BYTES
  if (Buffer.byteLength(normalized, 'utf8') > maxInputBytes) {
    return { ...common, kind: 'rejected', reason: 'CHANNEL_INPUT_TOO_LARGE' }
  }
  return { ...common, kind: 'input', input: normalized }
}

function parseBody(rawBody: unknown, authenticatedBotId: string): WecomMessageBody {
  if (!isPlainObject(rawBody)) throw invalidMessage()
  const from = rawBody.from
  if (
    typeof rawBody.msgid !== 'string' ||
    typeof rawBody.aibotid !== 'string' ||
    rawBody.aibotid !== authenticatedBotId ||
    (rawBody.chattype !== 'single' && rawBody.chattype !== 'group') ||
    !isPlainObject(from) ||
    typeof from.userid !== 'string' ||
    typeof rawBody.msgtype !== 'string'
  ) {
    throw invalidMessage()
  }
  assertProviderId(rawBody.msgid)
  assertProviderId(rawBody.aibotid)
  assertProviderId(from.userid)
  if (rawBody.chattype === 'group') assertProviderId(rawBody.chatid)
  return rawBody as unknown as WecomMessageBody
}

function extractMixedText(mixed: WecomMessageBody['mixed']): string | undefined {
  const items = mixed?.msg_item ?? mixed?.item ?? mixed?.items
  if (!Array.isArray(items)) return undefined
  const texts: string[] = []
  for (const item of items) {
    if (!isPlainObject(item)) continue
    const type = item.type ?? item.msgtype
    if (type !== 'text') continue
    const text = isPlainObject(item.text) ? item.text.content : item.content
    const normalized = normalizeText(typeof text === 'string' ? text : undefined)
    if (normalized) texts.push(normalized)
  }
  return texts.join('\n')
}

function extractQuoteText(quote: WecomMessageBody['quote']): string {
  if (!quote) return ''
  if (quote.msgtype === 'text') return normalizeText(quote.text?.content)
  if (quote.msgtype === 'voice') return normalizeText(quote.voice?.content)
  if (quote.msgtype === 'mixed') return normalizeText(extractMixedText(quote.mixed))
  return ''
}

function joinQuote(input: string, quote: string): string {
  if (!quote) return input
  if (!input) return `[引用消息]\n${quote}`
  return `[引用消息]\n${quote}\n\n[当前消息]\n${input}`
}

function normalizeText(value: string | undefined): string {
  return value?.trim() ?? ''
}

function normalizeOccurredAt(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined
  const numeric = typeof value === 'number' ? value : Number(value)
  const milliseconds = Number.isFinite(numeric)
    ? numeric < 10_000_000_000 ? numeric * 1_000 : numeric
    : Date.parse(String(value))
  if (!Number.isFinite(milliseconds)) return undefined
  const date = new Date(milliseconds)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function assertProviderId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    Buffer.byteLength(value, 'utf8') > 512
  ) {
    throw invalidMessage()
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function invalidMessage(): Error & { code: 'CHANNEL_MESSAGE_INVALID' } {
  return Object.assign(new Error('WeCom message is invalid'), {
    code: 'CHANNEL_MESSAGE_INVALID' as const,
  })
}
