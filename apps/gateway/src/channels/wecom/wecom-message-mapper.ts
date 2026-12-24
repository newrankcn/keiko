import { CHAT_IMAGE_LIMITS, isStandaloneSessionControlInput, type ChannelInboundBase,
  type ChannelInboundMessage, type ChannelInboundRejectionReason } from '@keiko/protocol'

export const DEFAULT_CHANNEL_INPUT_MAX_BYTES = 32 * 1024

export interface MapWecomMessageOptions {
  accountId: string
  authenticatedBotId: string
  maxInputBytes?: number
}

/** 回调内的短期供应商媒体凭据，只由企微适配器使用。 */
export interface WecomImageSource {
  url: string
  aesKey: string
}

interface WecomMessageBody {
  msgid: string
  aibotid: string
  chattype: 'single' | 'group'
  chatid?: string
  from: { userid: string }
  msgtype: string
  text?: { content?: unknown }
  voice?: { content?: unknown }
  image?: unknown
  mixed?: unknown
  quote?: unknown
  create_time?: string | number
}

/** 校验已认证回调身份并分离媒体凭据；引用仅提取文字，不下载引用里的图片。 */
export function mapWecomMessage(rawBody: unknown, options: MapWecomMessageOptions): {
  message: ChannelInboundMessage; images?: readonly WecomImageSource[]
} {
  const body = parseBody(rawBody, options.authenticatedBotId)
  const occurredAt = normalizeOccurredAt(body.create_time)
  const common: ChannelInboundBase = {
    channelType: 'wecom', accountId: options.accountId, externalMessageId: body.msgid,
    peer: body.chattype === 'single' ? { kind: 'direct', id: body.from.userid } : { kind: 'group', id: body.chatid! },
    senderId: body.from.userid,
    ...(occurredAt ? { occurredAt } : {}),
  }
  const reject = (reason: ChannelInboundRejectionReason) => ({ message: { ...common, kind: 'rejected' as const, reason } })
  const items = body.msgtype === 'mixed' ? mixedItems(body.mixed) : []
  const images: WecomImageSource[] = []
  const addImage = (value: unknown): ChannelInboundRejectionReason | null => {
    if (images.length >= CHAT_IMAGE_LIMITS.maxCount) return 'ATTACHMENT_LIMIT_EXCEEDED'
    if (!isPlainObject(value) || typeof value.url !== 'string' || !value.url || value.url.length > 4096 ||
        typeof value.aeskey !== 'string' || !value.aeskey || value.aeskey.length > 64) return 'ATTACHMENT_INVALID'
    images.push({ url: value.url, aesKey: value.aeskey })
    return null
  }

  let input = ''
  if (body.msgtype === 'text') input = normalizeText(body.text?.content)
  else if (body.msgtype === 'voice') input = normalizeText(body.voice?.content)
  else if (body.msgtype === 'image') {
    const reason = addImage(body.image)
    if (reason) return reject(reason)
  } else if (body.msgtype === 'mixed') {
    input = extractMixedText(items)
    for (const item of items) {
      if ((item.msgtype ?? item.type) !== 'image') continue
      const reason = addImage(item.image)
      if (reason) return reject(reason)
    }
  } else return { message: { ...common, kind: 'ignored', reason: 'CHANNEL_MESSAGE_UNSUPPORTED' } }

  if (images.length && isStandaloneSessionControlInput(input)) return reject('CHANNEL_IMAGE_CONTROL_UNSUPPORTED')
  const normalized = joinQuote(input, extractQuoteText(body.quote))
  if (!normalized && !images.length) return { message: { ...common, kind: 'ignored', reason: 'CHANNEL_INPUT_EMPTY' } }
  // `/clear` 与 `/new` 切换空白 Session；`/stop` 只取消当前 Session 的活动 Run。
  if (!images.length && (normalized === '/new' || normalized === '/clear' || normalized === '/stop')) {
    const command = normalized === '/new' ? 'new' : normalized === '/clear' ? 'clear' : 'stop'
    return { message: { ...common, kind: 'command', command } }
  }
  if (Buffer.byteLength(normalized, 'utf8') > (options.maxInputBytes ?? DEFAULT_CHANNEL_INPUT_MAX_BYTES)) {
    return reject('CHANNEL_INPUT_TOO_LARGE')
  }
  return images.length
    ? { message: { ...common, kind: 'input', input: normalized, imageCount: images.length }, images }
    : { message: { ...common, kind: 'input', input: normalized } }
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

function mixedItems(mixed: unknown): Record<string, unknown>[] {
  if (!isPlainObject(mixed)) return []
  const items = mixed.msg_item ?? mixed.item ?? mixed.items
  return Array.isArray(items) ? items.filter(isPlainObject) : []
}

function extractMixedText(items: readonly Record<string, unknown>[]): string {
  const texts: string[] = []
  for (const item of items) {
    if ((item.msgtype ?? item.type) !== 'text') continue
    const text = normalizeText(isPlainObject(item.text) ? item.text.content : item.content)
    if (text) texts.push(text)
  }
  return texts.join('\n')
}

function extractQuoteText(quote: unknown): string {
  if (!isPlainObject(quote)) return ''
  if (quote.msgtype === 'text' && isPlainObject(quote.text)) return normalizeText(quote.text.content)
  if (quote.msgtype === 'voice' && isPlainObject(quote.voice)) return normalizeText(quote.voice.content)
  if (quote.msgtype === 'mixed') return extractMixedText(mixedItems(quote.mixed))
  return ''
}

function joinQuote(input: string, quote: string): string {
  if (!quote) return input
  if (!input) return `[引用消息]\n${quote}`
  return `[引用消息]\n${quote}\n\n[当前消息]\n${input}`
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeOccurredAt(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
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
  return Object.assign(new Error('WeCom message is invalid'), { code: 'CHANNEL_MESSAGE_INVALID' as const })
}
