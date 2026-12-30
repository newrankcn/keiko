import { describe, expect, it, vi } from 'vitest'
import {
  ATTACHMENT_DOCUMENT_TOOL_NAME,
  DEFAULT_AGENT_LIMITS,
  resolveAgentToolCapabilities,
  type AgentCatalog,
  type McpRunSnapshot,
  type McpToolHandle,
  type Run,
  type RunContext,
  type RunExecutionConfig,
  type SandboxExecutorPort,
  type SandboxFileStorePort,
  type Session,
  type SessionStore,
  type TaskRuntime,
  type Tool,
  type ToolCatalogPort,
} from '@keiko/protocol'
import { createAttachmentDocumentReadTool } from '../src/attachment-tool.js'
import { createPiTools } from '../src/pi-tools.js'
import { createSandboxTools } from '../src/sandbox-tools.js'
import { PiToolRuntime, MCP_SEARCH_TOOL_NAME } from '../src/tool-runtime.js'
import { PiRecoveryService } from '../src/recovery.js'

function createFakeStore(): SessionStore {
  const invocations = new Map<string, { status: string; mcpServerId?: string; mcpCredentialVersion?: number; mcpConfigFingerprint?: string }>()
  return {
    assertSessionUsable: async () => undefined,
    getApprovalByToolCall: async () => null,
    getToolInvocation: async (_runId: string, toolCallId: string) => invocations.get(toolCallId) ?? null,
    recordToolInvocation: async (record: { toolCallId: string; status: string; mcpServerId?: string; mcpCredentialVersion?: number; mcpConfigFingerprint?: string }) => {
      invocations.set(record.toolCallId, {
        status: record.status,
        mcpServerId: record.mcpServerId,
        mcpCredentialVersion: record.mcpCredentialVersion,
        mcpConfigFingerprint: record.mcpConfigFingerprint,
      })
    },
  } as unknown as SessionStore
}

function createHostTool(name: string): Tool {
  return {
    version: '1',
    defaultPolicy: 'allow',
    definition: {
      name,
      description: `Fake ${name}`,
      effect: 'execute',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
    execute: async (_input, ctx) => ({
      toolCallId: ctx.toolCallId,
      status: 'succeeded',
      output: `${name}-ran`,
      isTruncated: false,
      durationMs: 1,
    }),
  }
}

function createRunContext(
  executionMode: 'host' | 'sandbox',
  overrides: {
    accessMode?: 'auto' | 'full'
    toolCapabilities?: Partial<ReturnType<typeof resolveAgentToolCapabilities>>
    enabledTools?: string[]
    mcp?: McpRunSnapshot
  } = {},
): RunContext {
  const toolCapabilities = resolveAgentToolCapabilities(executionMode, overrides.toolCapabilities)
  const config: RunExecutionConfig = {
    agentId: 'analyst',
    executionMode,
    toolCapabilities,
    modelId: 'openai/gpt-5',
    modelConfigFingerprint: 'fp',
    systemPrompt: '',
    accessPolicy: { version: 1, mode: overrides.accessMode ?? 'auto', rulesVersion: 'v1' },
    workingDirectory: { path: null, workDirectory: null },
    resourceAccess: {
      version: 2,
      allowedRoots: [],
      autoAllowedRoots: [],
      excludedRoots: [],
      excludedRootExceptions: [],
      enabledTools: overrides.enabledTools ?? ['sandbox_python', 'sandbox_files', 'bash', 'read', 'vault_search', 'todowrite'],
      toolPolicy: {},
    },
    toolVersions: {
      sandbox_python: 'sandbox-python-v1',
      sandbox_files: 'sandbox-files-v2',
      bash: '1',
      read: '1',
      vault_search: '1',
      todowrite: '1',
      memory_search: '1',
      memory_write: '1',
    },
    execution: {
      version: 1,
      baseSessionKey: 'agent:analyst:keiko:desktop:local:s1',
      runtimeKey: 'agent:analyst:keiko:desktop:local:s1',
      origin: { kind: 'local' },
    },
    ...(overrides.mcp ? { mcp: overrides.mcp } : {}),
    limits: DEFAULT_AGENT_LIMITS,
  }
  return {
    runId: 'run_1',
    sessionId: 'sess_1',
    config,
    accessPolicy: config.accessPolicy,
    signal: new AbortController().signal,
  }
}

describe('PiToolRuntime & PiRecoveryService sandbox isolation', () => {
  it('routes session-file read before host path resolution, including malformed references in Full mode', async () => {
    const readSessionFile = vi.fn(async () => ({ text: '汉字', next: { offset: 1, column: 2 } }))
    const runtime = new PiToolRuntime(createFakeStore(), createPiTools({ readSessionFile }))
    const uri = 'session-file:/fil_01234567-89ab-4cde-8f01-23456789abcd'
    for (const mode of ['host', 'sandbox'] as const) {
      const ctx = createRunContext(mode, { accessMode: 'full', enabledTools: ['read'] })
      ctx.config.toolVersions = { read: 'builtin' }
      const read = (path: string) => runtime.invoke({ toolCallId: 'tc_read', name: 'read', arguments: JSON.stringify({ path }) }, ctx)
      expect((await runtime.list(ctx)).map((tool) => tool.definition.name)).toContain('read')
      expect(await read(uri)).toMatchObject({ result: { status: 'succeeded', output: '{"text":"汉字","next":{"offset":1,"column":2}}' } })
      expect(readSessionFile.mock.lastCall?.[0]).toMatchObject({ executionMode: mode, sessionId: ctx.sessionId })
      for (const bad of [uri.toUpperCase(), ` ${uri}`, `${uri}\n`, `${uri}/extra`, `${uri}?x`, 'session-file://file/id', 'session-file:%2Ffil']) {
        expect(await read(bad)).toMatchObject({ result: { errorCode: 'TOOL_ARGUMENT_INVALID' } })
      }
      if (mode === 'sandbox') for (const path of ['/etc/hosts', '/inputs/file.json', 'relative.txt']) {
        expect(await read(path)).toMatchObject({ result: { errorCode: 'TOOL_DENIED' } })
      }
      ctx.config.toolCapabilities = resolveAgentToolCapabilities(mode, { mcp: false })
      expect(await read(uri)).toMatchObject({ result: { errorCode: 'TOOL_DENIED' } })
    }
    expect(readSessionFile).toHaveBeenCalledTimes(2)
  })
  it('hard-blocks host tools in sandbox mode even under accessMode=full, and blocks sandbox tools in host mode', async () => {
    const store = createFakeStore()
    const executor: SandboxExecutorPort = {
      executePython: vi.fn(async () => ({
        status: 'succeeded',
        stdout: 'ok',
        stderr: '',
        isTruncated: false,
        durationMs: 5,
        stagedFiles: [],
      })),
      reclaimAgentIdle: vi.fn(async () => undefined),
      destroySession: vi.fn(async () => undefined),
      isSessionActive: () => false,
      stop: vi.fn(async () => undefined),
    }
    const fileStore: SandboxFileStorePort = {
      listFiles: vi.fn(async () => []),
      listFilePage: vi.fn(async () => ({ items: [], nextCursor: null })),
      uploadFile: vi.fn(),
      readFileContent: vi.fn(),
      stageSandboxOutputFile: vi.fn(),
      discardStagedFiles: vi.fn(),
    }

    const runtime = new PiToolRuntime(store, [
      createHostTool('bash'),
      createHostTool('read'),
      createHostTool('vault_search'),
      createHostTool('todowrite'),
      createHostTool('memory_search'),
      createHostTool('memory_write'),
      ...createSandboxTools(executor, fileStore),
    ])

    const sandboxFullCtx = createRunContext('sandbox', { accessMode: 'full' })
    const listedNames = (await runtime.list(sandboxFullCtx)).map((t) => t.definition.name)
    expect(listedNames).toContain('sandbox_python')
    expect(listedNames).toContain('sandbox_files')
    expect(listedNames).toContain('todowrite')
    expect(listedNames).not.toContain('bash')
    expect(listedNames).not.toContain('read')
    expect(listedNames).not.toContain('vault_search')

    // 即使在 full 模式下直接伪造工具名调用 bash/read/vault_search，也在策略前硬拒绝
    for (const forbidden of ['bash', 'read', 'vault_search', 'memory_write']) {
      const dispatch = await runtime.invoke({ toolCallId: `tc_${forbidden}`, name: forbidden, arguments: '{}' }, sandboxFullCtx)
      expect(dispatch.type).toBe('result')
      if (dispatch.type === 'result') {
        expect(dispatch.result.status).toBe('failed')
        expect(dispatch.result.errorCode).toBe('TOOL_DENIED')
      }
    }

    // sandbox_python 在沙盒内自动放行执行
    const pyDispatch = await runtime.invoke(
      { toolCallId: 'tc_py', name: 'sandbox_python', arguments: JSON.stringify({ code: 'print(1)' }) },
      sandboxFullCtx,
    )
    expect(pyDispatch.type).toBe('result')
    if (pyDispatch.type === 'result') {
      expect(pyDispatch.result.status).toBe('succeeded')
      expect(pyDispatch.result.output).toContain('ok')
    }

    // host 模式下禁止调用 sandbox_python
    const hostCtx = createRunContext('host', { accessMode: 'full', enabledTools: ['sandbox_python', 'bash'] })
    const hostSandboxDispatch = await runtime.invoke(
      { toolCallId: 'tc_host_py', name: 'sandbox_python', arguments: JSON.stringify({ code: 'print(1)' }) },
      hostCtx,
    )
    expect(hostSandboxDispatch.type).toBe('result')
    if (hostSandboxDispatch.type === 'result') {
      expect(hostSandboxDispatch.result.status).toBe('failed')
      expect(hostSandboxDispatch.result.errorCode).toBe('TOOL_DENIED')
    }
  })

  it.each(['host', 'sandbox'] as const)('%s：文档只读工具遵守已固化的工具清单', async (mode) => {
    const id = 'fil_' + crypto.randomUUID()
    const result = { format: 'pdf', pageCount: 2 } as const
    const readDocument = vi.fn(async () => result)
    const tool = createAttachmentDocumentReadTool({ readDocument })
    const runtime = new PiToolRuntime(createFakeStore(), [tool])
    const context = createRunContext(mode, { enabledTools: [ATTACHMENT_DOCUMENT_TOOL_NAME] })
    context.config.toolVersions[ATTACHMENT_DOCUMENT_TOOL_NAME] = tool.version!
    expect(await runtime.list(context)).toContain(tool)
    const invoke = (toolCallId: string) => runtime.invoke({ toolCallId, name: ATTACHMENT_DOCUMENT_TOOL_NAME, arguments: JSON.stringify({ id }) }, context)
    await expect(invoke('allowed')).resolves.toMatchObject({ type: 'result', result: { status: 'succeeded', output: JSON.stringify(result) } })
    expect(readDocument).toHaveBeenCalledTimes(1)
    context.config.resourceAccess.enabledTools = []
    expect(await runtime.list(context)).not.toContain(tool)
    await expect(invoke('disabled')).resolves.toMatchObject({ type: 'result', result: { status: 'failed', errorCode: 'TOOL_NOT_FOUND' } })
    expect(readDocument).toHaveBeenCalledTimes(1)
  })

  it('filters codemodeOnly MCP tools, rejects secretBindings, and forwards stagedFileIds from MCP dispatch', async () => {
    const store = createFakeStore()
    const directHandle: McpToolHandle = {
      version: '1',
      directDeclarable: true,
      descriptor: {
        serverId: 'sales',
        name: 'query_sales',
        canonicalName: 'mcp/sales/query_sales',
        description: 'Query sales',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        schemaHash: 'h1',
      },
      definition: {
        name: 'mcp/sales/query_sales',
        description: 'Query sales',
        effect: 'execute',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      prepare: async () => ({
        serverId: 'sales',
        credentialVersion: 1,
        configFingerprint: 'fp1',
        dispatch: async () => ({
          result: {
            toolCallId: 'tc_mcp_1',
            status: 'succeeded',
            output: '{"deliveredAsFile":true}',
            isTruncated: false,
            durationMs: 12,
          },
          stagedFiles: [{
            fileId: 'fil_from_mcp_1',
            category: 'mcp_data',
            virtualPath: '/inputs/sales.json',
            fileName: 'sales.json',
            mimeType: 'application/json',
            byteSize: 2048,
            sha256: 'deadbeef',
          }],
        }),
        dispose: async () => undefined,
      }),
    }
    const codemodeOnlyHandle: McpToolHandle = {
      ...directHandle,
      directDeclarable: false,
      descriptor: {
        ...directHandle.descriptor,
        name: 'huge_schema',
        canonicalName: 'mcp/sales/huge_schema',
      },
      definition: {
        ...directHandle.definition,
        name: 'mcp/sales/huge_schema',
      },
    }
    const catalog: ToolCatalogPort = {
      listForRun: async () => [directHandle, codemodeOnlyHandle],
      search: async () => [
        { serverId: 'sales', name: 'query_sales', canonicalName: 'mcp/sales/query_sales', description: 'Query sales', directDeclarable: true },
        { serverId: 'sales', name: 'huge_schema', canonicalName: 'mcp/sales/huge_schema', description: 'Huge', directDeclarable: false },
      ],
      validateForCall: async () => undefined,
    }
    const snapshot: McpRunSnapshot = {
      version: 1,
      servers: [{
        serverId: 'sales',
        configFingerprint: 'fp1',
        catalogHash: 'ch1',
        credentialVersion: 1,
        tools: [
          { name: 'query_sales', canonicalName: 'mcp/sales/query_sales', schemaHash: 'h1' },
          { name: 'huge_schema', canonicalName: 'mcp/sales/huge_schema', schemaHash: 'h2' },
        ],
      }],
    }

    const runtime = new PiToolRuntime(store, [], catalog)
    const filtered = await runtime.filterSandboxMcpSnapshot(snapshot)
    expect(filtered?.servers[0]?.tools.map((t) => t.name)).toEqual(['query_sales'])

    const ctx = createRunContext('sandbox', { accessMode: 'full', mcp: snapshot })

    // mcp_search 过滤 codemodeOnly 工具
    const searchRes = await runtime.invoke(
      { toolCallId: 'tc_search', name: MCP_SEARCH_TOOL_NAME, arguments: JSON.stringify({ query: 'sales' }) },
      ctx,
    )
    expect(searchRes.type).toBe('result')
    if (searchRes.type === 'result') {
      expect(searchRes.result.output).toContain('query_sales')
      expect(searchRes.result.output).not.toContain('huge_schema')
    }

    // secretBindings 在沙盒内被硬禁止
    const secretRes = await runtime.invoke(
      {
        toolCallId: 'tc_secret',
        name: 'mcp/sales/query_sales',
        arguments: JSON.stringify({ secretBindings: [{ itemId: 'v1', argumentPath: '/key' }] }),
      },
      ctx,
    )
    expect(secretRes.type).toBe('result')
    if (secretRes.type === 'result') {
      expect(secretRes.result.errorCode).toBe('SECRET_BINDING_FORBIDDEN')
    }

    // 正常 MCP 调用把 stagedFiles 透传为 stagedFileIds 供上层同事务发布
    const mcpRes = await runtime.invoke(
      { toolCallId: 'tc_mcp_1', name: 'mcp/sales/query_sales', arguments: '{}' },
      ctx,
    )
    expect(mcpRes.type).toBe('result')
    if (mcpRes.type === 'result') {
      expect(mcpRes.result.status).toBe('succeeded')
      expect(mcpRes.result.stagedFileIds).toEqual(['fil_from_mcp_1'])
    }
  })

  it('fails startup recovery with SANDBOX_EXECUTION_MODE_MISMATCH when session and agent modes diverge', async () => {
    const now = '2026-06-01T00:00:00.000Z'
    const sessionKey = 'agent:analyst:keiko:desktop:local:sess_sbx'
    const run: Run = {
      id: 'run_sbx_1',
      sessionId: 'sess_sbx',
      agentId: 'analyst',
      status: 'running',
      input: '分析销售数据',
      execution: { version: 1, baseSessionKey: sessionKey, runtimeKey: sessionKey, origin: { kind: 'local' } },
      effectiveAccessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
      modelTurns: 1,
      createdAt: now,
      updatedAt: now,
      result: null,
      errorReason: null,
    }
    const session: Session = {
      id: 'sess_sbx',
      sessionKey,
      agentId: 'analyst',
      projectId: null,
      title: '销售分析',
      mode: 'normal',
      executionMode: 'sandbox',
      createdAt: now,
      status: 'active',
      permissionMode: null,
    }
    const transitions: Array<{ toStatus: string; errorReason?: string }> = []
    const store = {
      listActiveRuns: async () => [run],
      assertSessionUsable: async () => undefined,
      getRunReopen: async () => null,
      listToolInvocationsByRun: async () => [],
      listApprovalsByRun: async () => [],
      getRunCancelRequest: async () => null,
      getSession: async () => session,
      getRun: async () => run,
      getPendingApprovalByRun: async () => null,
      getPendingQuestionByRun: async () => null,
      listActiveToolInvocations: async () => [],
      cancelPendingApprovalsAtomic: async () => undefined,
      transitionRunStatus: async (input: { toStatus: string; patch?: { errorReason?: string } }) => {
        transitions.push({ toStatus: input.toStatus, errorReason: input.patch?.errorReason })
        run.status = input.toStatus as Run['status']
        run.errorReason = input.patch?.errorReason ?? null
        return run
      },
    } as unknown as SessionStore

    const resumeSpy = vi.fn()
    const runtime = { resume: resumeSpy, getActiveWorkSummary: () => ({ sideEffectingTools: 0 }) } as unknown as TaskRuntime
    const agents: AgentCatalog = {
      get: () => ({ id: 'analyst', name: 'Analyst', modelId: 'openai/gpt-5', accessMode: 'auto', executionMode: 'host' }),
      has: () => true,
      values: () => [].values(),
    }

    const recovery = new PiRecoveryService(store, runtime, agents, {} as PiToolRuntime)
    const { report, resumeQueue } = await recovery.prepareStartupRecovery()
    expect(resumeQueue).toHaveLength(0)
    expect(resumeSpy).not.toHaveBeenCalled()
    expect(transitions).toContainEqual({ toStatus: 'failed', errorReason: 'SANDBOX_EXECUTION_MODE_MISMATCH' })
    expect(report.failedRecoveryRuns).toContainEqual({ runId: 'run_sbx_1', errorCode: 'SANDBOX_EXECUTION_MODE_MISMATCH' })
  })
})
