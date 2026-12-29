import { resizeImage } from '@earendil-works/pi-coding-agent'
import { CHAT_IMAGE_LIMITS, type ImageAttachment } from '@keiko/protocol'

/** 按实际容器和像素预算复用 Pi 的 Photon 校验；仅要求校验声明 MIME 的图片专用入口传第二个参数。原图不变。 */
export async function inspectChatImage(bytes: Uint8Array, claimedMime?: string): Promise<Pick<ImageAttachment, 'mimeType' | 'width' | 'height'>> {
  const buffer = Buffer.from(bytes)
  if (!buffer.length || buffer.length > CHAT_IMAGE_LIMITS.maxFileBytes) {
    throw Object.assign(new Error('图片大小须在 1 字节到 10 MiB 之间'), { code: 'ATTACHMENT_TOO_LARGE' })
  }
  let dimensions: { mimeType: ImageAttachment['mimeType']; width: number; height: number }
  try { dimensions = imageHeader(buffer) } catch { throw invalidImage() }
  if ((claimedMime !== undefined && dimensions.mimeType !== claimedMime) || !dimensions.width || !dimensions.height ||
      dimensions.width * dimensions.height > CHAT_IMAGE_LIMITS.maxPixels) throw invalidImage()
  const decoded = await resizeImage(buffer, dimensions.mimeType, {
    maxWidth: CHAT_IMAGE_LIMITS.maxPixels, maxHeight: CHAT_IMAGE_LIMITS.maxPixels,
    maxBytes: CHAT_IMAGE_LIMITS.maxFileBytes * 2,
  })
  if (!decoded || decoded.wasResized || decoded.originalWidth * decoded.originalHeight > CHAT_IMAGE_LIMITS.maxPixels) throw invalidImage()
  return { mimeType: dimensions.mimeType, width: decoded.originalWidth, height: decoded.originalHeight }
}

/** 仅识别首期容器及尺寸；完整解码交由已有 SDK，拒绝动画图片。 */
function imageHeader(b: Buffer): { mimeType: ImageAttachment['mimeType']; width: number; height: number } {
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (b.length < 33 || b.toString('ascii', 12, 16) !== 'IHDR') throw invalidImage()
    let offset = 8
    while (offset + 12 <= b.length) {
      const length = b.readUInt32BE(offset)
      if (offset + length + 12 > b.length || b.toString('ascii', offset + 4, offset + 8) === 'acTL') throw invalidImage()
      offset += length + 12
    }
    if (offset !== b.length) throw invalidImage()
    return { mimeType: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let offset = 2
    while (offset + 4 <= b.length) {
      if (b[offset++] !== 0xff) throw invalidImage()
      while (b[offset] === 0xff) offset++
      const marker = b[offset++]!
      if (marker === 0xda || marker === 0xd9) break
      if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue
      const length = b.readUInt16BE(offset)
      if (length < 2 || offset + length > b.length) throw invalidImage()
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (length < 8) throw invalidImage()
        return { mimeType: 'image/jpeg', width: b.readUInt16BE(offset + 5), height: b.readUInt16BE(offset + 3) }
      }
      offset += length
    }
    throw invalidImage()
  }
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' && b.readUInt32LE(4) + 8 === b.length) {
    const chunk = b.toString('ascii', 12, 16)
    if (chunk === 'VP8X') {
      if (b.readUInt32LE(16) !== 10 || (b[20]! & 2)) throw invalidImage()
      return { mimeType: 'image/webp', width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 }
    }
    if (chunk === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return { mimeType: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
    }
    if (chunk === 'VP8L' && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21)
      return { mimeType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
  }
  throw invalidImage()
}

function invalidImage(): Error {
  return Object.assign(new Error('图片内容无效；仅支持不超过 2500 万像素的 PNG、JPEG、WebP 静态图片'), { code: 'ATTACHMENT_INVALID' })
}
