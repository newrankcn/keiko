import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConversationRunView, ConversationToolView, FilePreview, ToolFileChange } from '@keiko/protocol/gateway'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  loadMarkdownChangePreview,
  MarkdownChangePreview,
  resolveMarkdownChangePreview,
  type MarkdownChangePreviewContext,
} from '../src/features/conversation/MarkdownChangePreview.js'
import { RunFileChangePanel } from '../src/features/conversation/RunFileChanges.js'
import { gatewayClient } from '../src/models/gateway/api.js'
import { MarkdownContent } from '../src/ui/MarkdownContent.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: { getFilePreview: vi.fn() } }))

const getFilePreview = vi.mocked(gatewayClient.getFilePreview)
const date = '2026-12-30T00:00:00.000Z'
const session = { id: 'sess_1', agentId: 'main', executionMode: 'host' } as const
const agent = { id: 'main', executionMode: 'host', accessMode: 'auto' } as const
const previewContext: MarkdownChangePreviewContext = {
  session, agent, canReadFileManager: true, canFullAccess: false,
  roots: [{ path: '/workspace/main' }, { path: '/workspace/docs' }, { path: '/workspace/docs/guides' }],
}
const directory = '/workspace/docs/guides'
const path = `${directory}/Guide.md`
const target = { agentId: agent.id, sessionId: session.id, directory, path }

function changeViews(filePath: string, changes: readonly Partial<ToolFileChange>[]): ConversationRunView[] {
  const origin = { kind: 'local' } as const
  const tools = changes.map((overrides, index): ConversationToolView => {
    const toolCallId = `call_${index}`
    return {
      toolCallId, name: index ? 'edit' : 'write', arguments: {}, status: 'succeeded', createdAt: date, updatedAt: date,
      result: { toolCallId, status: 'succeeded', output: '', isTruncated: false, durationMs: 1,
        fileChange: { path: filePath, kind: index ? 'modified' : 'added', additions: 1, deletions: 0,
          patch: `@@ -0,0 +1 @@\n+历史内容 ${index}`, patchTruncated: false, ...overrides } },
    }
  })
  return [{
    run: { id: 'run_1', sessionId: session.id, agentId: agent.id, input: '更新文件', status: 'completed', modelTurns: 1,
      execution: { version: 1, baseSessionKey: 's1', runtimeKey: 's1', origin },
      createdAt: date, updatedAt: date, result: null, errorReason: null },
    origin, tools, lastEventSeq: 1, compactionAttemptId: null, blocks: [], questions: [],
    pendingQuestion: null, pendingApproval: null, messages: [],
  }]
}

function render(node: ReactElement): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, node))
}

beforeEach(() => { getFilePreview.mockReset() })

describe('改动详情的 Markdown 预览', () => {
  it.each(['.md', '.MARKDOWN', '.mdown'])('为 %s 显示切换入口，默认仍显示历史补丁且不读取当前文件', (ext) => {
    const filePath = `${directory}/Guide${ext}`
    const views = changeViews(filePath, [{ patchTruncated: true }, { patch: null, additions: null, deletions: null }])
    const html = render(createElement(RunFileChangePanel, { views, path: filePath, previewContext }))

    expect(html).toContain('aria-pressed="true">差异')
    expect(html).toContain('aria-pressed="false">预览')
    expect(html).toContain('第 1 次写入')
    expect(html).toContain('历史内容 0')
    expect(html).toContain('第 2 次编辑')
    expect(html).toContain('差异内容过长，已截断')
    expect(html).toContain('此文件未记录文本差异')
    expect(getFilePreview).not.toHaveBeenCalled()
  })

  it('其他文件仍只显示差异', () => {
    const filePath = '/workspace/main/notes.md.txt'
    const html = render(createElement(RunFileChangePanel, { views: changeViews(filePath, [{}]), path: filePath, previewContext }))
    expect(html).toContain('统一差异')
    expect(html).not.toContain('aria-label="文件视图"')
  })

  it('选最具体的当前项目根目录，不因同前缀或相对路径放宽范围', () => {
    expect(resolveMarkdownChangePreview(previewContext, path)).toEqual({ target, accessMode: 'auto' })
    for (const outside of ['/workspace/docs-old/Guide.md', 'Guide.md', '/workspace/docs/../private/Guide.md']) {
      expect(resolveMarkdownChangePreview(previewContext, outside)).toHaveProperty('error')
    }
    const windowsPath = 'C:\\Work\\项目\\Guide.MD'
    const roots = [{ path: 'c:/work/项目/' }]
    expect(resolveMarkdownChangePreview({ ...previewContext, roots }, windowsPath)).toMatchObject({
      target: { directory: roots[0]!.path, path: windowsPath },
    })
  })

  it.each([
    { canReadFileManager: false },
    { session: { ...session, executionMode: 'sandbox' as const } },
    { agent: { ...agent, executionMode: 'sandbox' as const } },
    { session: { ...session, agentId: 'other' } },
    { roots: [] },
  ] satisfies Partial<MarkdownChangePreviewContext>[])('上下文不允许时显示原因而不是读取文件：%j', (overrides) => {
    const context = { ...previewContext, ...overrides }
    expect(resolveMarkdownChangePreview(context, path)).toHaveProperty('error')
    expect(render(createElement(MarkdownChangePreview, { context, path }))).toContain('role="alert"')
    expect(getFilePreview).not.toHaveBeenCalled()
  })

  it('权限变化以当前账号实际可用的访问模式为准', () => {
    const context = { ...previewContext, session: { ...session, permissionMode: 'full' as const } }
    expect(resolveMarkdownChangePreview(context, path)).toEqual({ target, accessMode: 'auto' })
    expect(resolveMarkdownChangePreview({ ...context, canFullAccess: true }, path)).toEqual({ target, accessMode: 'full' })
  })

  it('携带会话权限读取当前文件，取消后丢弃旧请求的迟到结果', async () => {
    const old = Promise.withResolvers<FilePreview>()
    const fresh = Promise.withResolvers<FilePreview>()
    const nextPath = `${directory}/Next.md`
    getFilePreview.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    const onOldResult = vi.fn()
    const onFreshResult = vi.fn()

    const cancel = loadMarkdownChangePreview(target, onOldResult)
    const signal = getFilePreview.mock.calls[0]?.[3]
    expect(getFilePreview).toHaveBeenNthCalledWith(1, 'main', directory, path, expect.any(AbortSignal), { sessionId: 'sess_1' })
    expect(signal?.aborted).toBe(false)
    cancel()
    expect(signal?.aborted).toBe(true)
    const disposeFresh = loadMarkdownChangePreview({ ...target, path: nextPath }, onFreshResult)
    fresh.resolve({ path: nextPath, format: 'markdown', content: '# 当前正文' })
    old.resolve({ path, format: 'markdown', content: '# 旧请求正文' })
    await Promise.all([old.promise, fresh.promise])

    expect(onOldResult).not.toHaveBeenCalled()
    expect(onFreshResult).toHaveBeenCalledExactlyOnceWith({ content: '# 当前正文' })
    disposeFresh()
  })

  it('区分空文件、不可预览格式和 Gateway 读取错误', async () => {
    getFilePreview.mockResolvedValueOnce({ path, format: 'markdown', content: '' })
    getFilePreview.mockResolvedValueOnce({ path, format: 'text', content: '纯文本' })
    getFilePreview.mockRejectedValueOnce(new Error('文件不存在或已被移动'))
    getFilePreview.mockRejectedValueOnce(new Error('文件超过 512 KiB 预览上限'))
    const read = () => new Promise((resolve) => { loadMarkdownChangePreview(target, resolve) })

    await expect(read()).resolves.toEqual({ content: '' })
    await expect(read()).resolves.toEqual({ error: '当前文件不是可预览的 Markdown。' })
    await expect(read()).resolves.toEqual({ error: '文件不存在或已被移动' })
    await expect(read()).resolves.toEqual({ error: '文件超过 512 KiB 预览上限' })
  })

  it('保留文档排版，不加载 Markdown 声明的图片、HTML 和 Mermaid 资源', () => {
    const text = [
      '# 当前正文', '- **例子**', '| 表头 |\n| --- |\n| 内容 |',
      '```mermaid\nflowchart LR\n  A --> B\n```',
      '![图片说明](https://example.test/image.png)',
      '<div>原始 HTML</div>',
      '[本地文件](./another.md) [外链](https://example.test/docs)',
    ].join('\n\n')
    const html = render(createElement(MarkdownContent, { text, variant: 'document', passive: true }))

    for (const fragment of ['<h1', '<ul', 'data-streamdown="strong">例子', '<table', 'flowchart LR', '图片说明', '本地文件']) {
      expect(html).toContain(fragment)
    }
    expect(html).toContain('href="https://example.test/docs"')
    expect(html).toContain('&lt;div&gt;原始 HTML&lt;/div&gt;')
    for (const fragment of ['<img', 'https://example.test/image.png', '<div>原始 HTML</div>', './another.md', 'data-streamdown="mermaid-block"']) {
      expect(html).not.toContain(fragment)
    }
  })
})
