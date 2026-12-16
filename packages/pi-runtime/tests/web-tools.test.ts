import { describe, expect, it, vi } from 'vitest'
import {
  BUILTIN_TOOL_NAMES,
  DEFAULT_AGENT_LIMITS,
  DEFAULT_BUILTIN_TOOL_POLICY,
  WEB_TOOL_NAMES,
  type Approval,
  type RunContext,
  type RunExecutionSnapshot,
  type SessionStore,
  type ToolContext,
} from '@keiko/protocol'
import { extractHtmlMarkdown, extractHtmlText } from '../src/html-text.js'
import { PiToolRuntime } from '../src/tool-runtime.js'
import { resolveToolTimeoutMs } from '../src/tool-timeout.js'
import {
  createWebFetchTool,
  createWebSearchTool,
  createWebTools,
  selectWebSearchProvider,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from '../src/web-tools.js'

const LOCAL_EXECUTION: RunExecutionSnapshot = {
  version: 1,
  runtimeKey: 'agent:main:main',
  baseSessionKey: 'agent:main:main',
  origin: { kind: 'local' },
}

function makeToolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'sess_web_test_1',
    agentId: 'main',
    runId: 'run_web_test_1',
    workingDirectory: null,
    allowedRoots: [],
    accessMode: 'full',
    autoAllowedRoots: [],
    toolCallId: 'call_web_1',
    deadline: new Date(Date.now() + 30_000).toISOString(),
    maxOutputBytes: DEFAULT_AGENT_LIMITS.maxToolOutputBytes,
    signal: new AbortController().signal,
    ...overrides,
  }
}

function makeRunContext(mode: 'auto' | 'full', overrides: Partial<RunContext> = {}): RunContext {
  return {
    runId: 'run_web_1',
    sessionId: 'sess_web_1',
    signal: new AbortController().signal,
    config: {
      agentId: 'main',
      modelId: 'openai/gpt-5',
      modelConfigFingerprint: 'fp_web_1',
      systemPrompt: '',
      workingDirectory: { path: null, workDirectory: null },
      resourceAccess: {
        version: 2,
        allowedRoots: [],
        autoAllowedRoots: [],
        excludedRoots: [],
        excludedRootExceptions: [],
        enabledTools: [...BUILTIN_TOOL_NAMES],
        toolPolicy: {},
      },
      accessPolicy: { version: 1, mode, rulesVersion: '1' },
      execution: LOCAL_EXECUTION,
      limits: { ...DEFAULT_AGENT_LIMITS },
      toolVersions: Object.fromEntries(BUILTIN_TOOL_NAMES.map((name) => [name, 'builtin'])),
    },
    ...overrides,
  }
}

function createMockStore(): {
  store: SessionStore
  approvals: Approval[]
} {
  const approvals: Approval[] = []
  const store = {
    assertSessionUsable: vi.fn(async () => undefined),
    getApprovalByToolCall: vi.fn(async (_runId: string, toolCallId: string) =>
      approvals.find((item) => item.toolCallId === toolCallId) ?? null,
    ),
    getToolInvocation: vi.fn(async () => null),
    recordToolInvocation: vi.fn(async () => undefined),
    createApprovalAtomic: vi.fn(async (approval: Approval) => {
      approvals.push(approval)
    }),
  } as unknown as SessionStore
  return { store, approvals }
}

describe('html-text extraction', () => {
  it('extracts markdown from main content while protecting code blocks and resolving relative URLs', () => {
    const html = `
      <html>
        <head><title>Keiko &amp; Docs</title><style>.hidden{display:none}</style></head>
        <body>
          <nav>Top Navigation</nav>
          <main>
            <!-- ignored comment -->
            <h1>Hello &#x5168;&#x7403;</h1>
            <p>Read <a href="/guide/start">the guide</a> and <a href="javascript:alert(1)">unsafe</a>.</p>
            <p>Use <strong>bold</strong>, <em>italic</em> and <code>const x = \`a\`</code>.</p>
            <pre><code>function hi() {\n  return 1\n}</code></pre>
            <blockquote>Quoted line</blockquote>
            <ul><li>First item</li><li>Second item</li></ul>
            <img src="./hero.png" alt="Hero" />
            <script>window.evil = true</script>
          </main>
        </body>
      </html>
    `
    const result = extractHtmlMarkdown(html, new URL('https://example.com/docs/index.html'))
    expect(result.title).toBe('Keiko & Docs')
    expect(result.content).toContain('# Hello 全球')
    expect(result.content).toContain('[the guide](https://example.com/guide/start)')
    expect(result.content).not.toContain('javascript:alert')
    expect(result.content).toContain('**bold**')
    expect(result.content).toContain('*italic*')
    expect(result.content).toContain('`const x = \\`a\\``')
    expect(result.content).toContain('```\nfunction hi() {\n  return 1\n}\n```')
    expect(result.content).toContain('> Quoted line')
    expect(result.content).toContain('- First item')
    expect(result.content).toContain('![Hero](https://example.com/docs/hero.png)')
    expect(result.content).not.toContain('window.evil')
    expect(result.content).not.toContain('Top Navigation')
  })

  it('extracts plain text with resolved public links only', () => {
    const html = '<html><head><title>Plain</title></head><body><p>Visit <a href="/a">A</a> or <a href="mailto:test@example.com">Mail</a></p></body></html>'
    const result = extractHtmlText(html, new URL('https://example.com/root/'))
    expect(result.title).toBe('Plain')
    expect(result.content).toBe('Visit A (https://example.com/a) or Mail')
  })
})

describe('websearch tool', () => {
  it('routes deterministically by sessionId and respects KEIKO_WEBSEARCH_PROVIDER override', () => {
    expect(selectWebSearchProvider('session-a', { KEIKO_WEBSEARCH_PROVIDER: 'exa' })).toBe('exa')
    expect(selectWebSearchProvider('session-a', { KEIKO_WEBSEARCH_PROVIDER: 'parallel' })).toBe('parallel')
    const first = selectWebSearchProvider('session-stable', {})
    expect(selectWebSearchProvider('session-stable', {})).toBe(first)
    expect(['exa', 'parallel']).toContain(first)
  })

  it('parses Exa SSE responses, deduplicates URLs, and forwards EXA_API_KEY', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      const text = [
        'Title: First Result',
        'URL: https://example.com/one',
        'Published: 2026-01-10',
        'Author: Alice',
        'Highlights:',
        'Snippet one.',
        'Title: Duplicate Result',
        'URL: https://example.com/one',
        'Highlights:',
        'Should be ignored.',
        'Title: Second Result',
        'URL: https://example.com/two',
        'Published: N/A',
        'Highlights:',
        'Snippet two.',
      ].join('\n')
      const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } })}\n\n`
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const tool = createWebSearchTool({
      fetchImpl,
      env: { KEIKO_WEBSEARCH_PROVIDER: 'exa', EXA_API_KEY: 'exa-secret' },
    })
    const result = await tool.execute({ query: 'keiko release', numResults: 5, type: 'fast' }, makeToolContext())
    expect(result.status).toBe('succeeded')
    expect(result.isTruncated).toBe(false)
    expect(result.output).toContain('First Result\nhttps://example.com/one\n发布日期：2026-01-10\n作者：Alice\nSnippet one.')
    expect(result.output).toContain('Second Result\nhttps://example.com/two\nSnippet two.')
    expect(result.output).not.toContain('Duplicate Result')
    expect(calls[0]?.url).toBe('https://mcp.exa.ai/mcp?exaApiKey=exa-secret')
    const body = JSON.parse(String(calls[0]?.init?.body)) as { params: { name: string; arguments: Record<string, unknown> } }
    expect(body.params.name).toBe('web_search_exa')
    expect(body.params.arguments).toEqual({
      query: 'keiko release',
      type: 'fast',
      numResults: 5,
      livecrawl: 'fallback',
    })
  })

  it('forwards Parallel bearer key, sessionId and modelId and falls back to raw text', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Raw parallel answer' }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const tool = createWebSearchTool({
      fetchImpl,
      env: { KEIKO_WEBSEARCH_PROVIDER: 'parallel', PARALLEL_API_KEY: 'par-secret' },
    })
    const result = await tool.execute(
      { query: 'parallel search' },
      makeToolContext({
        sessionId: 'sess_par_1',
        runConfig: { ...makeRunContext('full').config, modelId: 'anthropic/claude-sonnet-4' },
      }),
    )
    expect(result.output).toBe('Raw parallel answer')
    expect(calls[0]?.url).toBe('https://search.parallel.ai/mcp')
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer par-secret')
    const body = JSON.parse(String(calls[0]?.init?.body)) as { params: { name: string; arguments: Record<string, unknown> } }
    expect(body.params.name).toBe('web_search')
    expect(body.params.arguments).toEqual({
      objective: 'parallel search',
      search_queries: ['parallel search'],
      session_id: 'sess_par_1',
      model_name: 'anthropic/claude-sonnet-4',
    })
  })

  it('rejects empty or oversized queries, MCP errors, and truncates to maxOutputBytes', async () => {
    const tool = createWebSearchTool({
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'quota exceeded' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
      env: { KEIKO_WEBSEARCH_PROVIDER: 'exa' },
    })

    await expect(tool.execute({ query: '   ' }, makeToolContext())).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
    await expect(tool.execute({ query: 'a'.repeat(501) }, makeToolContext())).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
    await expect(tool.execute({ query: 'test' }, makeToolContext())).rejects.toMatchObject({ code: 'TOOL_EXECUTION_FAILED' })

    const longTool = createWebSearchTool({
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '测试内容'.repeat(100) }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
      env: { KEIKO_WEBSEARCH_PROVIDER: 'exa' },
    })
    const truncated = await longTool.execute({ query: 'long' }, makeToolContext({ maxOutputBytes: 64 }))
    expect(truncated.isTruncated).toBe(true)
    expect(Buffer.byteLength(truncated.output, 'utf8')).toBeLessThanOrEqual(64)
    expect(truncated.output.endsWith('\n\n结果已截断。')).toBe(true)
  })
})

describe('webfetch tool', () => {
  it('validates URLs, strips hash, follows redirects, and retries Cloudflare challenges with fallback UA', async () => {
    const requests: Array<{ url: string; userAgent: string; accept: string }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const url = String(input)
      requests.push({
        url,
        userAgent: headers.get('user-agent') ?? '',
        accept: headers.get('accept') ?? '',
      })
      if (requests.length === 1) {
        return new Response(null, { status: 302, headers: { location: '/article' } })
      }
      if (requests.length === 2) {
        return new Response('blocked', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
      }
      return new Response('<main><h1>Title</h1><p>Body text</p></main>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    })

    const tool = createWebFetchTool({ fetchImpl })
    const result = await tool.execute({ url: 'https://example.com/start#section', format: 'markdown' }, makeToolContext())
    expect(result.status).toBe('succeeded')
    expect(result.isTruncated).toBe(false)
    expect(result.output).toBe('# Title\n\nBody text\n\n来源：https://example.com/article')
    expect(requests).toHaveLength(3)
    expect(requests[0]?.url).toBe('https://example.com/start')
    expect(requests[0]?.accept).toContain('text/markdown;q=1.0')
    expect(requests[1]?.userAgent).toContain('Chrome/')
    expect(requests[2]?.userAgent).toContain('webfetch')

    await expect(tool.execute({ url: 'file:///etc/passwd' }, makeToolContext())).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
    await expect(tool.execute({ url: 'https://user:pass@example.com' }, makeToolContext())).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
  })

  it('rejects excessive redirects, unsupported binary types, and responses larger than 5 MiB', async () => {
    const redirectTool = createWebFetchTool({
      fetchImpl: vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://example.com/loop' } })),
    })
    await expect(redirectTool.execute({ url: 'https://example.com/loop' }, makeToolContext())).rejects.toThrow('网页重定向次数超过 20 次')

    const binaryTool = createWebFetchTool({
      fetchImpl: vi.fn(async () => new Response('abc', { status: 200, headers: { 'content-type': 'application/pdf' } })),
    })
    await expect(binaryTool.execute({ url: 'https://example.com/doc.pdf' }, makeToolContext())).rejects.toThrow('不支持网页响应类型 application/pdf')

    const largeHeaderTool = createWebFetchTool({
      fetchImpl: vi.fn(async () =>
        new Response('small', { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(6 * 1024 * 1024) } }),
      ),
    })
    await expect(largeHeaderTool.execute({ url: 'https://example.com/huge' }, makeToolContext())).rejects.toThrow('超过 5 MB 上限')

    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024))
      },
      cancel() {
        cancelled = true
      },
    })
    const largeStreamTool = createWebFetchTool({
      fetchImpl: vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })),
    })
    await expect(largeStreamTool.execute({ url: 'https://example.com/stream' }, makeToolContext())).rejects.toThrow('超过 5 MB 上限')
    expect(cancelled).toBe(true)
  })

  it('truncates oversized text on Unicode code point boundaries while preserving source URL', async () => {
    const body = '你好世界🚀'.repeat(200)
    const tool = createWebFetchTool({
      fetchImpl: vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })),
    })
    const result = await tool.execute({ url: 'https://example.com/long' }, makeToolContext({ maxOutputBytes: 180 }))
    expect(result.isTruncated).toBe(true)
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(180)
    expect(result.output).toContain('正文已截断')
    expect(result.output).toContain('来源：https://example.com/long')
    expect(result.output).not.toContain('\uFFFD')
  })

  it('returns rich image content for image responses and rejects empty images', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    const tool = createWebFetchTool({
      fetchImpl: vi.fn(async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })),
    })
    const rich = await tool.executeRich({ url: 'https://example.com/logo.png' }, makeToolContext())
    expect(rich.result.status).toBe('succeeded')
    expect(rich.result.output).toBe('图片来源：https://example.com/logo.png\n[image:image/png]')
    expect(rich.content).toEqual([
      { type: 'text', text: '图片来源：https://example.com/logo.png' },
      { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
    ])

    const emptyImageTool = createWebFetchTool({
      fetchImpl: vi.fn(async () => new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'image/png' } })),
    })
    await expect(emptyImageTool.executeRich({ url: 'https://example.com/empty.png' }, makeToolContext())).rejects.toThrow('图片响应内容为空')
  })

  it('maps context timeout and cancellation signals to stable error codes', async () => {
    const tool = createWebFetchTool({
      fetchImpl: vi.fn(async (_input, init) => {
        init?.signal?.throwIfAborted()
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
      }),
    })

    const timeoutController = new AbortController()
    timeoutController.abort('tool-timeout')
    await expect(
      tool.execute({ url: 'https://example.com/a' }, makeToolContext({ signal: timeoutController.signal })),
    ).rejects.toMatchObject({ code: 'TOOL_TIMEOUT' })

    const cancelController = new AbortController()
    cancelController.abort('user-cancelled')
    await expect(
      tool.execute({ url: 'https://example.com/a' }, makeToolContext({ signal: cancelController.signal })),
    ).rejects.toMatchObject({ code: 'TOOL_CANCELLED' })
  })
})

describe('web tools runtime policy, timeout, and rich dispatch integration', () => {
  it('registers default ask policy in protocol and resolves web tool timeouts within host cap', () => {
    expect(WEB_TOOL_NAMES).toEqual(['websearch', 'webfetch'])
    expect(DEFAULT_BUILTIN_TOOL_POLICY.websearch).toBe('ask')
    expect(DEFAULT_BUILTIN_TOOL_POLICY.webfetch).toBe('ask')

    expect(resolveToolTimeoutMs(60_000, { toolCallId: '1', name: WEB_SEARCH_TOOL_NAME, arguments: '{"query":"hi"}' })).toBe(25_000)
    expect(resolveToolTimeoutMs(10_000, { toolCallId: '1', name: WEB_SEARCH_TOOL_NAME, arguments: '{"query":"hi"}' })).toBe(10_000)
    expect(resolveToolTimeoutMs(60_000, { toolCallId: '2', name: WEB_FETCH_TOOL_NAME, arguments: '{"url":"https://example.com"}' })).toBe(30_000)
    expect(resolveToolTimeoutMs(60_000, { toolCallId: '2', name: WEB_FETCH_TOOL_NAME, arguments: '{"url":"https://example.com","timeout":90}' })).toBe(60_000)
    expect(resolveToolTimeoutMs(180_000, { toolCallId: '2', name: WEB_FETCH_TOOL_NAME, arguments: '{"url":"https://example.com","timeout":90}' })).toBe(90_000)
    expect(resolveToolTimeoutMs(180_000, { toolCallId: '2', name: WEB_FETCH_TOOL_NAME, arguments: '{"url":"https://example.com","timeout":999}' })).toBe(120_000)
  })

  it('requires approval in auto mode with query/url summary and executes without workingDirectory in full mode', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('https://mcp.exa.ai/')) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Search ok' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    })

    const { store, approvals } = createMockStore()
    const runtime = new PiToolRuntime(store, createWebTools({ fetchImpl, env: { KEIKO_WEBSEARCH_PROVIDER: 'exa' } }))

    const autoSearch = await runtime.invoke(
      { toolCallId: 'call_auto_search', name: WEB_SEARCH_TOOL_NAME, arguments: JSON.stringify({ query: 'keiko news' }) },
      makeRunContext('auto'),
    )
    expect(autoSearch.type).toBe('approval_required')
    expect(approvals.at(-1)?.argumentsSummary).toBe('query: keiko news')

    const autoFetch = await runtime.invoke(
      { toolCallId: 'call_auto_fetch', name: WEB_FETCH_TOOL_NAME, arguments: JSON.stringify({ url: 'https://example.com/pic.png' }) },
      makeRunContext('auto'),
    )
    expect(autoFetch.type).toBe('approval_required')
    expect(approvals.at(-1)?.argumentsSummary).toBe('url: https://example.com/pic.png')

    const fullFetch = await runtime.invoke(
      { toolCallId: 'call_full_fetch', name: WEB_FETCH_TOOL_NAME, arguments: JSON.stringify({ url: 'https://example.com/pic.png' }) },
      makeRunContext('full'),
    )
    expect(fullFetch.type).toBe('result')
    if (fullFetch.type === 'result') {
      expect(fullFetch.result.status).toBe('succeeded')
      expect(fullFetch.result.output).toBe('图片来源：https://example.com/pic.png\n[image:image/png]')
      expect(fullFetch.content).toEqual([
        { type: 'text', text: '图片来源：https://example.com/pic.png' },
        { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
      ])
    }
  })
})
