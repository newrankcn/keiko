import { GatewayConnectionError } from '@keiko/gateway-client'
import type { GatewayRestartInput, GatewayRestartOperation, GatewayStatusResponse } from '@keiko/protocol/gateway'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gatewayClient } from '../src/models/gateway/api.js'
import { forgetGatewayRestart, getGatewayRestartWarnings, getPendingGatewayRestart,
  submitGatewayRestart, waitForGatewayRestart } from '../src/models/gateway/system-restart.js'

vi.mock('../src/models/gateway/api.js', () => ({
  gatewayClient: { restart: vi.fn(), getRestartOperation: vi.fn(), status: vi.fn() },
  getGatewayAddress: () => 'http://127.0.0.1:16369',
  getGatewayInstanceId: () => 'keiko-example',
  isGatewayAuthenticationError: (failure: { code?: string }) => failure?.code === 'GATEWAY_AUTH_INVALID',
  isGatewayPermissionError: (failure: { status?: number }) => failure?.status === 403,
}))

const source = { instanceId: 'keiko-example', pid: 101, startedAt: '2026-12-25T00:00:00.000Z' }
const replacement = { ...source, pid: 102, startedAt: '2026-12-25T00:01:00.000Z' }
const input: GatewayRestartInput = { source, restoreRevision: null, previousOperationId: null }
const running = (key: string): GatewayRestartOperation => ({ id: 'restart-1', idempotencyKey: key, state: 'running',
  startedAt: '2026-12-25T00:00:30.000Z', source })
const success = (key: string): GatewayRestartOperation => ({ ...running(key), state: 'succeeded', replacement })
const status = (identity = replacement) => ({ ...identity, state: 'ready' }) as GatewayStatusResponse
const submit = vi.mocked(gatewayClient.restart)
const read = vi.mocked(gatewayClient.getRestartOperation)
const readGateway = vi.mocked(gatewayClient.status)

beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks() })
afterEach(() => {
  const watch = getPendingGatewayRestart()
  if (watch) forgetGatewayRestart(watch)
  vi.useRealTimers()
})

describe('设置中重启后的重连', () => {
  it('提交应答丢失只查原操作，旧进程仍就绪时不显示已重启', async () => {
    submit.mockRejectedValueOnce(new TypeError('disconnected'))
    read.mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new GatewayConnectionError('starting', 'GATEWAY_NOT_READY', 503))
      .mockImplementationOnce(async (key) => running(key))
      .mockImplementation(async (key) => success(key))
    readGateway.mockResolvedValueOnce(status(source)).mockResolvedValue(status())
    const watch = submitGatewayRestart(input)
    expect(submitGatewayRestart(input)).toBe(watch)
    const finished = vi.fn()
    const result = waitForGatewayRestart(watch, new AbortController().signal).then(finished)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(readGateway).toHaveBeenCalledOnce()
    expect(finished).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5_000)
    await result
    expect(finished).toHaveBeenCalledWith({ state: 'succeeded' })
    expect(read.mock.calls.every(([key]) => key === watch.key)).toBe(true)
    expect(submit).toHaveBeenCalledOnce()
  })

  it('限时内查不到操作时提示核对连接；手动查看结果也不会再提交', async () => {
    submit.mockRejectedValueOnce(new TypeError('disconnected'))
    read.mockResolvedValue(null)
    const watch = submitGatewayRestart(input)
    const result = waitForGatewayRestart(watch, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(91_000)
    await expect(result).resolves.toMatchObject({ state: 'unconfirmed', recheck: true, message: expect.stringContaining('keiko gateway status') })
    read.mockResolvedValueOnce(success(watch.key))
    readGateway.mockResolvedValue(status())
    await expect(waitForGatewayRestart(watch, new AbortController().signal)).resolves.toEqual({ state: 'succeeded' })
    expect(submit).toHaveBeenCalledOnce()
  })

  it('服务恢复但旧凭据无效时要求重新登录，不把认证错误当作重启失败', async () => {
    submit.mockImplementation(async (key) => running(key))
    read.mockRejectedValueOnce(new GatewayConnectionError('expired', 'GATEWAY_AUTH_INVALID', 401))
    await expect(waitForGatewayRestart(submitGatewayRestart(input), new AbortController().signal)).resolves.toEqual({
      state: 'authentication', message: '请重新登录后查看重启结果。', recheck: true,
    })
    expect(submit).toHaveBeenCalledOnce()
  })

  it('平常不补充解释，只对在途任务和全量恢复提示实际影响', () => {
    expect(getGatewayRestartWarnings({})).toEqual([])
    expect(getGatewayRestartWarnings({ pendingRestore: { full: false, preserveGatewayToken: true } })).toEqual(['重启会应用待恢复的备份。'])
    const warnings = getGatewayRestartWarnings({ pendingRestore: { full: true, preserveGatewayToken: false },
      activeWork: { queuedInputs: 1, resumableRuns: 0, waitingRuns: 0, sideEffectingTools: 0, blockingJobs: 0 } })
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('可能中断')
    expect(warnings[1]).toContain('覆盖当前数据')
  })
})
