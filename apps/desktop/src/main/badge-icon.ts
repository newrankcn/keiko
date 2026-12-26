import { deflateSync } from 'node:zlib'

const BADGE_SIZE = 16

/** 3x5 像素点阵字模，用于在 16x16 Windows 任务栏覆层图标内清晰绘制 1-9 与 +。 */
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'],
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0)
  return Buffer.concat([length, typeBytes, data, crc])
}

/**
 * 纯内存生成 16x16 RGBA PNG 格式的 Windows 任务栏角标图（1-9 / 9+）。
 * 零外部原生依赖，跨字节序稳定且可直接传给 Electron nativeImage.createFromBuffer。
 */
export function createWindowsBadgePngBuffer(count: number): Buffer | null {
  const safe = Number.isFinite(count) ? Math.floor(count) : 0
  if (safe <= 0) return null

  const rgba = Buffer.alloc(BADGE_SIZE * BADGE_SIZE * 4)
  const center = (BADGE_SIZE - 1) / 2
  const radius = 7.4

  for (let y = 0; y < BADGE_SIZE; y++) {
    for (let x = 0; x < BADGE_SIZE; x++) {
      const dx = x - center
      const dy = y - center
      const dist = Math.hypot(dx, dy)
      if (dist > radius + 0.5) continue
      const alpha = dist <= radius - 0.5 ? 255 : Math.max(0, Math.min(255, Math.round((radius + 0.5 - dist) * 255)))
      const idx = (y * BADGE_SIZE + x) * 4
      // 醒目但不刺眼的红色角标底色（#dc2626）
      rgba[idx] = 220
      rgba[idx + 1] = 38
      rgba[idx + 2] = 38
      rgba[idx + 3] = alpha
    }
  }

  const label = safe > 9 ? '9+' : String(safe)
  const chars = label.split('')
  const totalWidth = chars.length * 3 + (chars.length - 1)
  const startX = Math.floor((BADGE_SIZE - totalWidth) / 2)
  const startY = Math.floor((BADGE_SIZE - 5) / 2)

  for (let ci = 0; ci < chars.length; ci++) {
    const glyph = GLYPHS[chars[ci]!]
    if (!glyph) continue
    const offsetX = startX + ci * 4
    for (let gy = 0; gy < glyph.length; gy++) {
      const row = glyph[gy]!
      for (let gx = 0; gx < row.length; gx++) {
        if (row[gx] !== '1') continue
        const px = offsetX + gx
        const py = startY + gy
        if (px < 0 || px >= BADGE_SIZE || py < 0 || py >= BADGE_SIZE) continue
        const idx = (py * BADGE_SIZE + px) * 4
        rgba[idx] = 255
        rgba[idx + 1] = 255
        rgba[idx + 2] = 255
        rgba[idx + 3] = 255
      }
    }
  }

  // 每行前置 1 字节 PNG filter=0
  const raw = Buffer.alloc(BADGE_SIZE * (BADGE_SIZE * 4 + 1))
  for (let y = 0; y < BADGE_SIZE; y++) {
    const rowStart = y * (BADGE_SIZE * 4 + 1)
    raw[rowStart] = 0
    rgba.copy(raw, rowStart + 1, y * BADGE_SIZE * 4, (y + 1) * BADGE_SIZE * 4)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(BADGE_SIZE, 0)
  ihdr.writeUInt32BE(BADGE_SIZE, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}
