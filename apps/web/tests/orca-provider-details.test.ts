import { createElement, useEffect } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import type { OrcaFlowStart, OrcaStatus } from '@keiko/protocol/gateway'
import { OrcaProviderDetails, useOrcaProvider } from '../src/app/settings/OrcaProviderDetails.js'

const client = vi.hoisted(() => ({ getOrcaStatus: vi.fn(), syncOrcaPackages: vi.fn() }))
vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: client }))
vi.mock('../src/models/gateway/capabilities-store.js', () => ({ useGatewayCapabilities: () => ({ orcaTokenPlan: true }) }))
// Node 测试没有浏览器。保留 React 的实际渲染和 ref，只捕获 SSR 不会自动执行的挂载回调。
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>()
  return { ...react, useEffect: vi.fn(react.useEffect) }
})

const status: OrcaStatus = {
  authorization: 'authorized', authorizing: false, pendingRevocations: 0,
  syncFailed: false, syncedAt: '2026-01-01T00:00:00Z', pointsBalance: '0.0000',
  packages: [{ packageId: 'pkg00001', name: '研发', expireTime: null, unavailable: false, models: [
    { modelId: 'orca-pkg00001/vendor/x', packageName: '研发', name: 'Model X', maxOutputTokens: 8192, capabilities: [] },
  ] }],
}

beforeEach(() => {
  vi.clearAllMocks()
  client.getOrcaStatus.mockResolvedValue(status)
  client.syncOrcaPackages.mockResolvedValue(status)
})

function renderDetails(snapshot: OrcaStatus, flow?: OrcaFlowStart) {
  const refresh = vi.fn(async () => {})
  const provider: ReturnType<typeof useOrcaProvider> = {
    status: snapshot, enabled: true, label: 'Orca', flow, error: '', pending: false, refreshing: false,
    act: vi.fn(), load: vi.fn(), matches: true, refresh,
  }
  vi.mocked(useEffect).mockClear()
  const html = renderToStaticMarkup(createElement(OrcaProviderDetails, { provider }))
  const [enter] = vi.mocked(useEffect).mock.calls[0]
  enter()
  enter()
  return { html, refresh }
}

it('提供商列表只读本地摘要；进入已授权详情才刷新，重复执行同一次挂载回调不重复查额度', async () => {
  function List() { useOrcaProvider('orca'); return null }
  renderToStaticMarkup(createElement(List))
  const cleanups = vi.mocked(useEffect).mock.calls.map(([mount]) => mount())
  await Promise.resolve()
  for (const cleanup of cleanups) cleanup?.()
  expect(client.getOrcaStatus).toHaveBeenCalledTimes(1)
  expect(client.syncOrcaPackages).not.toHaveBeenCalled()
  expect(renderDetails(status).refresh).toHaveBeenCalledTimes(1)
  expect(renderDetails({ ...status, authorization: 'disconnected' }).refresh).not.toHaveBeenCalled()
  expect(renderDetails({ ...status, authorizing: true }).refresh).not.toHaveBeenCalled()
})

it('整体或部分查询失败时标明上次同步，保留旧模型与精确余额，不要求先刷新才能使用', () => {
  const { html } = renderDetails({ ...status, syncFailed: true, packages: [{ ...status.packages[0], unavailable: true }] })
  for (const label of ['上次同步', '模型刷新失败', 'Model X', '0.0000']) expect(html).toContain(label)
  expect(html).not.toMatch(/暂无套餐|刷新后再使用/)
})

it('可直接发起授权，显示可复制的用户码并优先使用带码验证页，不显示回调或证明', () => {
  const disconnected = { ...status, authorization: 'disconnected' as const }
  const verificationUri = 'https://orca.newrank.cn/oauth/device'
  const flow: OrcaFlowStart = { id: 'flow-id', status: 'waiting', expiresAt: '2026-01-01T00:10:00Z',
    proof: 'local-proof', userCode: 'WDJB-MJHT', verificationUri, verificationUriComplete: `${verificationUri}?user_code=WDJB-MJHT` }
  expect(renderDetails(disconnected).html).toContain('发起 Orca 授权')
  const { html, refresh } = renderDetails(disconnected, flow)
  expect(html).toContain(`href="${flow.verificationUriComplete}"`)
  expect(html).toContain('复制用户码')
  expect(html).not.toMatch(/回调地址|local-proof|flow-id/)
  expect(refresh).not.toHaveBeenCalled()
  expect(renderDetails(disconnected, { ...flow, verificationUriComplete: undefined }).html).toContain(`href="${verificationUri}"`)
})
