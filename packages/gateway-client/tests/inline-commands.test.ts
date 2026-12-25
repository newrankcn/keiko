import { afterEach, expect, it, vi } from 'vitest'
import { KeikoGatewayClient } from '../src/index.js'

const client = new KeikoGatewayClient({ baseUrl: 'http://127.0.0.1:16369', token: 'test-token' })
afterEach(() => vi.restoreAllMocks())

it('直接发送与排队使用相同原文和位置，编辑区分显式清除与省略', async () => {
  const inputs = { sessionId: 's', activeRunId: null, revision: 1, pausedReason: null, inputs: [] }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ code: 0, msg: 'success',
    data: { run: { runId: 'r', sessionId: 's' }, inputRef: '1', queue: inputs } }))
  const input = '  排查 /plan登录 /skill:a\n  日志  '
  const commandSpans = [{ start: 5, end: 10 }, { start: 13, end: 21 }]
  await client.startRun('s', input, 'direct', undefined, undefined, commandSpans)
  await client.submitSessionInput('s', { input, commandSpans }, 'queued')
  await client.editRun('r', input, 'edit', undefined, undefined, [])
  await client.editSessionInput('s', '1', { revision: 1, input, commandSpans })
  await client.startRun('s', input, 'legacy')
  const bodies = fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
  expect(bodies).toEqual([{ input, commandSpans }, { input, commandSpans }, { input, commandSpans: [] },
    { revision: 1, input, commandSpans }, { input }])
})
