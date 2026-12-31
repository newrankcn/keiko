import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { isOrcaModelId, type OrcaModelPort, type OrcaRuntimeModel } from '@keiko/protocol'
import { PiModelCatalog } from '../src/model-catalog.js'
import { withOrcaModels } from '../src/orca-models.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })
const context = { messages: [{ role: 'user' as const, content: 'hello', timestamp: Date.now() }] }
const content = [{ type: 'output_text', text: 'ok', annotations: [] }]
const item = { id: 'msg_1', type: 'message', role: 'assistant', content }
const streams = {
  'openai-responses': [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r1', output: [item], status: 'completed', usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } },
  ],
  'openai-chat-completions': [
    { id: 'c1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
  ],
  'anthropic-messages': [
    { type: 'message_start', message: { id: 'm1', role: 'assistant', usage: { input_tokens: 2, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ],
  'google-generative-ai': [
    { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } },
  ],
}
const apis = Object.keys(streams) as (keyof typeof streams)[]
const sse = (items: unknown[]) => new Response(items.map((event) => {
  const type = (event as { type?: string }).type
  return `${type ? `event: ${type}\n` : ''}data: ${JSON.stringify(event)}\n\n`
}).join(''), {
  headers: { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'req_1' },
})
async function setup(api: OrcaRuntimeModel['api'], thinkingLevels: OrcaRuntimeModel['thinkingLevels'] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'keiko-orca-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const reasoning = thinkingLevels.some((level) => level !== 'off')
  const upstreamId = reasoning && api === 'google-generative-ai' ? 'gemini-3.1-pro-preview' : 'model-x'
  const id = `orca-pkg00001/${upstreamId}`
  const selected: OrcaRuntimeModel = { api, generation: 'a'.repeat(32), name: 'Model X', packageName: '研发', modelId: id, baseUrl: 'https://example.invalid/v1',
    capabilities: reasoning ? ['tools', 'reasoning'] : ['tools'], thinkingLevels, maxOutputTokens: 8192,
    thinkingMode: api === 'anthropic-messages' && reasoning ? 'adaptive' : undefined }
  const invoke = vi.fn<OrcaModelPort['invoke']>(async () => sse(streams[api]))
  const lookup = vi.fn<OrcaModelPort['lookup']>(() => selected)
  const resolver = withOrcaModels(new PiModelCatalog(dir, () => []), dir, { owns: isOrcaModelId, lookup, invoke })
  const { model, runtime, modelConfigFingerprint } = await resolver.resolve(id)
  cleanup.push(() => runtime.dispose())
  return { model, runtime, invoke, resolver, lookup, selected, modelConfigFingerprint }
}

describe('Orca 原生流', () => {
  it('换号只改变运行配置指纹，不改变 Pi 提供商和实际模型 ID', async () => {
    const { model, resolver, lookup, selected, modelConfigFingerprint } = await setup('openai-responses')
    expect(model).toMatchObject({ provider: 'orca-pkg00001', id: 'model-x' })
    expect(resolver.getModelConfigFingerprint(selected.modelId)).toBe(modelConfigFingerprint)
    lookup.mockReturnValue({ ...selected, generation: 'b'.repeat(32) })
    const next = resolver.getModelConfigFingerprint(selected.modelId)
    expect(next).toBeDefined()
    expect(next).not.toBe(modelConfigFingerprint)
  })
  it('同名自定义模型沿用原解析器、指纹和能力，不读取套餐目录', async () => {
    const id = 'orca-pkg00001/a/b'
    const base = new PiModelCatalog(tmpdir(), () => [{
      id: 'orca-pkg00001', name: '自定义', api: 'openai-completions', baseUrl: 'https://example.invalid/v1',
      models: [{ modelId: id, providerModelId: 'a/b', name: 'a/b', reasoning: false, input: ['text', 'image'], maxTokens: 1024 }],
    }])
    const port = { owns: () => false, lookup: vi.fn(), invoke: vi.fn() }
    const resolver = withOrcaModels(base, tmpdir(), port)
    expect(resolver.isOrcaModel?.(id)).toBe(false)
    expect(resolver.supportsImageInput(id)).toBe(true)
    expect(resolver.getModelConfigFingerprint(id)).toBe(base.getModelConfigFingerprint(id))
    expect(port.lookup).not.toHaveBeenCalled()
  })
  it.each(apis)('%s 通过选定传输发送原生请求，透传用量和核账 ID', async (api) => {
    const { model, runtime, invoke } = await setup(api)
    const onResponse = vi.fn()
    const reply = await runtime.completeSimple(model, context, { onResponse })
    expect(invoke).toHaveBeenCalledTimes(1)
    const request = JSON.parse(invoke.mock.calls[0][1])
    if (api === 'google-generative-ai') expect(request.contents).toHaveLength(1)
    else {
      expect(request).toMatchObject({ model: 'model-x', stream: true })
      expect(request[api === 'openai-responses' ? 'input' : 'messages']).toHaveLength(1)
    }
    expect(onResponse.mock.calls[0][0].headers).toEqual({ 'x-request-id': 'req_1' })
    expect(reply).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'ok' }], usage: { input: 2, output: 1 } })
  })
  it.each([
    ['openai-responses', { reasoning: { effort: 'max' } }, { reasoning: { effort: 'none' } }],
    ['openai-chat-completions', { reasoning_effort: 'max' }, { reasoning_effort: 'none' }],
    ['anthropic-messages', { thinking: { type: 'adaptive' }, output_config: { effort: 'max' } }, { thinking: { type: 'disabled' } }],
    ['google-generative-ai', { generationConfig: { thinkingConfig: { thinkingLevel: 'MAX' } } }, { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }],
  ] as const)('%s 只支持套餐声明的档位，原生请求区分最高档和关闭', async (api, highest, off) => {
    const levels = ['off', 'high', 'max'] as const
    const { model, resolver, runtime, invoke, selected } = await setup(api, [...levels])
    expect(getSupportedThinkingLevels(model)).toEqual(levels)
    expect(resolver.getDefaultThinkingLevel?.(selected.modelId)).toBe('off')
    await runtime.completeSimple(model, context, { reasoning: 'max' })
    await runtime.completeSimple(model, context)
    expect(invoke).toHaveBeenCalledTimes(2)
    const [maxPayload, offPayload] = invoke.mock.calls.map(([, body]) => JSON.parse(body))
    expect(maxPayload).toMatchObject(highest)
    expect(offPayload).toMatchObject(off)
    if (api === 'openai-responses') expect(maxPayload.reasoning).not.toHaveProperty('summary')
  })
  it.each(apis)('%s 不重试限流，不泄露上游异常', async (api) => {
    const { model, runtime, invoke } = await setup(api)
    invoke.mockRejectedValue(Object.assign(new Error('private'), { code: 'ORCA_RATE_LIMITED' }))
    const reply = await runtime.completeSimple(model, context)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(reply.errorMessage).toContain('ORCA_RATE_LIMITED')
    expect(JSON.stringify(reply)).not.toContain('private')
  })
  it.each(apis)('%s 取消信号传递到实际传输，不重放请求', async (api) => {
    const { model, runtime, invoke } = await setup(api)
    const controller = new AbortController()
    invoke.mockImplementationOnce(async (_model, _body, signal) => {
      controller.abort()
      signal.throwIfAborted()
      return sse([])
    })
    const reply = await runtime.completeSimple(model, context, { signal: controller.signal })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke.mock.calls[0][2].aborted).toBe(true)
    expect(reply.stopReason).toBe('aborted')
  })
  it('拒绝断流及未闭合的工具参数', async () => {
    const { model, runtime, invoke } = await setup('openai-chat-completions')
    for (const finish_reason of [null, 'tool_calls']) {
      invoke.mockImplementationOnce(async () => sse([{ id: 'c', choices: [{ index: 0, finish_reason,
        delta: { tool_calls: [{ index: 0, id: 'tool', type: 'function', function: { name: 'read', arguments: '{"path":' } }] } }] }]))
      const reply = await runtime.completeSimple(model, context)
      expect(reply.stopReason).toBe('error')
      expect(reply.content).toEqual([])
    }
    expect(invoke).toHaveBeenCalledTimes(2)
  })
})
