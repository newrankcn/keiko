import { describe, expect, it } from 'vitest'
import {
  CHAT_ATTACHMENT_LIMITS, CHAT_DOCUMENT_MIME_TYPES, CHAT_IMAGE_LIMITS, classifyInput, detectChatDocumentFormat,
  inspectChatBytes, isPlanModeOnlyRun, parseChatAttachmentIds,
  parseChatAttachments, parseImageAttachmentIds, parseSessionInputPayload, projectChatAttachment,
  SANDBOX_CHAT_ATTACHMENT_LIMITS, sandboxChatFilePath,
} from '../src/domain/index.js'
import { validateExtensionOperation } from '../src/extension/operation-validation.js'

const common = { byteSize: 100, sha256: 'a'.repeat(64) }
const file = { ...common, id: 'fil_' + crypto.randomUUID(), kind: 'file', fileName: 'settings.xml', mimeType: 'text/plain' } as const
const image = { ...common, id: 'img_' + crypto.randomUUID(), kind: 'image', fileName: 'error.png', mimeType: 'image/png', width: 1, height: 1 } as const
const items = [file, image, { ...file, id: 'fil_' + crypto.randomUUID() }]
const attachmentIds = items.map((item) => item.id)

describe('有序聊天附件契约', () => {
  it('保留同名文件、图片的顺序，仅返回公开字段，禁止重复、冒用和旧图片专用入口', () => {
    expect(parseSessionInputPayload({ input: '', attachmentIds }).attachmentIds).toEqual(attachmentIds)
    expect(parseChatAttachments(items)).toEqual(items)
    const privateFile = { ...file, virtualPath: '/inputs/s', idempotencyKeyHash: 'private' }
    expect(projectChatAttachment(privateFile)).toEqual(file)
    expect(parseChatAttachments(undefined)).toEqual([])
    expect(() => parseChatAttachments([privateFile])).toThrow()
    expect(() => parseChatAttachments([{ ...file, id: image.id }])).toThrow()
    expect(() => parseChatAttachmentIds([file.id, file.id])).toThrow()
    expect(() => parseImageAttachmentIds(attachmentIds)).toThrow()
    expect(() => parseSessionInputPayload({ input: 'x', attachments: items })).toThrow()
  })

  it('分别验证 8 件、4 图、10 MiB、20 MiB 和像素边界', () => {
    const full = Array.from({ length: 8 }, (_, i) => (i < 4 ? 'img_' : 'fil_') + crypto.randomUUID())
    expect(parseChatAttachmentIds(full)).toEqual(full)
    expect(() => parseChatAttachmentIds([...full, file.id])).toThrow()
    expect(() => parseChatAttachmentIds([...full.slice(0, 4), image.id])).toThrow()
    const byteSize = CHAT_ATTACHMENT_LIMITS.maxFileBytes
    const two = [{ ...file, byteSize }, { ...image, byteSize, width: 5000, height: 5000 }]
    expect(parseChatAttachments(two)).toEqual(two)
    expect(() => parseChatAttachments([...two, { ...items[2], byteSize: 1 }])).toThrow()
    expect(() => parseChatAttachments([{ ...file, byteSize: byteSize + 1 }])).toThrow()
    expect(() => parseChatAttachments([{ ...image, width: 5001, height: 5000 }])).toThrow()
  })

  it('新版文档与图片共用限额，格式标记出现在公开描述但不替代结构验证', () => {
    const pdf = { ...file, mimeType: CHAT_DOCUMENT_MIME_TYPES.pdf, documentFormat: 'pdf', byteSize: CHAT_ATTACHMENT_LIMITS.maxFileBytes } as const
    const xls = { ...items[2]!, mimeType: CHAT_DOCUMENT_MIME_TYPES.xls, documentFormat: 'xls', byteSize: pdf.byteSize - image.byteSize } as const
    const mixed = [pdf, image, xls]
    expect(parseChatAttachments(mixed)).toEqual(mixed)
    validateExtensionOperation('sessions.inputs.get', 'output', { sessionId: 's', revision: 1, pausedReason: null, activeRunId: null,
      inputs: [{ id: '1', revision: 1, state: 'queued', delivery: 'queue', input: '', references: [], attachments: mixed, errorCode: null }] })
    expect(() => parseChatAttachments([{ ...pdf, byteSize: pdf.byteSize + 1 }])).toThrow(/10 MiB/)
    expect(() => parseChatAttachments([pdf, image, { ...xls, byteSize: xls.byteSize + 1 }])).toThrow(/20 MiB/)
    expect(() => parseChatAttachments([{ ...pdf, documentFormat: 'xlsx' }])).toThrow(/格式与类型不符/)
    expect(detectChatDocumentFormat(Buffer.from('PK\x03\x04'))).toBe('xlsx') // 候选 ZIP 容器仍要交给 Gateway 验证
  })

  it('只在校验已受理的旧沙盒清单时使用历史数据预算，虚拟路径不采用原始文件名', () => {
    const big = { ...file, fileName: '销售 2026.XLSX', mimeType: 'application/octet-stream', byteSize: SANDBOX_CHAT_ATTACHMENT_LIMITS.maxFileBytes }
    const other = { ...big, id: items[2]!.id }
    expect(() => parseChatAttachments([big])).toThrow(/10 MiB/)
    expect(parseChatAttachments([big, other], 'sandbox')).toEqual([big, other])
    expect(() => parseChatAttachments([big, other, image], 'sandbox')).toThrow(/100 MiB/)
    expect(() => parseChatAttachments([{ ...big, byteSize: big.byteSize + 1 }], 'sandbox')).toThrow(/50 MiB/)
    expect(() => parseChatAttachments([{ ...image, byteSize: CHAT_IMAGE_LIMITS.maxFileBytes + 1 }], 'sandbox')).toThrow(/10 MiB/)
    expect(sandboxChatFilePath(big)).toBe(`/attachments/${big.id}.xlsx`)
    expect(sandboxChatFilePath({ ...big, fileName: '未知数据' })).toBe(`/attachments/${big.id}`)
  })

  it('按原始内容识别，拒绝只有 BOM、二进制、非 UTF-8 和伪装文档', () => {
    expect(inspectChatBytes(Buffer.from('\ufeff<xml/>'), 'no-extension')).toBe('file')
    expect(inspectChatBytes(Buffer.from('代码'), 'image.png')).toBe('file')
    expect(inspectChatBytes(Uint8Array.of(255, 216), 'log')).toBe('image')
    for (const data of [Buffer.alloc(0), Buffer.from('\ufeff'), Buffer.from('a\0b'), Uint8Array.of(255), Buffer.from('%PDF-1.4')]) {
      expect(() => inspectChatBytes(data, 'input.txt')).toThrow()
    }
    expect(() => inspectChatBytes(Buffer.from('PK\x03\x04'), 'table.xlsx')).toThrow(/CSV/)
  })

  it('仅本地 /plan 有附件时投递模型，手写与标签一致，其他控制命令保留边界', () => {
    for (const commandSpans of [undefined, [{ start: 0, end: 5 }]]) {
      const plan = { input: '/plan', commandSpans, execution: { origin: { kind: 'local' } } }
      expect(isPlanModeOnlyRun(plan)).toBe(true)
      for (const attachments of [[file], [image], items]) {
        expect(isPlanModeOnlyRun({ ...plan, attachments })).toBe(false)
        expect(classifyInput(plan.input, commandSpans, attachments.length)).toMatchObject({ plan: true, task: '', control: undefined })
        expect(parseSessionInputPayload({ input: plan.input, commandSpans, attachmentIds: attachments.map((item) => item.id) }).input).toBe('/plan')
      }
    }
    for (const input of ['/new', '/compact']) expect(() => parseSessionInputPayload({ input, attachmentIds })).toThrow()
  })

  it('扩展实际 IPC Schema 接受同一有序清单并拒绝文件内部字段', () => {
    validateExtensionOperation('attachments.getLimits', 'output', { ...CHAT_IMAGE_LIMITS, attachmentLimits: CHAT_ATTACHMENT_LIMITS })
    validateExtensionOperation('attachments.upload', 'output', file)
    validateExtensionOperation('sessions.inputs.enqueue', 'input', ['s', { input: '', attachmentIds }])
    validateExtensionOperation('sessions.inputs.get', 'output', { sessionId: 's', revision: 1, pausedReason: null, activeRunId: null,
      inputs: [{ id: '1', revision: 1, state: 'queued', delivery: 'queue', input: '', references: [], attachments: items, errorCode: null }] })
    expect(() => validateExtensionOperation('attachments.upload', 'output', { ...file, storageKey: 'secret' })).toThrow()
  })
})
