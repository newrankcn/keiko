import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewayInstalledConfiguration, GatewayRestartInput, GatewayStatusResponse, KeikoServiceInstallation } from '@keiko/protocol/gateway'
import { GatewayRestartService, runGatewayRestartWorker } from '../src/infrastructure/gateway-restart.js'
import { GatewayRuntimeMetadataStore } from '../src/infrastructure/gateway-runtime/index.js'
import * as bundle from '../src/infrastructure/service-bundle.js'
import * as installation from '../src/infrastructure/service-installation.js'
import { GatewayServiceManager, type GatewayServiceStatus } from '../src/infrastructure/service-manager/index.js'
import * as discovery from '../src/infrastructure/service-manager/discovery.js'
import type { SystemSettingsService } from '../src/infrastructure/system-settings-service.js'
import { WebUpdateService } from '../src/infrastructure/web-update-service.js'
import * as records from '../src/infrastructure/web-update-state.js'
import { WebUpdateTask } from '../src/infrastructure/web-update-task.js'

const dirs: string[] = []
const DIGEST = 'a'.repeat(64)
const workerPid = process.pid
const startedAt = '2026-12-25T00:00:00.000Z'
const nextStartedAt = '2026-12-25T00:01:00.000Z'

function tempDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-restart-test-')))
  dirs.push(dir)
  return dir
}

function fixture() {
  const dataRoot = tempDir()
  const executable = path.join(dataRoot, 'cli.js')
  const tokenFile = path.join(dataRoot, 'gateway-token')
  fs.writeFileSync(executable, '')
  fs.writeFileSync(tokenFile, 'fixture-token')
  const realpath = fs.realpathSync
  const cliModule = fileURLToPath(new URL('../src/cli.js', import.meta.url))
  vi.spyOn(fs, 'realpathSync').mockImplementation(((file, ...args) =>
    file === cliModule ? executable : Reflect.apply(realpath, fs, [file, ...args])) as typeof fs.realpathSync)
  if (process.geteuid?.() === 0) vi.spyOn(process, 'geteuid').mockReturnValue(501)
  const source = { instanceId: 'restart-example', pid: workerPid + 1, startedAt }
  const initial: GatewayStatusResponse = { ...source, state: 'ready', dataRoot, runtimeMode: 'service', executable,
    version: '1.0.0', protocolVersion: 1, host: '127.0.0.1', port: 16369, capabilities: [] }
  let current = initial
  let oldAlive = true
  const metadata = new GatewayRuntimeMetadataStore(path.join(dataRoot, 'runtime'))
  metadata.write(initial)
  const settings: GatewayInstalledConfiguration = { dataRoot, environment: 'production', host: initial.host, port: initial.port,
    gatewayTokenFile: tokenFile, launchCommand: { executable: process.execPath, args: [executable] },
    version: initial.version, running: true, definitionHash: DIGEST }
  vi.spyOn(bundle, 'currentServiceBundle').mockReturnValue(undefined)
  vi.spyOn(installation, 'currentServiceInstallation').mockReturnValue(undefined)
  vi.spyOn(discovery, 'discoverGatewayService').mockReturnValue({ dataRoot, scope: undefined, configuration: undefined })
  vi.spyOn(GatewayServiceManager.prototype, 'readInstalledConfiguration').mockResolvedValue(settings)
  const owns = vi.spyOn(GatewayServiceManager.prototype, 'assertOwnsRunningGateway').mockResolvedValue(undefined)
  const systemStatus: GatewayServiceStatus = { platform: 'linux', serviceName: 'test', definitionPath: '/test',
    installed: true, serviceRunning: true, state: 'running' }
  const restart = vi.spyOn(GatewayServiceManager.prototype, 'restart').mockImplementation(async (managed) => {
    await managed?.verify()
    return systemStatus
  })
  vi.spyOn(records, 'updateProcessIdentity').mockImplementation((pid) => ({ pid, fingerprint: DIGEST, fingerprintVersion: 2 }))
  vi.spyOn(records, 'isUpdateProcessAlive').mockImplementation(({ pid }) => pid === source.pid && oldAlive)
  const fetchStatus = vi.fn(async () => Response.json({ code: 0, msg: 'success', data: current }))
  vi.stubGlobal('fetch', fetchStatus)
  vi.spyOn(WebUpdateTask, 'needsSystemTask').mockResolvedValue(false)
  const permission = vi.spyOn(WebUpdateTask.prototype, 'assertRestartPermission').mockResolvedValue(undefined)
  const launch = vi.spyOn(WebUpdateTask.prototype, 'startRestart').mockResolvedValue(undefined)
  vi.spyOn(WebUpdateTask.prototype, 'isActive').mockResolvedValue(false)
  const exitCode = vi.spyOn(WebUpdateTask.prototype, 'completedExitCode').mockResolvedValue(undefined)
  vi.spyOn(WebUpdateTask.prototype, 'cleanup').mockResolvedValue(undefined)
  const hooks = {
    gateway: () => current, maintenanceBusy: vi.fn(() => false), assertIdle: vi.fn(async () => undefined),
    activeWork: vi.fn(async () => ({ resumableRuns: 2, waitingRuns: 1, sideEffectingTools: 1, queuedInputs: 3, blockingJobs: 0 })),
    beginDrain: vi.fn(), revertDrain: vi.fn(async () => undefined), stopWindows: vi.fn(async () => undefined), log: vi.fn(),
  }
  const service = new GatewayRestartService(dataRoot, hooks)
  const input: GatewayRestartInput = { source, restoreRevision: null, previousOperationId: null }
  const replace = (patch: Partial<GatewayStatusResponse> = {}) => {
    oldAlive = false
    current = { ...initial, pid: workerPid + 2, startedAt: nextStartedAt, ...patch }
    metadata.write(current)
    return current
  }
  return { dataRoot, initial, source, settings, input, hooks, service, replace, restart, owns, permission, launch, fetchStatus, exitCode, systemStatus }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('受管服务重启协调', () => {
  it('先落盘再启动，重复只查原操作；新进程和认证状态相符时确认成功', async () => {
    const f = fixture()
    const view = await f.service.status()
    expect(view).toMatchObject({ supported: true, confirmation: f.input, activeWork: { queuedInputs: 3 } })
    const first = await f.service.submit('one', view.confirmation!)
    expect(first.operation.state).toBe('running')
    expect(f.service.isBlocked()).toBe(true)
    expect(f.hooks.beginDrain).toHaveBeenCalledOnce()
    expect(await f.service.operation('other')).toBeNull()
    expect(f.launch).not.toHaveBeenCalled()
    expect(await f.service.submit('one', f.input)).toEqual({ operation: first.operation })
    await expect(f.service.submit('two', f.input)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_BUSY' })
    first.launch?.()
    first.launch?.()
    expect(f.launch).toHaveBeenCalledOnce()
    const command = f.launch.mock.calls[0]![0]
    expect(command.args.slice(-3)).toEqual(['__gateway-restart', f.dataRoot, first.operation.id])

    f.restart.mockImplementationOnce(async (managed) => {
      await managed?.verify()
      f.replace()
      return f.systemStatus
    })
    await expect(runGatewayRestartWorker(f.dataRoot, first.operation.id)).resolves.toBe(0)
    await expect(runGatewayRestartWorker(f.dataRoot, first.operation.id)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(f.restart).toHaveBeenCalledOnce()
    expect(f.fetchStatus).toHaveBeenLastCalledWith('http://127.0.0.1:16369/v1/gateway/status', expect.objectContaining({ redirect: 'error' }))
    expect(f.service.isBlocked()).toBe(true)
    const restored = new GatewayRestartService(f.dataRoot, f.hooks)
    expect(await restored.operation('one')).toMatchObject({ state: 'succeeded', replacement: { startedAt: nextStartedAt } })
    expect(restored.isBlocked()).toBe(false)
  })

  it('拒绝无归属、无授权、其他维护和仍未退出的删除或入站工作', async () => {
    const f = fixture()
    f.owns.mockRejectedValueOnce(new Error('same port but not service main pid'))
    expect(await f.service.status()).toMatchObject({ supported: false })
    f.permission.mockRejectedValueOnce(Object.assign(new Error('无法启动独立重启任务。'), { code: 'GATEWAY_SERVICE_PERMISSION_REQUIRED' }))
    expect(await f.service.status()).toMatchObject({ supported: false, reason: '无法启动独立重启任务。' })
    f.hooks.maintenanceBusy.mockReturnValueOnce(true)
    await expect(f.service.submit('maintenance', f.input)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_BUSY' })
    f.hooks.assertIdle.mockRejectedValueOnce(Object.assign(new Error('删除或入站未退出'), { code: 'GATEWAY_RESTART_BUSY' }))
    await expect(f.service.submit('deleting', f.input)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_BUSY' })
    expect(f.hooks.beginDrain).not.toHaveBeenCalled()
    expect(f.service.isBlocked()).toBe(false)
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.restart).not.toHaveBeenCalled()
  })

  it('不会从页面重启桌面实例；重启预留也会拒绝同时提交更新', async () => {
    const f = fixture()
    const updates = new WebUpdateService(f.dataRoot, f.initial.version, {} as SystemSettingsService, async () => undefined,
      { isRestarting: () => f.service.isReserving() })
    const submit = f.service.submit('one', f.input)
    await expect(updates.apply('upgrade', { targetVersion: '2.0.0', channel: 'stable', registry: 'https://example.test' }))
      .rejects.toMatchObject({ code: 'GATEWAY_RESTART_BUSY' })
    const { operation } = await submit
    // 单独装配桌面运行时，确认既不能提供重启入口，也不会接管原有服务。
    const desktop = new GatewayRestartService(tempDir(), { ...f.hooks, gateway: () => ({ ...f.initial, runtimeMode: 'desktop' }) })
    expect(await desktop.status()).toMatchObject({ supported: false, reason: '请退出并重新打开应用。' })
    await expect(desktop.submit('desktop', f.input)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_UNAVAILABLE' })
    expect(await f.service.operation('one')).toEqual(operation)
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.restart).not.toHaveBeenCalled()
  })

  it('完整包持有安装互斥锁直至核验新进程', async () => {
    const f = fixture()
    const installDir = tempDir()
    vi.mocked(installation.currentServiceInstallation).mockReturnValue({ installDir } as KeikoServiceInstallation)
    const lock = path.join(installDir, '.service-operation.lock')
    const first = await f.service.submit('one', f.input)
    f.restart.mockImplementationOnce(async (managed) => {
      expect(fs.existsSync(lock)).toBe(true)
      await managed?.verify()
      f.replace()
      return f.systemStatus
    })
    f.fetchStatus.mockImplementationOnce(async () => {
      expect(fs.existsSync(lock)).toBe(true)
      return Response.json({ code: 0, msg: 'success', data: f.hooks.gateway() })
    })
    await expect(runGatewayRestartWorker(f.dataRoot, first.operation.id)).resolves.toBe(0)
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('待恢复记录改变会使旧确认失效；独立任务停机前再次比较', async () => {
    const f = fixture()
    const previous = await f.service.status()
    const file = path.join(f.dataRoot, 'runtime/pending-restore.json')
    const record = { version: 1, restoreId: '11111111-1111-4111-8111-111111111111', stagedDirectory: path.join(f.dataRoot, 'pending'),
      preserveGatewayToken: true, appliedAt: startedAt }
    records.writeUpdateJson(file, record)
    await expect(f.service.submit('stale', previous.confirmation!)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_CHANGED' })
    const next = await f.service.status()
    expect(next.pendingRestore).toEqual({ full: true, preserveGatewayToken: true })
    const accepted = await f.service.submit('confirmed', next.confirmation!)
    records.writeUpdateJson(file, { ...record, preserveGatewayToken: false })
    await expect(runGatewayRestartWorker(f.dataRoot, accepted.operation.id)).resolves.toBe(1)
    expect(f.restart).not.toHaveBeenCalled()
    expect(await f.service.operation('confirmed')).toMatchObject({ state: 'failed', message: expect.stringContaining('重新确认') })
    expect(f.hooks.revertDrain).toHaveBeenCalledOnce()
    expect(f.service.isBlocked()).toBe(false)
  })

  it('不把旧进程仍在线当作成功；记录丢失后不给过期请求第二次执行的机会', async () => {
    const f = fixture()
    const first = await f.service.submit('one', f.input)
    await expect(runGatewayRestartWorker(f.dataRoot, first.operation.id)).resolves.toBe(1)
    expect(await f.service.operation('one')).toMatchObject({ state: 'failed' })
    const next = await f.service.status()
    const second = await f.service.submit('two', next.confirmation!)
    second.launch?.()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(Date.now() + 61_000))
    expect(await f.service.operation('two')).toMatchObject({ state: 'unconfirmed' })
    await expect(runGatewayRestartWorker(f.dataRoot, second.operation.id)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_CHANGED' })
    await expect(f.service.submit('one', f.input)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_CHANGED' })
    expect(f.hooks.revertDrain).toHaveBeenCalledTimes(2)
    expect(f.restart).toHaveBeenCalledOnce()
  })

  it.each(['认证失败', '服务未就绪', '任务异常退出'] as const)('%s时保留失败，不再次停启', async (failure) => {
    const f = fixture()
    const first = await f.service.submit('one', f.input)
    f.restart.mockImplementation(async () => {
      if (failure === '服务未就绪') return { ...f.systemStatus, state: 'running_not_ready' }
      f.replace()
      return f.systemStatus
    })
    if (failure === '认证失败') {
      f.fetchStatus.mockResolvedValueOnce(Response.json({ code: 50102, msg: 'invalid', data: null }, { status: 401 }))
    } else if (failure === '任务异常退出') f.exitCode.mockResolvedValueOnce(1)
    await expect(runGatewayRestartWorker(f.dataRoot, first.operation.id)).resolves.toBe(failure === '任务异常退出' ? 0 : 1)
    expect(await f.service.operation('one')).toMatchObject({ state: 'failed' })
    // 后续进程读取同一份结果，也不能把非零系统任务退出重新解释为成功。
    expect(await new GatewayRestartService(f.dataRoot, f.hooks).operation('one')).toMatchObject({ state: 'failed' })
    expect(f.restart).toHaveBeenCalledOnce()
  })
})

describe('平台服务归属', () => {
  it.each(['linux', 'darwin'] as const)('%s 不把同一份定义或数据根当作当前 PID 的证明', async (platform) => {
    const dir = tempDir()
    const definition = { pid: 1234, file: '' }
    const manager = new GatewayServiceManager({ dataRoot: dir, homeDir: dir, platform, linuxServiceScope: 'user',
      launchCommand: { executable: process.execPath, args: [path.join(dir, 'index.js')] },
      commandRunner: async () => ({ exitCode: 0, stderr: '', stdout: platform === 'linux'
        ? `MainPID=${definition.pid}\nFragmentPath=${definition.file}\nNeedDaemonReload=no\nActiveState=active\n`
        : `path = ${definition.file}\npid = ${definition.pid}\n` }),
    })
    definition.file = manager.definitionPath
    fs.mkdirSync(path.dirname(definition.file), { recursive: true })
    fs.writeFileSync(definition.file, '')
    const runtime = { pid: 1234 } as GatewayStatusResponse
    const configuration = {} as GatewayInstalledConfiguration
    await expect(manager.assertOwnsRunningGateway(runtime, configuration)).resolves.toBeUndefined()
    definition.pid = 1235
    await expect(manager.assertOwnsRunningGateway(runtime, configuration)).rejects.toMatchObject({ code: 'GATEWAY_RESTART_UNAVAILABLE' })
  })
})
