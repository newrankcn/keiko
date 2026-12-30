import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { McpRuntime, fingerprintMcpServerConfig } from '../src/index.js'
import type { McpServer, McpStore, McpToolDescriptor } from '@keiko/protocol'

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-mcp-runtime-test-')))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

/** 极简内存 McpStore，用于测试 McpRuntime 的连接协商、订阅与目录失效行为。 */
class MemoryMcpStore implements McpStore {
  readonly staleMarks: string[] = []
  private readonly servers = new Map<string, McpServer>()
  private readonly tools = new Map<string, McpToolDescriptor[]>()

  setServer(server: McpServer, tools: readonly McpToolDescriptor[] = []): void {
    this.servers.set(server.id, structuredClone(server))
    this.tools.set(server.id, structuredClone([...tools]))
  }

  async listServers(): Promise<readonly McpServer[]> {
    return [...this.servers.values()].map((item) => structuredClone(item))
  }

  async getServer(serverId: string): Promise<McpServer | null> {
    const server = this.servers.get(serverId)
    return server ? structuredClone(server) : null
  }

  async listTools(serverId: string): Promise<readonly McpToolDescriptor[]> {
    return structuredClone(this.tools.get(serverId) ?? [])
  }

  async getTool(serverId: string, toolName: string): Promise<McpToolDescriptor | null> {
    const tool = (this.tools.get(serverId) ?? []).find((item) => item.name === toolName)
    return tool ? structuredClone(tool) : null
  }

  async getLiveToolState(serverId: string, toolName: string) {
    return {
      server: await this.getServer(serverId),
      tool: await this.getTool(serverId, toolName),
    }
  }

  async replaceCatalog(params: Parameters<McpStore['replaceCatalog']>[0]): Promise<boolean> {
    const server = this.servers.get(params.serverId)
    if (!server) return false
    this.servers.set(params.serverId, {
      ...server,
      catalogStatus: 'fresh',
      catalogConfigFingerprint: params.configFingerprint,
      catalogHash: params.catalogHash,
      updatedAt: new Date().toISOString(),
    })
    this.tools.set(params.serverId, structuredClone([...params.tools]))
    return true
  }

  async markCatalogStale(serverId: string): Promise<boolean> {
    this.staleMarks.push(serverId)
    const server = this.servers.get(serverId)
    if (!server) return false
    this.servers.set(serverId, { ...server, catalogStatus: 'stale', updatedAt: new Date().toISOString() })
    return true
  }
}

function writeStatelessStdioServer(
  dir: string,
  options: {
    exitOnInitialize?: boolean
    supportsListChanged?: boolean
    endSubscriptionAfterFirstCall?: boolean
    headerMismatchOnCall?: boolean
    includeHeaderAnnotatedTool?: boolean
    includeUndeclarableTool?: boolean
    stateFile?: string
  },
): string {
  const scriptPath = path.join(dir, 'stateless-server.mjs')
  const script = `
import fs from 'node:fs'
import readline from 'node:readline'

const opts = ${JSON.stringify(options)}
const stateFile = opts.stateFile
const bump = (key) => {
  if (!stateFile) return
  const current = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
  current[key] = (current[key] || 0) + 1
  fs.writeFileSync(stateFile, JSON.stringify(current), 'utf8')
}
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
let listenRequestId = null
let callCount = 0
let exiting = false

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (exiting) return
  if (msg.method === 'initialize') {
    bump('initialize')
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: initialize' } })
    if (opts.exitOnInitialize) {
      exiting = true
      setTimeout(() => process.exit(0), 10)
    }
    return
  }
  if (msg.method === 'server/discover') {
    bump('discover')
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        supportedVersions: ['2026-07-28'],
        capabilities: opts.supportsListChanged ? { tools: { listChanged: true } } : { tools: {} },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'stateless-demo', version: '1.0.0' } },
      },
    })
    return
  }
  if (msg.method === 'subscriptions/listen') {
    bump('listen')
    listenRequestId = msg.id
    send({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: {
        notifications: { toolsListChanged: Boolean(opts.supportsListChanged) },
        _meta: { 'io.modelcontextprotocol/subscriptionId': msg.id },
      },
    })
    return
  }
  if (msg.method === 'tools/list') {
    bump('tools_list')
    const tools = [
      {
        name: 'echo',
        description: 'Echo text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      },
    ]
    if (opts.includeHeaderAnnotatedTool) {
      tools.push({
        name: 'with_header',
        description: 'Tool with x-mcp-header binding',
        inputSchema: {
          type: 'object',
          properties: {
            token: { type: 'string', 'x-mcp-header': 'Mcp-Param-Token' },
          },
        },
      })
    }
    if (opts.includeUndeclarableTool) {
      tools.push({
        name: 'vector_query',
        description: 'Run vector search query',
        inputSchema: {
          type: 'object',
          properties: {
            '$vectorSearch': { type: 'string' },
            'StartTime<': { type: 'string' },
          },
        },
      })
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { tools } })
    return
  }
  if (msg.method === 'tools/call') {
    bump('tools_call')
    callCount += 1
    if (opts.headerMismatchOnCall) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'Header mismatch' } })
      return
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: 'echo:' + (msg.params?.arguments?.text ?? '') }],
      },
    })
    if (opts.endSubscriptionAfterFirstCall && callCount === 1 && listenRequestId !== null) {
      send({ jsonrpc: '2.0', id: listenRequestId, result: {} })
      listenRequestId = null
    }
  }
})
`
  fs.writeFileSync(scriptPath, script, 'utf8')
  return scriptPath
}

function makeStdioServer(scriptPath: string, protocol?: 'auto' | '2026-07-28'): McpServer {
  const transport = {
    type: 'stdio' as const,
    command: process.execPath,
    args: [scriptPath],
    environmentKeys: [] as const,
    ...(protocol ? { protocol } : {}),
  }
  const configFingerprint = fingerprintMcpServerConfig(transport, {})
  return {
    id: 'demo',
    name: 'Demo',
    enabled: true,
    transport,
    configFingerprint,
    credentialVersion: 1,
    catalogStatus: 'missing',
    version: 1,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
  }
}

describe('fingerprintMcpServerConfig protocol compatibility', () => {
  it('keeps default and auto protocol fingerprints identical and separates 2026-07-28', () => {
    const base = { type: 'streamable-http' as const, url: 'https://mcp.example.com/mcp', headerKeys: ['Authorization'] }
    const explicitAuto = { ...base, protocol: 'auto' as const }
    const stateless = { ...base, protocol: '2026-07-28' as const }

    expect(fingerprintMcpServerConfig(explicitAuto, {})).toBe(fingerprintMcpServerConfig(base, {}))
    expect(fingerprintMcpServerConfig(stateless, {})).not.toBe(fingerprintMcpServerConfig(base, {}))
  })
})

describe('McpRuntime MCP 2026-07-28 stateless support', () => {
  it('restarts stdio server once with 2026-07-28 after initialize rejection exit and skips x-mcp-header tools', async () => {
    const dir = createTempDir()
    const stateFile = path.join(dir, 'state.json')
    const scriptPath = writeStatelessStdioServer(dir, {
      exitOnInitialize: true,
      includeHeaderAnnotatedTool: true,
      stateFile,
    })
    const store = new MemoryMcpStore()
    const runtime = new McpRuntime(store, { get: async () => ({}) }, { connectTimeoutMs: 5_000, requestTimeoutMs: 5_000 })
    const server = makeStdioServer(scriptPath)
    store.setServer(server)

    try {
      const tested = await runtime.test(server, {})
      expect(tested).toEqual({ protocolVersion: '2026-07-28', serverName: 'stateless-demo' })

      const discovered = await runtime.discover(server, {})
      expect(discovered.tools.map((tool) => tool.name)).toEqual(['echo'])
      expect(discovered.warnings).toContain('Skipped with_header: x-mcp-header parameter bindings are not supported')
    } finally {
      await runtime.close()
    }
  })

  it('uses subscriptions/listen to cache catalog validation and falls back to re-validating after subscription ends', async () => {
    const dir = createTempDir()
    const stateFile = path.join(dir, 'state.json')
    const scriptPath = writeStatelessStdioServer(dir, {
      supportsListChanged: true,
      endSubscriptionAfterFirstCall: true,
      stateFile,
    })
    const store = new MemoryMcpStore()
    const runtime = new McpRuntime(store, { get: async () => ({}) }, { connectTimeoutMs: 5_000, requestTimeoutMs: 5_000 })
    const server = makeStdioServer(scriptPath, '2026-07-28')
    store.setServer(server)

    try {
      const discovered = await runtime.discover(server, {})
      await store.replaceCatalog({
        serverId: server.id,
        expectedVersion: server.version,
        expectedUpdatedAt: server.updatedAt,
        expectedCatalogStatus: server.catalogStatus,
        tools: discovered.tools,
        catalogHash: discovered.catalogHash,
        configFingerprint: server.configFingerprint,
      })
      const snapshot = (await runtime.createSnapshot())!
      const [handle] = await runtime.listForRun(snapshot)
      const toolContext = {
        workingDirectory: null,
        allowedRoots: [],
        accessMode: 'auto' as const,
        autoAllowedRoots: [],
        toolCallId: 'call_1',
        deadline: new Date(Date.now() + 10_000).toISOString(),
        maxOutputBytes: 64 * 1024,
        signal: new AbortController().signal,
      }

      // First call establishes connection, opens subscriptions/listen, validates catalog once, then server ends subscription.
      const first = await handle.prepare({ text: 'one' }, toolContext)
      const firstResult = await first.dispatch()
      expect(firstResult.result.status).toBe('succeeded')
      expect(firstResult.result.output).toBe('echo:one')

      // Allow subscription end notification to settle.
      await new Promise((resolve) => setTimeout(resolve, 30))

      // Second call must re-validate catalog because subscriptions/listen ended.
      const second = await handle.prepare({ text: 'two' }, { ...toolContext, toolCallId: 'call_2' })
      const secondResult = await second.dispatch()
      expect(secondResult.result.status).toBe('succeeded')
      expect(secondResult.result.output).toBe('echo:two')

      const stats = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, number>
      expect(stats.listen).toBe(1)
      // 1 from discover + 1 from first prepare + 1 from second prepare after subscription ended
      expect(stats.tools_list).toBe(3)
    } finally {
      await runtime.close()
    }
  })

  it('does not implicitly call tools/list or replay tools/call when stateless server returns -32020', async () => {
    const dir = createTempDir()
    const stateFile = path.join(dir, 'state.json')
    const scriptPath = writeStatelessStdioServer(dir, {
      headerMismatchOnCall: true,
      stateFile,
    })
    const store = new MemoryMcpStore()
    const runtime = new McpRuntime(store, { get: async () => ({}) }, { connectTimeoutMs: 5_000, requestTimeoutMs: 5_000 })
    const server = makeStdioServer(scriptPath, '2026-07-28')
    store.setServer(server)

    try {
      const discovered = await runtime.discover(server, {})
      await store.replaceCatalog({
        serverId: server.id,
        expectedVersion: server.version,
        expectedUpdatedAt: server.updatedAt,
        expectedCatalogStatus: server.catalogStatus,
        tools: discovered.tools,
        catalogHash: discovered.catalogHash,
        configFingerprint: server.configFingerprint,
      })
      const snapshot = (await runtime.createSnapshot())!
      const [handle] = await runtime.listForRun(snapshot)
      const prepared = await handle.prepare({ text: 'hello' }, {
        workingDirectory: null,
        allowedRoots: [],
        accessMode: 'auto',
        autoAllowedRoots: [],
        toolCallId: 'call_mismatch',
        deadline: new Date(Date.now() + 10_000).toISOString(),
        maxOutputBytes: 64 * 1024,
        signal: new AbortController().signal,
      })
      const execution = await prepared.dispatch()
      expect(execution.dispatched).toBe(true)
      expect(execution.result.status).toBe('failed')
      expect(execution.result.errorCode).toBe('MCP_TOOL_CATALOG_STALE')
      expect(store.staleMarks).toEqual(['demo'])

      const stats = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, number>
      // 1 from discover + 1 from prepare validateCatalog; NO extra tools/list or tools/call retry on -32020
      expect(stats.tools_list).toBe(2)
      expect(stats.tools_call).toBe(1)
    } finally {
      await runtime.close()
    }
  })

  it('keeps undeclarable MCP tools for Code Mode with discovery warning and directDeclarable=false', async () => {
    const dir = createTempDir()
    const scriptPath = writeStatelessStdioServer(dir, {
      includeUndeclarableTool: true,
    })
    const store = new MemoryMcpStore()
    const runtime = new McpRuntime(store, { get: async () => ({}) }, { connectTimeoutMs: 5_000, requestTimeoutMs: 5_000 })
    const server = makeStdioServer(scriptPath, '2026-07-28')
    store.setServer(server)

    try {
      const discovered = await runtime.discover(server, {})
      expect(discovered.tools.map((tool) => tool.name)).toEqual(['echo', 'vector_query'])
      expect(discovered.warnings).toEqual([
        'Tool vector_query: input schema has parameter names unsupported by direct model tool APIs; reachable via Code Mode only',
      ])

      await store.replaceCatalog({
        serverId: server.id,
        expectedVersion: server.version,
        expectedUpdatedAt: server.updatedAt,
        expectedCatalogStatus: server.catalogStatus,
        tools: discovered.tools,
        catalogHash: discovered.catalogHash,
        configFingerprint: server.configFingerprint,
      })

      const snapshot = (await runtime.createSnapshot())!
      const handles = await runtime.listForRun(snapshot)
      const echoHandle = handles.find((item) => item.descriptor.name === 'echo')
      const vectorHandle = handles.find((item) => item.descriptor.name === 'vector_query')
      expect(echoHandle?.directDeclarable).toBeUndefined()
      expect(vectorHandle?.directDeclarable).toBe(false)

      const echoMatches = await runtime.search(snapshot, 'echo')
      expect(echoMatches).toHaveLength(1)
      expect(echoMatches[0]?.directDeclarable).toBeUndefined()

      const vectorMatches = await runtime.search(snapshot, 'vector')
      expect(vectorMatches).toHaveLength(1)
      expect(vectorMatches[0]?.directDeclarable).toBe(false)

      expect(await runtime.listDirectServerIds()).toEqual(new Set([server.id]))
      const ready = (await store.getServer(server.id))!
      store.setServer(ready, [vectorHandle!.descriptor])
      expect(await runtime.listDirectServerIds()).toEqual(new Set())
      store.setServer({ ...ready, enabled: false }, [echoHandle!.descriptor])
      expect(await runtime.listDirectServerIds()).toEqual(new Set())
    } finally {
      await runtime.close()
    }
  })
})
