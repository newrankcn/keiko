import { createHash } from 'node:crypto'
import type { Attachment, ConversationAttachmentBinding, ConversationAttachmentManifest,
  ConversationEntry, Session, SessionAttachmentPort } from '@keiko/protocol'

type Identity = Pick<Session, 'id' | 'agentId'>
interface ImageSlot { object: Record<string, unknown>; key: 'data' | 'blob'; path: (string | number)[]; mimeType: string }
const MANIFEST = 'keikoAttachments'
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** 仅遍历实际图片内容及结果 details；模型参数、普通字符串和宿主输入正文不作启发式改写。 */
function imageSlots(entry: ConversationEntry): ImageSlot[] {
  const slots: ImageSlot[] = []
  const visit = (value: unknown, path: (string | number)[]): void => {
    if (Array.isArray(value)) { value.forEach((item, index) => visit(item, [...path, index])); return }
    if (!isObject(value)) return
    const mimeType = value.mimeType ?? value.mediaType
    if (typeof mimeType === 'string' && mimeType.startsWith('image/')) {
      const key = typeof value.data === 'string' ? 'data' : typeof value.blob === 'string' ? 'blob' : undefined
      if (key) slots.push({ object: value, key, path: [...path, key], mimeType })
    }
    for (const [key, item] of Object.entries(value)) {
      if (!FORBIDDEN_KEYS.has(key)) visit(item, [...path, key])
    }
  }
  if (entry.type === 'message' && isObject(entry.message) && ['user', 'toolResult'].includes(String(entry.message.role))) {
    visit(entry.message.content, ['message', 'content'])
    if (entry.message.role === 'toolResult') visit(entry.message.details, ['message', 'details'])
  } else if (entry.type === 'custom_message') {
    visit(entry.content, ['content'])
    visit(entry.details, ['details'])
  } else if (entry.type === 'custom' && entry.customType === 'keiko.tool-result.v1' && isObject(entry.data)) {
    visit(entry.data.result, ['data', 'result'])
  }
  return slots
}

/** 同步 flush 只允许无图片或已经完成异步准备的 Entry，禁止把图片偷偷退回内联格式。 */
export function hasConversationImages(entry: ConversationEntry): boolean { return imageSlots(entry).length > 0 }

/** 判断持久化 Entry 是否包含宿主图片清单；无清单的普通 Entry 可同步跳过异步图片水合。 */
export function hasConversationAttachmentManifest(entry: ConversationEntry): boolean {
  return entry[MANIFEST] !== undefined
}

/** 校验无清单的持久化 Entry 不含非法内联图片，避免静默绕过附件外置约束。 */
export function assertNoInlineConversationImages(entry: ConversationEntry): void {
  if (hasConversationImages(entry)) throw invalid('Stored images require an attachment manifest')
}

/** 克隆后归档二进制，活动 Pi 消息保持原生图片；同一 pending Entry 的调用结果由上层缓存。 */
export async function externalizeConversationImages(
  session: Identity, original: ConversationEntry, files: SessionAttachmentPort | undefined, runId?: string,
): Promise<ConversationEntry> {
  if (Object.hasOwn(original, MANIFEST)) throw invalid('Native Entry contains a reserved attachment manifest')
  const entry = structuredClone(original)
  const slots = imageSlots(entry)
  if (!slots.length) return entry
  if (!files) throw invalid('Session attachment storage is unavailable')
  // 相同字节也可能来自不同上传。用户输入按消息内的图片顺序绑定，不从历史摘要猜测 ID。
  const initial = entry.type === 'message' && isObject(entry.message) && entry.message.role === 'user'
  const steer = entry.type === 'custom_message' && entry.customType === 'keiko.user-input'
  const inputRef = steer && isObject(entry.details) && typeof entry.details.inputRef === 'string' ? entry.details.inputRef : undefined
  if (steer && !inputRef) throw invalid('Missing steering input identity')
  const images = runId && (initial || steer)
    ? files.inputAttachments?.(session, runId, inputRef).filter((item) => item.kind === 'image') : undefined
  if (images && images.length !== slots.length) throw invalid('Image count differs from user input')
  const bindings: ConversationAttachmentBinding[] = []
  for (const [index, slot] of slots.entries()) {
    const data = slot.object[slot.key] as string
    const source = images?.[index]
    if (source && (source.mimeType !== slot.mimeType || createHash('sha256').update(data, 'base64').digest('hex') !== source.sha256)) {
      throw invalid('Image content differs from user input')
    }
    const attachment = source ?? await files.archive(session, { data, mimeType: slot.mimeType })
    slot.object[slot.key] = ''
    bindings.push({ path: slot.path, attachment })
  }
  entry[MANIFEST] = { version: 1, bindings } satisfies ConversationAttachmentManifest
  return entry
}

/** 按结构位置并发恢复受信清单；仅匹配实际图片槽位，不能通过清单修改任意 Entry 字段。 */
export async function hydrateConversationImages(
  session: Identity, original: ConversationEntry, files: SessionAttachmentPort | undefined,
  cache: Map<string, Promise<{ data: string; mimeType: string }>>,
): Promise<ConversationEntry> {
  const raw = original[MANIFEST]
  if (raw === undefined) {
    assertNoInlineConversationImages(original)
    return original
  }
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.bindings) || !raw.bindings.length || !files) throw invalid('Invalid attachment manifest')
  const entry = structuredClone(original)
  const slots = imageSlots(entry)
  if (slots.length !== raw.bindings.length) throw invalid('Attachment manifest has an invalid image count')
  const positions = new Set<string>()
  const loads: Array<{ slot: ImageSlot; promise: Promise<{ data: string; mimeType: string }> }> = []
  for (const value of raw.bindings) {
    if (!isObject(value) || !Array.isArray(value.path) || !validAttachment(value.attachment)) throw invalid('Invalid attachment binding')
    const key = JSON.stringify(value.path)
    if (positions.has(key)) throw invalid('Duplicate attachment binding')
    positions.add(key)
    const slot = slots.find((candidate) => JSON.stringify(candidate.path) === key)
    if (!slot || slot.object[slot.key] !== '' || slot.mimeType !== value.attachment.mimeType) throw invalid('Attachment binding does not match an image slot')
    const identity = JSON.stringify([value.attachment.id, value.attachment.sha256, value.attachment.mimeType, value.attachment.byteSize])
    let image = cache.get(identity)
    if (!image) { image = files.load(session, value.attachment); cache.set(identity, image) }
    loads.push({ slot, promise: image })
  }
  const loaded = await Promise.all(loads.map(({ promise }) => promise))
  for (let index = 0; index < loads.length; index += 1) {
    const { slot } = loads[index]!
    slot.object[slot.key] = loaded[index]!.data
  }
  delete entry[MANIFEST]
  return entry
}

/** 只读取版本化清单中的描述，供非模型子工具结果保留图片事实，不加载图片文件。 */
export function conversationImageAttachments(entry: ConversationEntry): readonly Attachment[] {
  const manifest = entry[MANIFEST] as ConversationAttachmentManifest | undefined
  return manifest?.bindings.map((binding) => binding.attachment) ?? []
}

function validAttachment(value: unknown): value is Attachment {
  return isObject(value) && typeof value.id === 'string' && /^img_[a-f0-9-]{36}$/.test(value.id) &&
    value.kind === 'image' && typeof value.fileName === 'string' && typeof value.mimeType === 'string' &&
    value.mimeType.startsWith('image/') && Number.isSafeInteger(value.byteSize) && Number(value.byteSize) > 0 &&
    typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
}

function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function invalid(message: string): Error { return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' }) }
