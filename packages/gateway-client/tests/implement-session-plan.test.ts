import { afterEach, expect, it, vi } from 'vitest'
import { KeikoGatewayClient } from '../src/index.js'

afterEach(() => vi.restoreAllMocks())

it('卡片实施只提交固定修订，路径与幂等键独立于正文', async () => {
  const response = { run: { runId: 'r', sessionId: 'a/b', status: 'pending' }, session: { id: 'a/b', mode: 'normal' } }
  const client = new KeikoGatewayClient({ baseUrl: 'http://127.0.0.1:16369', token: 'test-token' })
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ code: 0, msg: 'success', data: response }, { status: 202 }))
  const planId = 'plan_abcdef01-1234-4567-8abc-0123456789ab'
  const expectedRevision = 'd'.repeat(64)
  await expect(client.implementSessionPlan('a/b', planId, { expectedRevision }, 'key-once')).resolves.toEqual(response)
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, options] = fetch.mock.calls[0]!
  expect(String(url)).toBe(`http://127.0.0.1:16369/v1/sessions/a%2Fb/plans/${planId}/implement`)
  expect(options?.method).toBe('POST')
  expect(new Headers(options?.headers).get('Idempotency-Key')).toBe('key-once')
  expect(JSON.parse(String(options?.body))).toEqual({ expectedRevision })
})
