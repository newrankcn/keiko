import { afterEach, expect, it, vi } from 'vitest'
import type { GatewayRestartInput } from '@keiko/protocol/gateway'
import { KeikoGatewayClient } from '../src/index.js'

afterEach(() => vi.restoreAllMocks())

it('使用当前端点的重启 API，提交只带确认快照，查询不会重发 POST', async () => {
  const url = 'http://127.0.0.1:16369/workspace'
  const client = new KeikoGatewayClient({ baseUrl: url, token: 'test-token' })
  const source = { instanceId: 'restart-example', pid: 123, startedAt: '2026-12-25T00:00:00.000Z' }
  const confirmation: GatewayRestartInput = { source, restoreRevision: null, previousOperationId: null }
  const key = 'restart:key'
  const operation = { id: '11111111-1111-4111-8111-111111111111', source, state: 'running',
    idempotencyKey: key, startedAt: source.startedAt }
  const status = { supported: true, confirmation, operation: null }
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data: status }))
    .mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data: operation }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data: null }))
  await expect(client.getRestartStatus()).resolves.toEqual(status)
  await expect(client.restart(key, confirmation)).resolves.toEqual(operation)
  await expect(client.getRestartOperation(key)).resolves.toBeNull()
  expect(fetch.mock.calls.map(([target, options]) => [String(target), options?.method ?? 'GET', options?.cache])).toEqual([
    [`${url}/v1/system/restart`, 'GET', 'no-store'],
    [`${url}/v1/system/restart`, 'POST', 'no-store'],
    [`${url}/v1/system/restart?key=restart%3Akey`, 'GET', 'no-store'],
  ])
  const [, submission] = fetch.mock.calls[1]!
  expect(submission?.redirect).toBe('error')
  expect(new Headers(submission?.headers).get('Idempotency-Key')).toBe(key)
  expect(JSON.parse(String(submission?.body))).toEqual(confirmation)
})
