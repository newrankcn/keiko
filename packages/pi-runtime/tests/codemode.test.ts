import { describe, expect, it, vi } from 'vitest'
import type { ExtensionAPI, ExtensionToolContext, SessionEntry, ToolDefinition, ToolInfo } from '@earendil-works/pi-coding-agent'
import type { McpRunSnapshot, SessionStore, ToolCatalogPort, ToolContext } from '@keiko/protocol'
import {
  CODEMODE_SYSTEM_RULES,
  CODEMODE_TOOL_NAME,
  createManagedCodemodeExtension,
  enhanceCodemodeDescription,
  getCodemodeStoreErrorGuidance,
  getCodemodeSyntaxGuidance,
  getCompactedCodemodeStoreKeys,
  limitCodemodeOutput,
} from '../src/codemode.js'
import { MCP_SEARCH_TOOL_NAME, PiToolRuntime } from '../src/tool-runtime.js'

function createMockExtensionApi(tools: readonly ToolInfo[] = []) {
  let registered: ToolDefinition<any, any> | undefined
  let beforeAgentStart: ((event: any, ctx: any) => void) | undefined
  const api = {
    registerTool: (definition: ToolDefinition<any, any>) => {
      registered = definition
    },
    on: (event: string, handler: any) => {
      if (event === 'before_agent_start') beforeAgentStart = handler
    },
    getSettings: () => ({}),
    getActiveTools: () => [CODEMODE_TOOL_NAME],
    getAllTools: () => [...tools],
    getPendingNamespaces: () => [],
    appendEntry: () => {},
  } as unknown as ExtensionAPI
  return {
    api,
    getRegistered: () => registered,
    getBeforeAgentStart: () => beforeAgentStart,
  }
}

describe('Code Mode Pi 1.10.0 integration', () => {
  it('replaces Pi 1.10.0 inline store/load phrasing in-place and stays idempotent', () => {
    const mock = createMockExtensionApi()
    const extension = createManagedCodemodeExtension((definition) => definition)
    extension(mock.api)

    const registered = mock.getRegistered()
    expect(registered).toBeDefined()
    expect(registered!.name).toBe(CODEMODE_TOOL_NAME)
    expect(registered!.description).not.toContain('`store(key, value)`/`load(key)` across calls')
    expect(registered!.description).toContain('max 262144 chars/value, 1048576 total')
    expect(registered!.description).toContain('delete unused keys with `store(key, undefined)`')
    // 原地替换后不应出现重复的 store(key, value) 片段
    expect(registered!.description.match(/`store\(key, value\)`/g)?.length).toBe(1)
    expect(enhanceCodemodeDescription(registered!.description)).toBe(registered!.description)
  })

  it('shows safe grep examples with preserved regex escapes in both prompt surfaces', () => {
    const mock = createMockExtensionApi()
    createManagedCodemodeExtension((definition) => definition)(mock.api)

    for (const guidance of [CODEMODE_SYSTEM_RULES, mock.getRegistered()?.promptGuidelines?.join('\n')]) {
      expect(guidance).toContain('grep defaults to rg regex and smart-case')
      expect(guidance).toContain('call grep directly with literal=true')
      expect(guidance).toContain('patterns[]')
      expect(guidance).toContain('`[(]`')
      expect(guidance).toContain('String.raw`^\\s*constructor\\(`')
    }
  })

  it('retains compatibility with legacy bullet format and fallback append', () => {
    const legacy = 'Globals:\n- `store(key, value)` and `load(key)` keep JSON values across codemode calls.'
    const enhancedLegacy = enhanceCodemodeDescription(legacy)
    expect(enhancedLegacy).toContain('max 262144 JSON chars per value and 1048576 total')
    expect(enhanceCodemodeDescription(enhancedLegacy)).toBe(enhancedLegacy)

    const fallback = enhanceCodemodeDescription('Run JS.')
    expect(fallback).toContain('Run JS.\nStore bounds:')
    expect(enhanceCodemodeDescription(fallback)).toBe(fallback)
  })

  it('uses Pi 1.10.0 default inlineBudget (0) so codemode-only MCP tools list compactly without inline declarations', () => {
    const codemodeOnlyTool: ToolInfo = {
      name: 'mcp__demo__vector_query',
      description: 'Run vector search query',
      parameters: {
        type: 'object',
        properties: { $vectorSearch: { type: 'string' } },
      },
      exposure: 'codemode',
      sourceInfo: { source: 'extension', scope: 'runtime', origin: 'top-level' } as ToolInfo['sourceInfo'],
    }
    const mock = createMockExtensionApi([codemodeOnlyTool])
    const extension = createManagedCodemodeExtension((definition) => definition)
    extension(mock.api)

    const beforeAgentStart = mock.getBeforeAgentStart()
    expect(beforeAgentStart).toBeDefined()
    const sections: Record<string, string> = {}
    beforeAgentStart!({ systemPromptOptions: { sections } }, {})

    expect(sections[CODEMODE_TOOL_NAME]).toBe('Tools scripts can call: mcp__demo__vector_query')
    expect(sections[CODEMODE_TOOL_NAME]).not.toContain('### `mcp__demo__vector_query`')
  })

  it('projects codemodeOnly flag in mcp_search output only for non-declarable MCP tools', async () => {
    const catalog: ToolCatalogPort = {
      search: async () => [
        {
          serverId: 'demo',
          name: 'echo',
          canonicalName: 'mcp/demo/echo',
          description: 'Echo text',
        },
        {
          serverId: 'demo',
          name: 'vector_query',
          canonicalName: 'mcp/demo/vector_query',
          description: 'Run vector query',
          directDeclarable: false,
        },
      ],
      listForRun: async () => [],
      validateForCall: async () => {},
      deriveVersion: async () => null,
    }
    const runtime = new PiToolRuntime({} as SessionStore, [], catalog)
    const searchTool = runtime.get(MCP_SEARCH_TOOL_NAME)
    expect(searchTool).toBeDefined()

    const snapshot: McpRunSnapshot = { version: 1, servers: [] }
    const result = await searchTool!.execute(
      { query: 'demo' },
      {
        workingDirectory: null,
        allowedRoots: [],
        accessMode: 'auto',
        autoAllowedRoots: [],
        mcpSnapshot: snapshot,
        toolCallId: 'call_search',
        deadline: new Date(Date.now() + 10_000).toISOString(),
        maxOutputBytes: 64 * 1024,
        signal: new AbortController().signal,
      } satisfies ToolContext,
    )
    expect(result.status).toBe('succeeded')
    const parsed = JSON.parse(result.output) as Array<Record<string, unknown>>
    expect(parsed).toEqual([
      {
        serverId: 'demo',
        name: 'echo',
        canonicalName: 'mcp/demo/echo',
        description: 'Echo text',
        modelToolName: 'mcp__demo__echo',
      },
      {
        serverId: 'demo',
        name: 'vector_query',
        canonicalName: 'mcp/demo/vector_query',
        description: 'Run vector query',
        modelToolName: 'mcp__demo__vector_query',
        codemodeOnly: true,
      },
    ])
  })

  it('脚本末尾有语法错误时，Pi 沙箱不分发前面的工具调用', async () => {
    const mock = createMockExtensionApi()
    createManagedCodemodeExtension((definition) => definition)(mock.api)
    const executeTool = vi.fn()
    const context = {
      tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      sessionManager: { getBranch: () => [] },
      executeTool,
    } as unknown as ExtensionToolContext
    const result = await mock.getRegistered()!.execute('script', { code: 'await tools.read({ path: "a.txt" }); )' },
      undefined, undefined, context)

    expect(executeTool).not.toHaveBeenCalled()
    expect(result).toMatchObject({ isError: true, details: { calls: [] } })
    expect(getCodemodeSyntaxGuidance(result)).toMatch(/^CODEMODE_SYNTAX_ERROR: codemode\.js:1.*SyntaxError:/)
  })

  it('输出限额较小时优先保留沙箱位置和原生错误，而不是通用转义说明', () => {
    const firstLine = "CODEMODE_SYNTAX_ERROR: codemode.js:1:168 (sandbox) SyntaxError: Unexpected token ')'"
    const guidance = getCodemodeSyntaxGuidance({
      content: [{ type: 'text', text: 'Script failed\nWall time 0.1 seconds\nOutput:\n' },
        { type: 'text', text: "Script error:\nSyntaxError: Unexpected token ')'\n    at codemode.js:1:168\n\nNo tool calls were made." }],
      details: { calls: [] },
      isError: true,
    })
    expect(guidance?.split('\n')[0]).toBe(firstLine)
    for (const prompt of [guidance, CODEMODE_SYSTEM_RULES]) {
      expect(prompt).toContain('Prefer a direct tool call for the failed step')
      expect(prompt).toContain('Code Mode-only')
      expect(prompt).toContain('Never retry the unchanged script or repeat completed steps')
    }
    const limited = limitCodemodeOutput({ content: [{ type: 'text', text: guidance! }], details: {}, isError: true }, 128)
    expect(limited.truncated).toBe(true)
    expect(limited.result.content[0]).toMatchObject({ text: expect.stringContaining(firstLine) })
  })

  it('仅接受明确无子调用的单帧语法错误，不从运行期异常或不完整结果推断', () => {
    const text = 'Script error:\nSyntaxError: invalid expression\n    at codemode.js:2\n\nNo tool calls were made.'
    const syntax = { content: [{ type: 'text' as const, text }], details: { calls: [] }, isError: true }
    expect(getCodemodeSyntaxGuidance(syntax)).toContain('codemode.js:2 (sandbox)')
    expect(getCodemodeSyntaxGuidance({ ...syntax, isError: false })).toBeUndefined()
    expect(getCodemodeSyntaxGuidance({ ...syntax, details: {} })).toBeUndefined()
    expect(getCodemodeSyntaxGuidance({ ...syntax, details: { calls: [{ name: 'read' }] } })).toBeUndefined()
    for (const output of [text.replace('SyntaxError:', 'TypeError:'), text.replace('    at', '    at parse (native)\n    at'),
      text.replace('No tool calls were made.', '[Keiko: output truncated]')]) {
      expect(getCodemodeSyntaxGuidance({ ...syntax, content: [{ type: 'text', text: output }] })).toBeUndefined()
    }
  })

  it('keeps store quota diagnostic and compaction key cleanup behavior intact', () => {
    const branch: SessionEntry[] = [
      {
        type: 'custom',
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-16T00:00:00.000Z',
        customType: 'codemode-store',
        data: { set: { oldKey: 'abc', keptKey: 'v1' }, delete: [] },
      },
      {
        type: 'custom',
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-16T00:01:00.000Z',
        customType: 'codemode-store',
        data: { set: { keptKey: 'v2' }, delete: [] },
      },
    ]
    expect(getCompactedCodemodeStoreKeys(branch, 'e2')).toEqual(['oldKey'])

    const storeDiagnostic = getCodemodeStoreErrorGuidance(
      {
        content: [{ type: 'text', text: 'Script error:\nRangeError: store is full: stored values would exceed 1048576 characters of JSON.' }],
        details: {},
        isError: true,
      },
      branch,
    )
    expect(storeDiagnostic).toContain('[Keiko store diagnostic]')
    expect(storeDiagnostic).toContain('"oldKey"')
    expect(storeDiagnostic).toContain('"keptKey"')
  })
})
