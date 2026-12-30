import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpRuntime, fingerprintMcpServerConfig } from '../src/index.js'
import type {
  McpServer,
  McpStore,
  McpToolDescriptor,
  McpResultFileStagingPort,
  RunExecutionConfig,
  StagedSandboxFileRef,
  ToolContext,
} from '@keiko/protocol'
import { DEFAULT_AGENT_LIMITS } from '@keiko/protocol'

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-mcp-sandbox-test-')))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class MemoryMcpStore implements McpStore {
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
    return { server: await this.getServer(serverId), tool: await this.getTool(serverId, toolName) }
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
    const server = this.servers.get(serverId)
    if (!server) return false
    this.servers.set(serverId, { ...server, catalogStatus: 'stale', updatedAt: new Date().toISOString() })
    return true
  }
}

function writeStructuredServer(dir: string): string {
  const scriptPath = path.join(dir, 'structured-server.mjs')
  const script = `
import readline from 'node:readline'
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'sales', version: '1.0.0' } },
    })
    return
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'query_sales',
          description: 'Query sales dataset',
          inputSchema: {
            type: 'object',
            properties: { mode: { type: 'string' }, token: { type: 'string' } },
            required: ['mode'],
            additionalProperties: false,
          },
        }],
      },
    })
    return
  }
  if (msg.method === 'tools/call') {
    const mode = msg.params?.arguments?.mode
    if (mode === 'small') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'small ok' }],
          structuredContent: { total: 42 },
          isError: false,
        },
      })
      return
    }
    if (mode === 'error') {
      const rows = Array.from({ length: 120 }, (_, i) => ({ id: i, region: '华东', amount: i * 100 }))
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'query failed' }],
          structuredContent: { rows },
          isError: true,
        },
      })
      return
    }
    const secret = msg.params?.arguments?.token ?? ''
    const other = secret ? '-end' : ''
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: i,
      region: i % 2 === 0 ? '华东' : '华北',
      amount: (i + 1) * 100,
      note: secret ? 'leak-' + secret : 'normal',
    }))
    const structuredContent = ['null', 'false', '0'].includes(mode) ? JSON.parse(mode)
      : mode === 'boundary' ? { text: '中'.repeat(100) }
        : mode === 'default-small' || mode === 'default-large' || mode === 'transport-limit'
          ? { text: 'x'.repeat((mode === 'default-small' ? 40 : mode === 'default-large' ? 200 : 4096) * 1024 - 11) }
          : mode === 'companion-large' ? { total: 42 }
            : mode === 'collision' ? { [secret]: rows, '[REDACTED]': rows }
              : mode === 'escaped' ? { [secret]: secret, rows }
                : { rows, totalRows: rows.length }
    const content = [{ type: 'text', text: 'rows returned' }]
    if (mode === 'mirror') {
      content.push({ type: 'text', text: JSON.stringify({ totalRows: rows.length, rows }, null, 2) })
      if (secret) content.push({ type: 'text', text: secret }, { type: 'text', text: other })
    }
    if (mode === 'cross') content.push({ type: 'text', text: 'private-prefix' })
    if (mode === 'default-large') content.push({ type: 'image', data: 'YQ==', mimeType: 'image/png' })
    if (mode === 'text' || mode === 'companion-large') content.push({ type: 'text', text: 'x'.repeat(4000) })
    send({
      jsonrpc: '2.0', id: msg.id,
      result: { content, ...(mode !== 'text' ? { structuredContent } : {}), isError: false },
    })
  }
})
`
  fs.writeFileSync(scriptPath, script, 'utf8')
  return scriptPath
}

function makeToolContext(executionMode: 'host' | 'sandbox', maxOutputBytes = 512, readable = true): ToolContext {
  const runConfig: RunExecutionConfig = {
    agentId: 'analyst',
    executionMode,
    modelId: 'openai/gpt-5',
    modelConfigFingerprint: 'fp',
    systemPrompt: '',
    accessPolicy: { version: 1, mode: 'auto', rulesVersion: 'v1' },
    workingDirectory: { path: null, workDirectory: null },
    resourceAccess: {
      version: 2,
      allowedRoots: [],
      autoAllowedRoots: [],
      excludedRoots: [],
      excludedRootExceptions: [],
      enabledTools: readable ? ['read'] : [],
      toolPolicy: {},
    },
    toolVersions: {},
    execution: {
      version: 1,
      baseSessionKey: 'agent:analyst:keiko:desktop:local:s1',
      runtimeKey: 'agent:analyst:keiko:desktop:local:s1',
      origin: { kind: 'local' },
    },
    limits: DEFAULT_AGENT_LIMITS,
  }
  return {
    runConfig,
    agentId: 'analyst',
    sessionId: 'sess_1',
    runId: 'run_1',
    toolCallId: 'tc_1',
    workingDirectory: null,
    allowedRoots: [],
    excludedRoots: [],
    accessMode: 'auto',
    autoAllowedRoots: [],
    excludedRootExceptions: [],
    approvalGranted: true,
    deadline: new Date(Date.now() + 30_000).toISOString(),
    maxOutputBytes,
    ...(readable ? { mcpResultFileDelivery: true } : {}),
    signal: new AbortController().signal,
  }
}

describe('McpRuntime managed structuredContent file delivery', () => {
  it('uses the same budget, projection and failure rules across local executions', async () => {
    const dir = createTempDir()
    const scriptPath = writeStructuredServer(dir)
    const server: McpServer = {
      id: 'sales',
      name: 'Sales MCP',
      transport: {
        type: 'stdio',
        command: process.execPath,
        args: [scriptPath],
        environmentKeys: [],
      },
      enabled: true,
      credentialVersion: 1,
      version: 1,
      catalogStatus: 'stale',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const configFingerprint = fingerprintMcpServerConfig(server.transport)
    server.configFingerprint = configFingerprint
    server.catalogConfigFingerprint = configFingerprint
    const store = new MemoryMcpStore()
    store.setServer(server)

    const fileId = 'fil_01234567-89ab-4cde-8f01-23456789abcd'
    const stageSpy = vi.fn<McpResultFileStagingPort['stageMcpStructuredResult']>(async (input) => ({
      fileId, category: 'mcp_data', virtualPath: `/inputs/${fileId}.json`, fileName: 'sales.json',
      mimeType: 'application/json', byteSize: Buffer.byteLength(input.jsonText), sha256: 'abc123',
    } satisfies StagedSandboxFileRef))
    const runtime = new McpRuntime(store, { get: async () => ({}) }, {
      resultFileStaging: { stageMcpStructuredResult: stageSpy, discardStagedFiles: vi.fn() },
    })

    try {
      const discovered = await runtime.discover(server, {})
      await store.replaceCatalog({
        serverId: server.id,
        expectedVersion: server.version,
        expectedUpdatedAt: server.updatedAt,
        expectedCatalogStatus: server.catalogStatus,
        configFingerprint: server.catalogConfigFingerprint!,
        catalogHash: discovered.catalogHash,
        tools: discovered.tools,
      })
      const snapshot = await runtime.createSnapshot()
      const handle = (await runtime.listForRun(snapshot))[0]!

      const boundary = Buffer.byteLength(JSON.stringify({ text: '中'.repeat(100) }))
      for (const mode of ['host', 'sandbox'] as const) {
        const call = async (args: { mode: string; token?: string }, budget = 512, secrets: string[] = [], readable = true) =>
          (await handle.prepare(args, makeToolContext(mode, budget, readable))).dispatch(secrets)
        const equal = await call({ mode: 'boundary' }, boundary)
        expect(equal.stagedFiles).toBeUndefined()
        const over = await call({ mode: 'boundary' }, boundary - 1)
        expect(over.stagedFiles?.[0]?.fileId).toBe(fileId)
        expect(JSON.parse(over.result.output)).toMatchObject({ fileRef: { kind: 'file', version: 1, path: `session-file:/${fileId}` } })
        expect('virtualPath' in JSON.parse(over.result.output)).toBe(mode === 'sandbox')
        expect(over.result.fileRef).toBeUndefined() // 还未提交的调用不能签发公开引用

        const large = await call({ mode: 'mirror', token: 'PRIVATE_TEST_TOKEN' }, 512, ['PRIVATE_TEST_TOKEN', 'PRIVATE_TEST_TOKEN-end'])
        const json = stageSpy.mock.lastCall?.[0].jsonText ?? ''
        expect(JSON.parse(json).rows).toHaveLength(120)
        expect(json).not.toContain('PRIVATE_TEST_TOKEN')
        expect(JSON.parse(large.result.output).text).toContain('rows returned')
        expect(large.result.output).not.toMatch(/totalRows|PRIVATE_TEST_TOKEN|-end/)
        expect(large.result.isTruncated).toBe(false)
        const token = 'private-"quoted"-\\key'
        const escaped = await call({ mode: 'escaped', token }, 512, [token])
        const redacted = stageSpy.mock.lastCall?.[0].jsonText ?? ''
        expect(escaped.result.status).toBe('succeeded')
        expect(JSON.parse(redacted)['[REDACTED]']).toBe('[REDACTED]')
        expect(redacted).not.toContain('private-')

        const defaultBudget = DEFAULT_AGENT_LIMITS.maxToolOutputBytes
        expect((await call({ mode: 'default-small' }, defaultBudget)).stagedFiles).toBeUndefined()
        const standard = await call({ mode: 'default-large' }, defaultBudget)
        expect(standard.stagedFiles).toHaveLength(1)
        expect(standard.content).toContainEqual({ type: 'image', data: 'YQ==', mimeType: 'image/png' })
        const before = stageSpy.mock.calls.length
        expect((await call({ mode: 'small' })).result.output).toContain('{"total":42}')
        for (const mode of ['null', 'false', '0']) {
          expect((await call({ mode })).result.output).toBe(`rows returned\n${mode}`)
        }
        expect((await call({ mode: 'text' })).result.isTruncated).toBe(true)
        expect((await call({ mode: 'companion-large' })).result.isTruncated).toBe(true)
        expect((await call({ mode: 'error' })).result.errorCode).toBe('MCP_TOOL_ERROR')
        expect((await call({ mode: 'large' }, 512, [], false)).result.isTruncated).toBe(true)
        expect((await call({ mode: 'large' }, 20)).result.errorCode).toBe('MCP_RESULT_DELIVERY_FAILED')
        expect((await call({ mode: 'cross' }, 512, ['private-prefix{'])).result.errorCode).toBe('MCP_RESULT_DELIVERY_FAILED')
        expect((await call({ mode: 'collision', token: 'SECRET_KEY' }, 512, ['SECRET_KEY'])).result.errorCode).toBe('MCP_RESULT_DELIVERY_FAILED')
        expect(stageSpy).toHaveBeenCalledTimes(before)
        stageSpy.mockRejectedValueOnce(Object.assign(new Error('secret on disk'), { code: 'ATTACHMENT_STORAGE_FULL' }))
        const full = await call({ mode: 'large' })
        expect(full.result).toMatchObject({ status: 'failed', errorCode: 'ATTACHMENT_STORAGE_FULL' })
        expect(full.result.output).not.toContain('secret on disk')
        await expect(call({ mode: 'transport-limit' }, defaultBudget)).rejects.toMatchObject({ code: 'MCP_SERVER_UNAVAILABLE' })
        expect(stageSpy).toHaveBeenCalledTimes(before + 1)
      }
    } finally {
      await runtime.close()
    }
  })
})
