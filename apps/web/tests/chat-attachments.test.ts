import { CHAT_ATTACHMENT_LIMITS, type ChatAttachment } from '@keiko/protocol/domain'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { MessageAttachments } from '../src/features/conversation/MessageAttachments.js'
import { uploadSandboxFiles } from '../src/features/conversation/SandboxFilesBar.js'
import { uploadSessionFile } from '../src/models/gateway/api.js'
import { promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'
import { draftAttachmentErrors, inspectDraftAttachment, uploadChatAttachments, type LocalConversationAttachment } from '../src/models/conversation/chat-attachments.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: {}, getGatewayInstanceId: () => undefined, uploadSessionFile: vi.fn() }))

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

  it('沙盒批量上传重试只补未确认文件，使用原键，离开会话后不派发余项', async () => {
    const batch = local().map(({ file, id }) => ({ file, idempotencyKey: 'upload_' + id }))
    const api = vi.mocked(uploadSessionFile).mockReset()
    const controller = new AbortController()
    api.mockResolvedValueOnce({} as never).mockRejectedValueOnce(new Error('回执丢失'))
    const result = await uploadSandboxFiles('s', batch, controller.signal)
    expect(result).toMatchObject({ confirmed: 1, remaining: batch.slice(1), error: '回执丢失' })
    expect(await uploadSandboxFiles('s', result.remaining, controller.signal)).toMatchObject({ confirmed: 2, remaining: [] })
    expect(api.mock.calls.map(([id, , , options]) => [id, options?.idempotencyKey])).toEqual([
      ['s', 'upload_0'], ['s', 'upload_1'], ['s', 'upload_1'], ['s', 'upload_2'],
    ])
    api.mockClear().mockImplementationOnce(async () => { controller.abort(); return {} as never })
    await expect(uploadSandboxFiles('s', batch, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(api).toHaveBeenCalledTimes(1)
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
