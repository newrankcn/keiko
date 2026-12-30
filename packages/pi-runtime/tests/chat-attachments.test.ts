import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ATTACHMENT_DOCUMENT_TOOL_NAME, sandboxChatFilePath, type ChatAttachment, type ChatAttachmentPort, type ChatFileAttachment, type ToolContext } from '@keiko/protocol'
import { conversationImageAttachments, externalizeConversationImages, hydrateConversationImages } from '../src/conversation-attachments.js'
import { PiTaskRuntime } from '../src/task-runtime.js'
import { createToolNameMap } from '../src/tool-name-map.js'
import { attachmentExcerpt, attachmentManifest, createAttachmentDocumentReadTool, createAttachmentReadTool } from '../src/attachment-tool.js'
import { PiConversationStore } from '../src/conversation-store.js'
import { createSandboxTools } from '../src/sandbox-tools.js'

const file = { id: 'fil_' + crypto.randomUUID(), kind: 'file', fileName: 'settings.xml', mimeType: 'text/plain', byteSize: 10, sha256: 'a'.repeat(64) } as const
const image = { ...file, id: 'img_' + crypto.randomUUID(), kind: 'image', fileName: 'error.png', mimeType: 'image/png', width: 1, height: 1 } as const
const items: ChatAttachment[] = [file, image, { ...file, id: 'fil_' + crypto.randomUUID(), fileName: 'build.log' }]
const context = { sessionId: 's', agentId: 'main', runId: 'r', toolCallId: 'tc', signal: new AbortController().signal,
  maxOutputBytes: 512, runConfig: { executionMode: 'host', resourceAccess: { enabledTools: ['attachment_read'] } } } as unknown as ToolContext

describe('模型按需读取附件', () => {
  it('按消息编号而非类型编号，纯图不改变原生输入，恢复工具结果只加载图片', async () => {
    expect(attachmentManifest([image])).toBe('')
    const manifest = JSON.parse(attachmentManifest(items).split('\n')[1]!)
    expect(manifest).toMatchObject([{ number: 1, id: file.id }, { number: 2, id: image.id, imageNumber: 1 }, { number: 3, id: items[2]!.id }])
    const load = vi.fn(async () => ({ mimeType: 'image/png', data: 'AA==' }))
    const store = new PiConversationStore({} as never, () => ({ load, archive: vi.fn() }))
    const result = await store.restoreToolResult({ id: 's', agentId: 'main' }, { toolCallId: 'tc', status: 'succeeded', output: '结果',
      durationMs: 1, isTruncated: false, attachments: items })
    expect(load).toHaveBeenCalledTimes(1)
    expect(result.details.attachments).toEqual(items)
    expect(result.content).toEqual([{ type: 'text', text: '结果' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }])
  })

  it('沙盒按同一清单提供只读虚拟路径，图片仍映射到视觉输入而非沙盒路径', () => {
    const manifest = attachmentManifest(items, 'sandbox')
    expect(manifest).toContain('sandbox_python')
    const entries = JSON.parse(manifest.split('\n')[1]!)
    expect(entries).toMatchObject([{ number: 1, id: file.id, virtualPath: sandboxChatFilePath(file) },
      { number: 2, id: image.id, imageNumber: 1 }, { number: 3, id: items[2]!.id }])
    expect(entries[1]).not.toHaveProperty('virtualPath')
    expect(attachmentManifest([image], 'sandbox')).toBe('')
  })

  it.each(['initial', 'steer'])('%s：同字节的两张图也复用各自 ID，文件不创建图片槽位', async (kind) => {
    const session = { id: 's', agentId: 'main' }
    const first = { ...image, byteSize: 1, sha256: createHash('sha256').update(Buffer.of(0)).digest('hex') }
    const second = { ...first, id: 'img_' + crypto.randomUUID() }
    const input = [file, first, items[2]!, second]
    const part = { type: 'image', data: 'AA==', mimeType: 'image/png' }
    const content = [{ type: 'text', text: attachmentManifest(input) }, part, { ...part }]
    const entry = { id: 'e', parentId: null, timestamp: new Date().toISOString(), ...(kind === 'steer'
      ? { type: 'custom_message', customType: 'keiko.user-input', details: { runId: 'r', inputRef: '3' }, content }
      : { type: 'message', message: { role: 'user', content } }) }
    const files = { inputAttachments: vi.fn(() => input), archive: vi.fn(), load: vi.fn(async () => part) }
    const saved = await externalizeConversationImages(session, entry, files, 'r')
    expect(files.inputAttachments).toHaveBeenCalledWith(session, 'r', kind === 'steer' ? '3' : undefined)
    expect(conversationImageAttachments(saved)).toEqual([first, second])
    expect(JSON.stringify(saved)).not.toContain('AA==')
    expect(await hydrateConversationImages(session, saved, files, new Map())).toEqual(entry)
    expect(files.load).toHaveBeenCalledTimes(2)
    part.data = 'AQ=='
    await expect(externalizeConversationImages(session, entry, files, 'r')).rejects.toMatchObject({ code: 'STORAGE_CONSISTENCY_ERROR' })
    expect(files.archive).not.toHaveBeenCalled()
  })

  it.each(['current', 'previous', 'codemode'])('%s：缺少原生结果时从已提交的混合结果恢复，不再次执行工具', async (mode) => {
    const name = mode === 'codemode' ? 'codemode' : 'read'
    const result = { toolCallId: 'tc', status: 'succeeded', output: '定稿', durationMs: 1, isTruncated: false, attachments: items }
    const invocation = { name, toolCallId: 'tc', arguments: '{}', status: 'succeeded', result, finishedAt: 'done' }
    const store = { getRunReopen: async () => null, getToolInvocation: async () => invocation, listToolInvocationsByRun: async () => [invocation] }
    const load = vi.fn(async () => ({ data: 'AA==', mimeType: 'image/png' }))
    const conversationStore = new PiConversationStore({} as never, () => ({ load, archive: vi.fn() }))
    const invoke = vi.fn()
    const runtime = new PiTaskRuntime(store as never, { invoke } as never, {} as never, {} as never, {} as never, {} as never,
      undefined, { conversationStore })
    const run = { id: 'r', sessionId: 's', agentId: 'main' }
    const marker = { id: 'marker', type: 'custom', customType: 'keiko.run', data: { runId: mode === 'previous' ? 'old' : run.id } }
    const assistant = { id: 'a', type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name, id: 'tc', arguments: {} }] } }
    const manager = { getBranch: () => [marker, assistant], appendMessage: vi.fn(),
      buildSessionProjection: () => ({ entries: [{ sourceEntry: assistant, messages: [assistant.message] }] }) }
    const names = createToolNameMap([name])
    const ctx = { runId: run.id, sessionId: run.sessionId, config: { agentId: run.agentId, codemode: true }, signal: context.signal }
    const internal = runtime as unknown as {
      executionConfigurations: Map<string, { config: typeof ctx.config }>
      resumePendingToolCalls(manager: unknown, context: unknown, names: unknown): Promise<void>
      reconcileAbandonedToolCalls(manager: unknown, run: unknown, names: unknown): Promise<void>
      reconcileCodemodeResults(manager: unknown, run: unknown): Promise<void>
    }
    internal.executionConfigurations.set(run.id, { config: ctx.config })
    if (mode === 'previous') await internal.reconcileAbandonedToolCalls(manager, run, names)
    else if (mode === 'codemode') await internal.reconcileCodemodeResults(manager, run)
    else await internal.resumePendingToolCalls(manager, ctx, names)
    expect(invoke).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledExactlyOnceWith({ id: 's', agentId: 'main' }, image)
    expect(manager.appendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      toolCallId: 'tc', isError: false, details: { attachments: items },
      content: [{ type: 'text', text: '定稿' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }],
    }))
  })

  it('处理跨平台换行、字面关键词和超长行，UTF-16 续读不切断字符且遵守输出字节上限', () => {
    const line = '🔧配置'.repeat(600)
    const source = 'one\r\n' + line + '\rERROR[42].*'
    let current = { line: 2, column: 0 }
    let joined = ''
    for (let n = 0; n < 100 && current.line === 2; n++) {
      const output = attachmentExcerpt(source, { ...current, limit: 1 }, 512)
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(512)
      const page = JSON.parse(output)
      expect(page.lines[0].text.isWellFormed()).toBe(true)
      joined += page.lines[0].text
      current = page.next
    }
    expect(joined).toBe(line)
    expect(current).toEqual({ line: 3, column: 0 })
    expect(JSON.parse(attachmentExcerpt(source, { query: '[42].*' }, 512))).toEqual({ lines: [{ line: 3, column: 0, text: 'ERROR[42].*' }], next: null })
    expect(() => attachmentExcerpt(source, { line: 2, column: 1 }, 512)).toThrow()
    expect(() => attachmentExcerpt(source, { limit: 501 }, 512)).toThrow()
  })

  it('仅凭受信执行上下文向宿主请求 ID，不接受路径、未启用工具或取消后的读取', async () => {
    const readText = vi.fn(async () => 'a\nb')
    const tool = createAttachmentReadTool({ readText })
    const result = await tool.execute({ id: file.id, line: 2 }, context)
    expect(JSON.parse(result.output).lines).toEqual([{ line: 2, column: 0, text: 'b' }])
    expect(readText).toHaveBeenCalledWith({ sessionId: 's', agentId: 'main', runId: 'r' }, file.id, context.signal)
    await expect(tool.execute({ id: '/etc/x' }, context)).rejects.toMatchObject({ code: 'TOOL_DENIED' })
    await expect(tool.execute({ id: file.id }, { ...context, runConfig: undefined })).rejects.toMatchObject({ code: 'TOOL_DENIED' })
    await expect(tool.execute({ id: file.id }, { ...context, signal: AbortSignal.abort() })).rejects.toThrow()
    expect(readText).toHaveBeenCalledTimes(1)
    const isolated = { ...context, runConfig: { ...context.runConfig!, executionMode: 'sandbox' as const } }
    await expect(tool.execute({ id: file.id }, isolated)).resolves.toMatchObject({ status: 'succeeded' })
    expect(readText).toHaveBeenLastCalledWith({ sessionId: 's', agentId: 'main', runId: 'r' }, file.id, context.signal)
  })

  it.each(['host', 'sandbox'] as const)('%s 文件清单和文档工具按已送达 ID 分段读取，不接收路径或宿主归属参数', async (executionMode) => {
    const pdf: ChatFileAttachment = { ...file, fileName: 'report.pdf', mimeType: 'application/pdf', documentFormat: 'pdf' }
    const manifest = attachmentManifest([image, pdf], executionMode)
    expect(manifest).toContain(ATTACHMENT_DOCUMENT_TOOL_NAME)
    const [, entry] = JSON.parse(manifest.split('\n')[1]!)
    expect(entry).toMatchObject({ number: 2, documentFormat: 'pdf', id: pdf.id })
    expect(entry.virtualPath).toBe(executionMode === 'sandbox' ? sandboxChatFilePath(pdf) : undefined)
    const readDocument = vi.fn<NonNullable<ChatAttachmentPort['readDocument']>>(async () =>
      ({ format: 'pdf', page: 2, text: '摘要', noText: false, nextOffset: null }))
    const tool = createAttachmentDocumentReadTool({ readDocument })
    const scope = { ...context, runConfig: { ...context.runConfig!, executionMode, resourceAccess: {
      ...context.runConfig!.resourceAccess, enabledTools: [ATTACHMENT_DOCUMENT_TOOL_NAME],
    } } }
    const result = await tool.execute({ id: pdf.id, page: 2 }, scope)
    expect(readDocument).toHaveBeenCalledExactlyOnceWith({ agentId: 'main', runId: 'r', sessionId: 's' }, pdf.id, { page: 2 }, 512, scope.signal)
    expect(JSON.parse(result.output)).toMatchObject({ page: 2, text: '摘要' })
    await expect(tool.execute({ id: '/attachments/report.pdf' }, scope)).rejects.toThrow()
    await expect(tool.execute({ id: pdf.id, rows: 101 }, scope)).rejects.toThrow()
    await expect(tool.execute({ id: pdf.id, sessionId: 'other' }, scope)).rejects.toThrow()
    await expect(tool.execute({ id: pdf.id }, { ...scope, runConfig: undefined })).rejects.toMatchObject({ code: 'TOOL_DENIED' })
    await expect(tool.execute({ id: pdf.id }, { ...scope, signal: AbortSignal.abort() })).rejects.toThrow()
    expect(readDocument).toHaveBeenCalledTimes(1)
  })

  it('sandbox_files 在预算不足时从最后实际返回的 ID 续读，不调用全量列表', async () => {
    const files = Array.from({ length: 4 }, () => ({ ...file, id: 'fil_' + crypto.randomUUID(), category: 'upload', virtualPath: '/inputs/settings.xml' }))
    const listFilePage = vi.fn(async () => ({ items: files, nextCursor: null }))
    const [tool] = createSandboxTools({} as never, { listFilePage } as never)
    const result = await tool!.execute({ limit: 4 }, { ...context, runConfig: { ...context.runConfig!, executionMode: 'sandbox' } })
    const page = JSON.parse(result.output)
    expect(listFilePage).toHaveBeenCalledWith('s', { limit: 4 }, {
      scope: { agentId: 'main', sessionId: 's', runId: 'r', executionMode: 'sandbox' }, mcpEnabled: true,
    })
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(context.maxOutputBytes)
    expect(page.files.length).toBeLessThan(4)
    expect(page.nextCursor).toBe(page.files.at(-1).id)
  })
})
