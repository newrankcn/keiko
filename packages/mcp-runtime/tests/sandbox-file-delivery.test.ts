import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpRuntime, fingerprintMcpServerConfig } from '../src/index.js'
import type {
  McpServer,
  McpStore,
  McpToolDescriptor,
  RunExecutionConfig,
  SandboxFileStagingPort,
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
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: i,
      region: i % 2 === 0 ? '华东' : '华北',
      amount: (i + 1) * 100,
      note: secret ? 'leak-' + secret : 'normal',
    }))
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: 'rows returned' }],
        structuredContent: { rows, totalRows: rows.length },
        isError: false,
      },
    })
  }
})
`
  fs.writeFileSync(scriptPath, script, 'utf8')
  return scriptPath
}

function makeToolContext(executionMode: 'host' | 'sandbox'): ToolContext {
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
      enabledTools: [],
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
    maxOutputBytes: 16 * 1024,
    signal: new AbortController().signal,
  }
}

describe('McpRuntime sandbox structuredContent file delivery', () => {
  it('stages full redacted structuredContent in sandbox mode when exceeding threshold, and keeps small/host/error results as text', async () => {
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

    const stagedPayloads: unknown[] = []
    const stageSpy = vi.fn<SandboxFileStagingPort['stageMcpStructuredResult']>(async (input) => {
      stagedPayloads.push(input.value)
      const ref: StagedSandboxFileRef = {
        fileId: 'fil_staged_sales_001',
        category: 'mcp_data',
        virtualPath: '/inputs/sales_query_sales_staged.json',
        fileName: 'sales_query_sales_staged.json',
        mimeType: 'application/json',
        byteSize: Buffer.byteLength(JSON.stringify(input.value), 'utf8'),
        sha256: 'abc123',
        summary: { type: 'object', keys: ['rows', 'totalRows'] },
      }
      return ref
    })

    const runtime = new McpRuntime(store, { get: () => ({}) }, {
      sandboxFileStaging: {
        stageMcpStructuredResult: stageSpy,
        stageSandboxOutputFile: vi.fn(),
        discardStagedFiles: vi.fn(),
      },
      getSandboxFileDeliveryThresholdBytes: () => 512,
    })

    try {
      const discovered = await runtime.discover(server, {})
      await store.replaceCatalog({
        serverId: server.id,
        expectedVersion: server.version,
        configFingerprint: server.catalogConfigFingerprint!,
        catalogHash: discovered.catalogHash,
        tools: discovered.tools,
      })
      const snapshot = await runtime.createSnapshot()
      const handle = (await runtime.listForRun(snapshot))[0]!

      // 1. 沙盒大结构化结果：触发暂存、完成脱敏、正文仅返回文件引用与摘要
      const largePrepared = await handle.prepare({ mode: 'large', token: 'TOP_SECRET_TOKEN' }, makeToolContext('sandbox'))
      const largeExecution = await largePrepared.dispatch(['TOP_SECRET_TOKEN'])
      expect(largeExecution.result.status).toBe('succeeded')
      expect(stageSpy).toHaveBeenCalledTimes(1)
      expect(largeExecution.stagedFiles).toHaveLength(1)
      expect(largeExecution.stagedFiles?.[0]?.fileId).toBe('fil_staged_sales_001')
      expect(largeExecution.result.output).toContain('/inputs/sales_query_sales_staged.json')
      expect(largeExecution.result.output).not.toContain('TOP_SECRET_TOKEN')
      expect(JSON.stringify(stagedPayloads[0])).not.toContain('TOP_SECRET_TOKEN')
      expect((stagedPayloads[0] as { rows: unknown[] }).rows).toHaveLength(120)

      // 2. 沙盒小结构化结果（低于阈值）：走普通文本投影，不写文件
      const smallPrepared = await handle.prepare({ mode: 'small' }, makeToolContext('sandbox'))
      const smallExecution = await smallPrepared.dispatch([])
      expect(smallExecution.stagedFiles).toBeUndefined()
      expect(stageSpy).toHaveBeenCalledTimes(1)
      expect(smallExecution.result.output).toContain('42')

      // 3. 沙盒报错结果：即使 structuredContent 很大也绝不暂存文件
      const errPrepared = await handle.prepare({ mode: 'error' }, makeToolContext('sandbox'))
      const errExecution = await errPrepared.dispatch([])
      expect(errExecution.result.status).toBe('failed')
      expect(errExecution.stagedFiles).toBeUndefined()
      expect(stageSpy).toHaveBeenCalledTimes(1)

      // 4. 本机模式大结果：沿用原有行为，不触发沙盒文件暂存
      const hostPrepared = await handle.prepare({ mode: 'large' }, makeToolContext('host'))
      const hostExecution = await hostPrepared.dispatch([])
      expect(hostExecution.stagedFiles).toBeUndefined()
      expect(stageSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.close()
    }
  })
})
