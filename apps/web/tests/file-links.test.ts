import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { KeikoGatewayClient } from '@keiko/gateway-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localFileManagerAdapter, toFileLinkReadPath } from '../src/features/file-manager/adapter.js'
import type { AgentSummary, Project, Session } from '../src/models/types.js'
import { appStore, selectSessionWorkingDirectory } from '../src/models/workspace/app-store.js'
import { resolveFileManagerRoots } from '../src/models/workspace/workspace-roots.js'
import { parseLocalFileLink, resolveLocalFileTarget } from '../src/ui/file-links.js'
import { MarkdownContent } from '../src/ui/MarkdownContent.js'

const { readFile } = vi.hoisted(() => ({ readFile: vi.fn<KeikoGatewayClient['readFile']>() }))

vi.mock('../src/models/gateway/api.js', () => ({
  createDirectory: vi.fn(), deleteFileEntry: vi.fn(), listDirectory: vi.fn(), renameFileEntry: vi.fn(),
  searchFiles: vi.fn(), uploadFile: vi.fn(), writeFile: vi.fn(), readFile,
  getGatewayInstanceId: () => undefined,
}))

const root = '/work/project'
const relativePath = 'docs/XSL-业务系统接入指南.md'

function resolve(href: string, base: string | null = root, documentPath?: string) {
  const link = parseLocalFileLink(href)
  if (!link) throw new Error(`预期本地文件链接：${href}`)
  return resolveLocalFileTarget(link, base, documentPath)
}

afterEach(() => {
  readFile.mockReset()
  vi.restoreAllMocks()
})

describe('Markdown 本地文件目标', () => {
  it('两种写法发送同一根内路径，行号不进入 Gateway 请求', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ code: 0, msg: 'success', data: { format: 'markdown', relativePath } }),
    )
    const gateway = new KeikoGatewayClient({ baseUrl: 'http://127.0.0.1:16369/workbench', token: 'test-token' })
    readFile.mockImplementation((...args) => gateway.readFile(...args))

    for (const href of [`./${relativePath}`, relativePath, `./${encodeURI(relativePath)}#L12`]) {
      const target = resolve(href)
      expect(target).toEqual({ root, readRelative: true, path: `${root}/${relativePath}`,
        ...(href.endsWith('#L12') ? { line: 12 } : {}) })
      if ('error' in target || !target.root) throw new Error('未解析到读取根')
      const path = toFileLinkReadPath(target.root, target.path)
      if (!path) throw new Error('未解析到根内路径')
      await expect(localFileManagerAdapter.readFile({ root: target.root, path })).resolves.toMatchObject({ relativePath })
    }

    expect(fetch).toHaveBeenCalledTimes(3)
    for (const [address] of fetch.mock.calls) {
      const url = new URL(String(address))
      expect(url.pathname).toBe('/workbench/v1/file-manager/content')
      expect(Object.fromEntries(url.searchParams)).toEqual({ root, path: relativePath })
    }
  })

  it('相对链接以当前会话的已选目录、项目目录或 Agent 默认目录为准，而非文件管理器浏览根', () => {
    const createdAt = '2026-01-01T00:00:00.000Z'
    const project: Project = { id: 'proj_1', name: '项目', directory: root, createdAt, updatedAt: createdAt }
    const agent: AgentSummary = { id: 'main', name: 'Main', modelId: 'test', workspace: '/work/agent', accessMode: 'auto' }
    const session: Session = { id: 'sess_1', sessionKey: 'agent:main:keiko:desktop:local:file-links', agentId: agent.id,
      projectId: project.id, workDirectory: '/work/worktree', mode: 'normal', status: 'active', createdAt }
    const sessions = [
      session,
      { ...session, id: 'sess_2', workDirectory: null },
      { ...session, id: 'sess_3', projectId: null, workDirectory: null },
    ]
    const state = { ...appStore.getState(), sessions, agents: [agent], projects: [project] }
    const browsing = resolveFileManagerRoots({ session, effectiveWorkDirectory: null, customRoot: '/other' })
    expect(browsing[0]?.path).toBe('/other')
    for (const [id, base] of [['sess_1', '/work/worktree'], ['sess_2', root], ['sess_3', '/work/agent']] as const) {
      expect(resolve('./docs/guide.md', selectSessionWorkingDirectory(state, id)))
        .toMatchObject({ root: base, path: `${base}/docs/guide.md` })
    }
    expect(resolve('./docs/guide.md', selectSessionWorkingDirectory(state, 'missing'))).toHaveProperty('error')
  })

  it('普通文档以它的父目录为基准，保留根内父目录引用，不改用更宽的根', () => {
    const documentPath = 'docs/topic/index.md'
    expect(resolve('./guide.md#L9', root, documentPath)).toEqual({
      root, path: `${root}/docs/topic/guide.md`, readRelative: true, line: 9,
    })
    expect(resolve('../guide.md', root, documentPath)).toMatchObject({ root, path: `${root}/docs/guide.md` })
    expect(resolve('../guide.md')).toHaveProperty('error')
    expect(resolve('../../../guide.md', root, documentPath)).toHaveProperty('error')
    expect(toFileLinkReadPath(root, '/work/project-other/docs/guide.md')).toBeNull()
  })

  it('兼容 Windows 分隔符、盘符根、源码行列，只解码一次', () => {
    const driveRoot = 'D:\\'
    expect(resolve(String.raw`.\docs\a%2520b.md:42:7`, driveRoot)).toEqual({
      root: driveRoot, path: 'D:/docs/a%20b.md', readRelative: true, line: 42,
    })
    expect(toFileLinkReadPath(driveRoot, 'D:/docs/a%20b.md')).toBe('docs/a%20b.md')
    expect(resolve('./a.md', '/')).toMatchObject({ root: '/', path: '/a.md' })
  })

  it('保持绝对地址、本机文件 URL 和家目录地址的已有语义', () => {
    expect(resolve('/work/project/a.md#L8', null)).toEqual({ path: '/work/project/a.md', line: 8 })
    expect(resolve(String.raw`D:\docs\a.md`)).toEqual({ path: String.raw`D:\docs\a.md` })
    expect(resolve('file://localhost/D:/docs/a.md#L5')).toEqual({ path: 'D:/docs/a.md', line: 5 })
    expect(resolve('~/docs/a.md')).toEqual({ path: '~/docs/a.md' })
    expect(resolve('~/a.md', root, 'docs/index.md')).toMatchObject({ path: `${root}/docs/~/a.md` })
    const literalHome = `${root}/~/a.md`
    expect(toFileLinkReadPath(root, literalHome)).toBe(literalHome)
  })

  it('拒绝空目标、会改变路径类型的前缀及会话中的非规范路径段', () => {
    for (const href of ['./', '././', './/docs/a.md', './%2Fdocs/a.md', './D:/a.md',
      './~/docs/a.md', './https://example.com/a.md', './docs/../a.md', './docs//a.md', './docs/./a.md']) {
      expect(resolve(href), href).toHaveProperty('error')
    }
    expect(parseLocalFileLink('file://remote/docs/a.md')).toBeNull()
    for (const href of ['https://example.com/a.md', '#section', 'mailto:test@example.com']) {
      expect(parseLocalFileLink(href), href).toBeNull()
    }
  })

  it('保留文件链接卡片、外链及页内锚点的展示规则', () => {
    const text = `[接入指南](./${relativePath}) [网站](https://example.com/) [页内](#section)`
    const html = renderToStaticMarkup(createElement(MarkdownContent, { text, onOpenFile: () => {} }))
    expect(html).toContain('markdown-file-chip')
    expect(html).toContain(`title="./${relativePath}"`)
    expect(html).toContain('href="https://example.com/" target="_blank"')
    expect(html).toContain('href="#section"')
  })
})
