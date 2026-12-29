import { describe, expect, it } from 'vitest'
import { chatImageModelError } from '../src/models/conversation/chat-attachments.js'
import { formatErrorCode } from '../src/models/conversation/status-mapping.js'

describe('Web 聊天图片能力提示', () => {
  it('只允许明确声明支持图片的模型；未加载能力与已知不支持分开提示', () => {
    expect(chatImageModelError(true)).toBeNull()
    expect(chatImageModelError(false)).toBe('当前模型不支持图片，请选择支持视觉的模型')
    expect(chatImageModelError(undefined)).toContain('无法确认当前模型的图片能力')
  })

  it('排队后模型切换导致的图片失败仍提示切换视觉模型，不当作未知结果', () => {
    expect(formatErrorCode('MODEL_IMAGE_UNSUPPORTED')).toMatchObject({
      title: '当前模型不支持图片', detail: expect.stringContaining('支持视觉的模型'), isUnknownOutcome: false,
    })
    expect(formatErrorCode('MODEL_NOT_FOUND').title).toBe('模型不可用')
  })
})
