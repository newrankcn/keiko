import { describe, expect, it, vi } from 'vitest'
import { EXTENSION_API_VERSION, type ExtensionModule, type ExtensionToolCallContext,
  type ExtensionToolDeclaration, type HostExtensionContext, type JsonObject } from '@keiko/protocol/extension/host'
import { ExtensionInstance } from '../src/extension-instance.js'

const tool: ExtensionToolDeclaration = {
  id: 'lookup', description: 'Look up a value', effect: 'read',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
}
const failUnexpected = (): never => { throw new Error('not used') }

function createInstance(activationId = 'act_1', runtime: 'host' | 'client' = 'host') {
  const api = `^${EXTENSION_API_VERSION}`
  return new ExtensionInstance({
    runtime, extension: { name: '@example/sample', version: '1.0.0', api, activationId },
    manifest: { manifestVersion: 1, api, contributes: runtime === 'host' ? { tools: [tool] } : undefined },
    approvedPermissions: [], configuration: {}, extensionDirectory: '/unused', dataDirectory: '/unused',
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined },
    ui: { registerView: failUnexpected, registerAction: failUnexpected },
    operations: { invoke: failUnexpected, watchRun: failUnexpected, watchInputs: failUnexpected },
    call: failUnexpected,
  })
}

function activate(instance: ExtensionInstance, callback: (ctx: HostExtensionContext) => void | Promise<void>) {
  const module: ExtensionModule = { activate: (ctx) => {
    if (ctx.runtime !== 'host') throw new Error('expected Host context')
    return callback(ctx)
  } }
  return instance.activate(module, (run) => run())
}

const callContext = { callId: 'call_1', agentId: 'main', sessionId: 'sess_1', runId: 'run_1', toolCallId: 'tool_1' }

describe('ExtensionInstance 的模型工具注册与执行', () => {
  it('目录不含函数，回调与上下文只属于本次激活；局部命令同名互不影响', async () => {
    const a = createInstance()
    const b = createInstance('act_2')
    const execute = vi.fn((input: JsonObject, call: ExtensionToolCallContext) => ({ value: input.value!, sessionId: call.sessionId }))
    const release = vi.fn()
    try {
      await activate(a, (ctx) => {
        ctx.subscriptions.push(ctx.tools.register({ ...tool, execute }), { dispose: release })
        ctx.commands.register(tool.id, () => 'command')
        expect(ctx.tools).not.toHaveProperty('execute')
      })
      await activate(b, (ctx) => { ctx.tools.register({ id: tool.id, execute: () => 'other instance' }) })
      expect(a.inventory()).toEqual({ commands: [{ id: tool.id }], tools: [{ extensionId: '@example/sample', toolId: tool.id,
        name: 'ext/%40example%2Fsample/lookup', version: '1.0.0', description: tool.description, effect: tool.effect, parameters: tool.parameters }] })
      const call = { ...callContext, signal: new AbortController().signal }
      expect(() => a.invokeTool(tool.id, { value: 42 }, call)).toThrow(expect.objectContaining({ code: 'TOOL_ARGUMENT_INVALID' }))
      expect(execute).not.toHaveBeenCalled()
      await expect(a.invoke(tool.id, null, call)).resolves.toBe('command')
      await expect(a.invokeTool(tool.id, { value: 'one' }, call)).resolves.toEqual({ value: 'one', sessionId: call.sessionId })
      await expect(b.invokeTool(tool.id, { value: 'two' }, { ...call, sessionId: 'sess_2' })).resolves.toBe('other instance')
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledWith({ value: 'one' }, { ...callContext, signal: expect.any(AbortSignal) })
    } finally { await Promise.all([a.close(), b.close()]) }
    expect(release).toHaveBeenCalledTimes(1)
    expect(() => a.inventory()).toThrow(expect.objectContaining({ code: 'EXTENSION_ACTIVATION_STALE' }))
  })

  it.each(['missing', 'duplicate', 'undeclared', 'mismatched'] as const)('错误注册使激活整体失败并清理：%s', async (kind) => {
    const instance = createInstance()
    const disposed = vi.fn()
    await expect(activate(instance, (ctx) => {
      ctx.subscriptions.push({ dispose: disposed })
      if (kind === 'missing') return
      if (kind === 'duplicate') ctx.tools.register({ id: tool.id, execute: () => null })
      // 即使扩展捕获注册异常并完成合法注册，宿主也不得发布已被污染的目录。
      expect(() => ctx.tools.register({ id: kind === 'undeclared' ? 'other' : tool.id,
        ...(kind === 'mismatched' ? { effect: 'write' as const } : {}), execute: () => null,
      })).toThrow(expect.objectContaining({ code: 'EXTENSION_REGISTRATION_INVALID' }))
      if (kind !== 'duplicate') ctx.tools.register({ id: tool.id, execute: () => null })
    })).rejects.toMatchObject({ code: 'EXTENSION_REGISTRATION_INVALID' })
    expect(disposed).toHaveBeenCalledTimes(1)
  })

  it.each(['request', 'instance'] as const)('请求取消或实例退场都取消已开始的回调：%s', async (source) => {
    const instance = createInstance()
    const request = new AbortController()
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => { notifyStarted = resolve })
    try {
      await activate(instance, (ctx) => { ctx.tools.register({ id: tool.id, execute: (_input, { signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ cancelled: signal.aborted }), { once: true })
        notifyStarted()
      }) }) })
      const pending = instance.invokeTool(tool.id, { value: 'wait' }, { ...callContext, signal: request.signal })
      await started
      if (source === 'request') request.abort('test')
      else void instance.close()
      await expect(pending).resolves.toEqual({ cancelled: true })
    } finally { await instance.close() }
  })

  it('Client 门面不提供模型工具', async () => {
    const client = createInstance('act_client', 'client')
    try { expect(client.context).not.toHaveProperty('tools') }
    finally { await client.close() }
  })
})
