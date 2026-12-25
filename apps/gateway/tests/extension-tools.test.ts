import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { describeExtensionTool, EXTENSION_API_VERSION, type ExtensionActivationIdentity, type ExtensionCandidate,
  type ExtensionHostCandidate, type ExtensionHostInvocation, type ExtensionOperationRequest, type JsonValue } from '@keiko/protocol/extension/host'
import { ExtensionHostRuntime } from '../src/infrastructure/extension-host-runtime.js'

const directories: string[] = []
const signal = new AbortController().signal

afterEach(() => {
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-extension-tools-'))
  directories.push(root)
  const runtime = new ExtensionHostRuntime(root, { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, vi.fn())
  const start = vi.spyOn(runtime.process, 'start').mockResolvedValue(undefined)
  vi.spyOn(runtime.process, 'stop').mockResolvedValue(undefined)
  const inventory = vi.fn((candidate: ExtensionHostCandidate): JsonValue => ({ commands: [],
    tools: candidate.package.keiko.contributes!.tools!.map((tool) => ({ ...describeExtensionTool(candidate.package, tool) })),
  }))
  const execute = vi.fn(async (_scope: ExtensionActivationIdentity, input: ExtensionHostInvocation): Promise<JsonValue> => input.input)
  const request = vi.spyOn(runtime.process, 'request').mockImplementation(async (method, input, scope, beforeSend) => {
    beforeSend?.()
    if (method === 'extension.activate') return inventory(input as unknown as ExtensionHostCandidate)
    if (method === 'extension.dispose') return null
    if (method === 'invoke' && scope) return execute(scope, input as ExtensionHostInvocation)
    throw new Error(`Unexpected IPC: ${method}`)
  })
  const operation = vi.fn(async (): Promise<JsonValue> => ({ ok: true }))
  runtime.bindOperations(operation)
  // 模拟子进程的回传入口：来源记账、权限校验及生命周期仍走真实父进程实现。
  const ipc = runtime as unknown as { requestGateway(scope: ExtensionActivationIdentity, method: 'extension.invoke',
    input: ExtensionOperationRequest, signal: AbortSignal, requestId: string, responseFinished: Promise<void>): Promise<JsonValue> }
  let nextRequest = 0
  const replyToGateway = async (scope: ExtensionActivationIdentity, input: ExtensionOperationRequest) =>
    ipc.requestGateway(scope, 'extension.invoke', input, signal, `reverse-${++nextRequest}`, Promise.resolve())
  const makeCandidate = (name: string): ExtensionCandidate => ({
    package: { name, version: '1.0.0', type: 'module', engines: { keiko: '>=0.3.5-alpha.1' }, exports: { '.': './host.js' },
      keiko: { manifestVersion: 1, api: `^${EXTENSION_API_VERSION}`, activationEvents: { host: [] }, permissions: ['agent:manage'],
        contributes: { tools: [{ id: 'lookup', description: 'Fixture tool', effect: 'write',
          parameters: { type: 'object', properties: { agentId: { type: 'string' } }, additionalProperties: false } }] } },
    },
    extensionDirectory: root, entryPath: path.join(root, 'host.js'), dataDirectory: path.join(root, 'data', encodeURIComponent(name)),
    artifact: { kind: 'installed', digest: 'a'.repeat(64) }, configuration: { schemaVersion: null, values: {} },
    configFingerprint: 'fp', assertArtifact: vi.fn(), approvedPermissions: ['agent:manage'],
  })
  return { runtime, start, inventory, execute, request, operation, replyToGateway, makeCandidate }
}

const owner = (agentId: string) => ({ agentId, sessionId: `sess_${agentId}`, runId: `run_${agentId}` })
const call = (runId: string, toolCallId: string) => ({ runId, toolCallId, signal, deadline: Date.now() + 3000 })

describe('Gateway 已应用的 Host 模型工具目录', () => {
  it('全局目录不触发 IPC；按需激活复用，邻接同名工具分发至各自原实例', async () => {
    const f = createFixture()
    const { runtime } = f
    runtime.enqueue(f.makeCandidate('@example/left'))
    runtime.enqueue(f.makeCandidate('@example/right'))
    const main = owner('main'), helper = owner('helper')
    try {
      await runtime.start()
      const tools = await runtime.prepareTools(signal)
      const [left, right] = tools
      expect(tools.map(({ name }) => name)).toEqual(['ext/%40example%2Fleft/lookup', 'ext/%40example%2Fright/lookup'])
      expect(f.start).not.toHaveBeenCalled()
      expect(f.request).not.toHaveBeenCalled()
      const releaseMain = runtime.holdTools(tools, main), releaseHelper = runtime.holdTools(tools, helper)
      try {
        expect(runtime.referenceBlockers(left!.extensionId)).toEqual([])
        runtime.retainTool(left!, main.runId)
        runtime.retainTool(left!, main.runId)
        expect(runtime.referenceBlockers(left!.extensionId)).toEqual([
          expect.objectContaining({ kind: 'tool_call', runId: main.runId, agentId: main.agentId }),
        ])
        await expect(runtime.drainCalls([left!.extensionId])).rejects.toMatchObject({ code: 'EXTENSION_IN_USE' })
        runtime.retainTool(left!, helper.runId)
        await Promise.all([runtime.activateTool(left!, main.runId, signal), runtime.activateTool(left!, helper.runId, signal)])
        expect(f.inventory).toHaveBeenCalledTimes(1)
        runtime.retainTool(right!, helper.runId)
        await runtime.activateTool(right!, helper.runId, signal)
        expect(f.inventory).toHaveBeenCalledTimes(2)

        const input = { agentId: 'untrusted-input' }
        await expect(runtime.invokeTool(left!, input, call(main.runId, 'same-id'))).resolves.toEqual(input)
        await expect(runtime.invokeTool(right!, input, call(helper.runId, 'same-id'))).resolves.toEqual(input)
        await expect(runtime.invokeTool(left!, input, call(main.runId, 'same-id'))).rejects.toMatchObject({ code: 'TOOL_CALL_CONFLICT' })
        expect(f.execute.mock.calls).toEqual([left!, right!].map((tool, index) => [
          { extensionId: tool.extensionId, activationId: tool.activationId, generation: tool.generation },
          { kind: 'tools', localId: 'lookup', input, callId: expect.any(String), toolCallId: 'same-id', ...(index ? helper : main) },
        ]))
      } finally { releaseMain(); releaseHelper() }
      expect(runtime.referenceBlockers(left!.extensionId)).toEqual([])
    } finally { await runtime.close() }
  })

  it('仅可见不阻塞重启，旧 Run 列表不能将调用交给新代', async () => {
    const f = createFixture()
    const { runtime } = f
    const candidate = f.makeCandidate('@example/sample')
    const main = owner('main')
    try {
      runtime.enqueue(candidate)
      await runtime.start()
      const [old] = await runtime.prepareTools(signal)
      const release = runtime.holdTools([old!], main)
      try {
        runtime.beginDrain()
        await runtime.drainCalls([candidate.package.name])
        await runtime.stopHost()
        runtime.remove(candidate.package.name)
        expect(await runtime.prepareTools(signal)).toEqual([])
        runtime.enqueue(candidate)
        runtime.cancelDrain()
        await runtime.start()
        const [next] = await runtime.prepareTools(signal)
        expect(next?.activationId).not.toBe(old?.activationId)
        expect(() => runtime.retainTool(old!, main.runId)).toThrow(expect.objectContaining({ code: 'RUN_DEPENDENCY_CHANGED' }))
        expect(() => runtime.retainTool(next!, main.runId)).toThrow(expect.objectContaining({ code: 'RUN_DEPENDENCY_CHANGED' }))
        expect(f.request).not.toHaveBeenCalled()
      } finally { release() }
    } finally { await runtime.close() }
  })

  it('Host 上报缺失时拒绝发布，从后续发现目录移除', async () => {
    const f = createFixture()
    const { runtime } = f
    f.inventory.mockReturnValue({ commands: [], tools: [] })
    const candidate = f.makeCandidate('@example/sample')
    const main = owner('main')
    try {
      runtime.enqueue(candidate)
      await runtime.start()
      const tools = await runtime.prepareTools(signal)
      const release = runtime.holdTools(tools, main)
      try {
        runtime.retainTool(tools[0]!, main.runId)
        await expect(runtime.activateTool(tools[0]!, main.runId, signal)).rejects.toMatchObject({ code: 'RUN_DEPENDENCY_CHANGED' })
        expect(runtime.inspect(candidate.package.name)).toMatchObject({ status: 'failed', diagnostic: { code: 'EXTENSION_REGISTRATION_INVALID' } })
        expect(await runtime.prepareTools(signal)).toEqual([])
        expect(f.execute).not.toHaveBeenCalled()
      } finally { release() }
    } finally { await runtime.close() }
  })

  it('保留在途反向请求归属，工具不能继承已获批的扩展业务权限；断连不重放', async () => {
    const f = createFixture()
    const { runtime } = f
    const candidate = f.makeCandidate('@example/sample')
    const main = owner('main')
    let originCallId = ''
    try {
      runtime.enqueue(candidate)
      await runtime.start()
      const tools = await runtime.prepareTools(signal)
      const tool = tools[0]!
      const release = runtime.holdTools(tools, main)
      try {
        runtime.retainTool(tool, main.runId)
        await runtime.activateTool(tool, main.runId, signal)
        f.execute.mockImplementationOnce(async (scope, input) => {
          originCallId = input.callId
          await expect(f.replyToGateway(scope, { operation: 'gateway.getStatus', args: [], originCallId })).resolves.toEqual({ ok: true })
          await expect(f.replyToGateway(scope, { operation: 'agents.create', args: [{ id: 'x' }], originCallId }))
            .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
          await expect(f.replyToGateway(scope, { operation: 'agents.previewDeletion', args: ['main'], originCallId }))
            .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
          throw Object.assign(new Error('lost IPC'), { code: 'EXTENSION_HOST_DISCONNECTED' })
        })
        await expect(runtime.invokeTool(tool, {}, call(main.runId, 'call-1'))).rejects.toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN' })
        expect(f.execute).toHaveBeenCalledTimes(1)
        expect(f.operation).toHaveBeenCalledTimes(1)
        await expect(f.replyToGateway(f.execute.mock.calls[0]![0], { operation: 'gateway.getStatus', args: [], originCallId }))
          .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      } finally { release() }
    } finally { await runtime.close() }
  })
})
