import { afterEach, expect, it, vi } from 'vitest'
import type { SessionDiagnosticPage } from '@keiko/protocol/gateway'
import { KeikoGatewayClient } from '../src/index.js'

const exportedAt = '2026-01-01T00:00:00.000Z'
const page = {
  version: 1, exportedAt, gatewayVersion: '0.2.22', activeRunId: 'run-3', nextCursor: null, runs: [],
  session: { id: 'session-1', title: '仓库 {"测试"}', agentId: 'main', projectId: null, status: 'active',
    mode: 'normal', createdAt: exportedAt, workDirectory: null, configuredWorkingDirectory: '/workspace/repo',
    permissionMode: null, effectivePermissionMode: 'full', modelId: 'provider/model' },
} satisfies SessionDiagnosticPage

function run(id: string): SessionDiagnosticPage['runs'][number] {
  return { run: { id, status: 'failed', modelTurns: 1, createdAt: exportedAt, updatedAt: exportedAt,
    errorReason: 'TOOL_EXECUTION_FAILED' }, origin: 'local', messages: [], reasoning: [], tools: [] }
}

function reply(data: SessionDiagnosticPage): Response {
  return Response.json({ code: 0, msg: 'success', data })
}

const gateway = new KeikoGatewayClient({ baseUrl: 'http://127.0.0.1:16369/workbench', token: 'test-token' })
afterEach(() => vi.restoreAllMocks())

it('按历史游标读取同一会话并合成从旧到新的 JSON', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(reply({ ...page, nextCursor: 'opaque+cursor', runs: [run('run-3')] }))
    .mockResolvedValueOnce(reply({ ...page, activeRunId: null, runs: [run('run-1'), run('run-2')] }))
  const { signal } = new AbortController()
  const blob = await gateway.downloadSessionDiagnostics(page.session.id, signal)
  expect(blob.type).toBe('application/json')
  expect(JSON.parse(await blob.text())).toEqual({ version: 1, exportedAt, gatewayVersion: page.gatewayVersion,
    activeRunId: 'run-3', session: page.session, runs: [run('run-1'), run('run-2'), run('run-3')] })
  expect(fetch).toHaveBeenCalledTimes(2)
  for (const [index, [address, request]] of fetch.mock.calls.entries()) {
    const url = new URL(String(address))
    expect(url.pathname).toBe('/workbench/v1/sessions/session-1/diagnostics')
    expect(url.searchParams.get('before')).toBe(index === 0 ? null : 'opaque+cursor')
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer test-token')
    expect(request?.signal).toBe(signal)
  }
})

it('空会话下载有效 JSON，续页失败拒绝返回不完整文件', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(reply({ ...page, activeRunId: null }))
    .mockResolvedValueOnce(reply({ ...page, nextCursor: 'cursor', runs: [run('run-3')] }))
    .mockRejectedValueOnce(new Error('连接中断'))
  const blob = await gateway.downloadSessionDiagnostics(page.session.id)
  expect(JSON.parse(await blob.text())).toMatchObject({ activeRunId: null, runs: [] })
  await expect(gateway.downloadSessionDiagnostics(page.session.id)).rejects.toThrow('连接中断')
})
