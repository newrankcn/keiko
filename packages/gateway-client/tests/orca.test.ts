import { afterEach, expect, it, vi } from 'vitest'
import { getGatewayHttpError } from '@keiko/protocol/gateway'
import { KeikoGatewayClient } from '../src/index.js'

const client = new KeikoGatewayClient({ baseUrl: 'https://team.example/keiko', token: 'gateway-user' })
afterEach(() => vi.restoreAllMocks())

it('选模和状态分别只读本地接口，只有显式同步才 POST；授权证明只在请求体传递', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ code: 0, msg: 'success', data: { models: [] } }))
  const { signal } = new AbortController()
  await expect(client.listOrcaModels(signal)).resolves.toEqual([])
  await client.getOrcaStatus(signal)
  await client.syncOrcaPackages()
  await client.startOrcaOAuth()
  await client.getOrcaFlow('flow/1', signal)
  await client.updateOrcaFlow('flow/1', 'complete', { proof: 'window-proof' })
  await client.updateOrcaFlow('flow/1', 'cancel', { proof: 'window-proof' })
  await client.disconnectOrca()
  expect(fetch.mock.calls.map(([url, init]) => [init?.method ?? 'GET', String(url)])).toEqual([
    ['GET', '/models'], ['GET', '/status'], ['POST', '/sync'], ['POST', '/oauth/start'], ['GET', '/oauth/flows/flow%2F1'],
    ['POST', '/oauth/flows/flow%2F1/complete'], ['POST', '/oauth/flows/flow%2F1/cancel'], ['POST', '/disconnect'],
  ].map(([method, path]) => [method, `https://team.example/keiko/v1/orca-token-plan${path}`]))
  for (const [url, init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer gateway-user')
    if (String(url).endsWith('/complete') || String(url).endsWith('/cancel')) expect(JSON.parse(String(init?.body))).toEqual({ proof: 'window-proof' })
    else expect(init?.body).toBeUndefined()
    if (init?.method !== 'POST') expect(init?.signal).toBe(signal)
  }
})

it('Orca 授权失效不触发 Gateway 重新登录或客户端重试', async () => {
  const error = getGatewayHttpError('ORCA_AUTH_REQUIRED')
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(
    { code: error.code, msg: error.message, data: null }, { status: error.status },
  ))
  await expect(client.syncOrcaPackages()).rejects.toMatchObject({ code: 'ORCA_AUTH_REQUIRED', status: 409 })
  expect(fetch).toHaveBeenCalledTimes(1)
})
