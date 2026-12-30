import { CHAT_ATTACHMENT_LIMITS, CHAT_DOCUMENT_ATTACHMENT_LIMITS, SANDBOX_CHAT_ATTACHMENT_LIMITS, sandboxChatFilePath, type ChatAttachment, type FileAttachment } from '@keiko/protocol/domain'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { MessageAttachments, SessionFileCards } from '../src/features/conversation/MessageAttachments.js'
import { toSessionFileMentions } from '../src/features/conversation/useFileMentions.js'
import { getNewSessionDraftKey, promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'
import { attachmentFormatHint, draftAttachmentErrors, inspectDraftAttachment, uploadChatAttachments, type LocalConversationAttachment } from '../src/models/conversation/chat-attachments.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: {}, getGatewayInstanceId: () => undefined }))

const local = (): LocalConversationAttachment[] => ['settings.xml', 'error.png', 'build.log'].map((name, i) => ({
  id: String(i), file: new File(['<xml/>'], name), kind: i === 1 ? 'image' : 'file',
}))
const attachments: ChatAttachment[] = local().map(({ file, kind }) => {
  const common = { fileName: file.name, byteSize: file.size, sha256: 'a'.repeat(64) }
  return kind === 'image' ? { ...common, kind, mimeType: 'image/png', id: 'img_' + crypto.randomUUID(), width: 1, height: 1 }
    : { ...common, kind, mimeType: 'text/plain', id: 'fil_' + crypto.randomUUID() }
})

describe('Web 有序草稿与回执', () => {
  it('XML 不受视觉能力限制，旧服务提示升级且保留文件，实际图片单独反馈', async () => {
    const items = local()
    const xml = await inspectDraftAttachment({ ...items[0]!, checking: true }, CHAT_ATTACHMENT_LIMITS)
    expect(xml).toMatchObject({ kind: 'file', checking: false, file: items[0]!.file })
    expect(draftAttachmentErrors(items, CHAT_ATTACHMENT_LIMITS, null, '无视觉')).toEqual([null, '无视觉', null])
    expect(draftAttachmentErrors(items, CHAT_ATTACHMENT_LIMITS, '请升级', null)).toEqual(['请升级', null, '请升级'])
    expect((await inspectDraftAttachment({ ...xml, file: new File(['%PDF-1'], 'a.xml') }, CHAT_ATTACHMENT_LIMITS)).error).toContain('PDF')
  })

  it.each(['host', 'sandbox'] as const)('%s 按新版 Gateway 能力只预检支持的候选，不根据后缀或 MIME 判定，也不上传', async (mode) => {
    const inspect = (payload: BlobPart, name: string) => inspectDraftAttachment({ id: 'local', kind: 'file', checking: true,
      file: new File([payload], name, { type: 'application/octet-stream' }) }, CHAT_DOCUMENT_ATTACHMENT_LIMITS, mode)
    expect(attachmentFormatHint(CHAT_DOCUMENT_ATTACHMENT_LIMITS)).toContain('PDF · .xlsx · .xls · 单个最多 10 MiB')
    expect(attachmentFormatHint(CHAT_ATTACHMENT_LIMITS)).not.toContain('PDF')
    for (const payload of ['%PDF-1.4\n', Uint8Array.of(0x50, 0x4b, 3, 4), Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)]) {
      const candidate = await inspect(payload, '附件.bin')
      expect(candidate).toMatchObject({ kind: 'file', checking: false })
      expect(candidate).not.toHaveProperty('error')
      expect(candidate).not.toHaveProperty('uploaded')
    }
    expect(await inspect(Uint8Array.of(0, 255), '伪装资料.xlsx')).toHaveProperty('error')
    expect(await inspect('', '空文档.pdf')).toHaveProperty('error')
  })

  it('逆序完成、部分失败和同会话重试保持原序，仅缺项重传，另一会话不复用回执', async () => {
    const items = local()
    const first = Promise.withResolvers<ChatAttachment>()
    const pending = uploadChatAttachments('s', items, async (item) => {
      if (item.id === '0') return first.promise
      if (item.id === '2') throw new Error('上传失败')
      return attachments[1]!
    })
    await Promise.resolve()
    first.resolve(attachments[0]!)
    await expect(pending).rejects.toThrow('上传失败')
    const retry = vi.fn(async (item: LocalConversationAttachment) => attachments[Number(item.id)]!)
    const ids = attachments.map((item) => item.id)
    expect(await uploadChatAttachments('s', items, retry)).toEqual(ids)
    expect(await uploadChatAttachments('s', items, retry)).toEqual(ids)
    expect(retry.mock.calls.map(([item]) => item.id)).toEqual(['2'])
    await uploadChatAttachments('other', items, retry)
    expect(retry).toHaveBeenCalledTimes(4)
  })

  it('预检乱序完成时只更新原卡片，迁移、移除和切换会话不改变正文或复活附件', () => {
    const drafts = promptDraftStore.getState()
    const pending = local().map((item) => ({ ...item, checking: true }))
    try {
      drafts.updateDraft('draft', (draft) => ({ ...draft, input: '/plan', tags: [{ start: 0, end: 5 }], attachments: pending }))
      drafts.moveDraft('draft', 'session:1')
      drafts.updateDraft('session:2', (draft) => ({ ...draft, input: '<xml/>' }))
      drafts.updateDraft('session:1', (draft) => ({ ...draft, attachments: draft.attachments.slice(0, 2) }))
      for (const item of pending.reverse()) drafts.finishAttachment({ ...item, checking: false })
      const current = promptDraftStore.getState().drafts
      expect(current['draft']).toBeUndefined()
      expect(current['session:1']).toMatchObject({ input: '/plan', tags: [{ start: 0, end: 5 }],
        attachments: [{ id: '0', checking: false }, { id: '1', checking: false }] })
      expect(current['session:2']).toMatchObject({ input: '<xml/>', attachments: [] })
    } finally { drafts.clearDrafts() }
  })

  it('连接旧沙盒 Gateway 保持旧附件能力，不提前上传；同名资料按服务端路径区分', async () => {
    const item = { id: 'file', file: new File([Uint8Array.of(0x50, 0x4b, 3, 4, 0xff)], '2026.XLSX'), kind: 'file' as const, checking: true }
    expect((await inspectDraftAttachment(item, CHAT_ATTACHMENT_LIMITS)).error).toContain('Excel')
    const data = await inspectDraftAttachment(item, SANDBOX_CHAT_ATTACHMENT_LIMITS, 'sandbox')
    expect(data).toMatchObject({ kind: 'file', checking: false, file: item.file })
    expect(data).not.toHaveProperty('uploaded')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const mislabeledImage = { ...item, file: new File([Uint8Array.from(png)], 'photo.bin') }
    expect((await inspectDraftAttachment(mislabeledImage, SANDBOX_CHAT_ATTACHMENT_LIMITS, 'sandbox')).kind).toBe('image')
    const sandbox = getNewSessionDraftKey(null, 'analyst')
    const drafts = promptDraftStore.getState()
    try {
      drafts.updateDraft(sandbox, (draft) => ({ ...draft, attachments: [data] }))
      expect(promptDraftStore.getState().drafts[sandbox]?.attachments).toEqual([data])
      expect(promptDraftStore.getState().drafts[getNewSessionDraftKey(null, 'other')]).toBeUndefined()
      expect(promptDraftStore.getState().drafts[getNewSessionDraftKey(null)]).toBeUndefined()
    } finally { drafts.clearDrafts() }

    const files = [0, 2].map((index): FileAttachment => {
      const file = { ...attachments[index]!, kind: 'file' as const, fileName: '2026.XLSX' }
      return { ...file, category: 'upload', source: { kind: 'upload' }, virtualPath: sandboxChatFilePath(file) }
    })
    const mentions = toSessionFileMentions({ items: files, nextCursor: files[1]!.id }, 'xlsx')
    expect(mentions.entries.map(({ path }) => path)).toEqual(files.map(({ virtualPath }) => virtualPath))
    expect(new Set(mentions.entries.map(({ relativePath }) => relativePath)).size).toBe(2)
    expect(mentions.truncated).toBe(true)
  })

  it('产物按会话下载，只有支持的位图显示预览入口，不内联 HTML 或 SVG', () => {
    const base = { id: 'fil_' + crypto.randomUUID(), kind: 'file', category: 'report', byteSize: 128, sha256: 'a'.repeat(64),
      source: { kind: 'script', runId: 'run', toolCallId: 'tool' }, virtualPath: '/inputs/report' } as const
    const html = renderToStaticMarkup(createElement(SessionFileCards, { sessionId: 's', files: [
      { ...base, fileName: 'result.png', mimeType: 'image/png' },
      { ...base, id: 'fil_' + crypto.randomUUID(), fileName: 'result.html', mimeType: 'text/html' },
      { ...base, id: 'fil_' + crypto.randomUUID(), fileName: 'result.svg', mimeType: 'image/svg+xml' },
    ] }))
    expect(html).toContain('预览 result.png')
    expect(html).toContain('下载 result.html')
    expect(html).toContain('下载 result.svg')
    expect(html).not.toContain('预览 result.html')
    expect(html).not.toContain('预览 result.svg')
  })

  it('历史只为图片生成加载槽位，文件保留原序、下载按钮和移除操作', () => {
    const html = renderToStaticMarkup(createElement(MessageAttachments, { sessionId: 's', attachments, onRemove: vi.fn() }))
    expect(html.indexOf('下载 settings.xml')).toBeGreaterThan(0)
    expect(html.indexOf('加载图片')).toBeGreaterThan(html.indexOf('下载 settings.xml'))
    expect(html.indexOf('下载 build.log')).toBeGreaterThan(html.indexOf('加载图片'))
    expect(html.match(/移除附件 /g)).toHaveLength(3)
    expect(html.match(/加载图片/g)).toHaveLength(1)
  })
})
