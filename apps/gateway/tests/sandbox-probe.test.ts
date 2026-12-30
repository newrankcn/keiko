import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { buildLinuxReadOnlySystemMounts, SandboxCapabilityService } from '../src/infrastructure/sandbox/capability-service.js'
import { prepareSandboxRuntime } from '../src/infrastructure/sandbox/runtime-directory.js'

/** 仅替代 bwrap 可执行文件，保留真实探针的管道、错误分类、日志和能力摘要处理。 */
function probeFixture(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-probe-'))
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bwrapPath = path.join(dir, 'bwrap.cjs')
  fs.writeFileSync(bwrapPath, `#!${process.execPath}\nconst fs = require('node:fs')\n${body}\n`, { mode: 0o700 })
  const log = vi.fn()
  const service = new SandboxCapabilityService(
    { bwrapPath, pythonPath: process.execPath },
    { platform: 'linux', arch: 'x64', logger: { log } },
  )
  return { service, log }
}

describe.skipIf(process.platform === 'win32')('Linux 沙盒探针失败诊断', () => {
  it.each([
    ['bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.', 'SANDBOX_USERNS_RESTRICTED', 'userns'],
    ['bwrap: setting up uid map: Permission denied', 'SANDBOX_USERNS_RESTRICTED', 'userns'],
    ['bwrap: Unknown option --seccomp', 'SANDBOX_BWRAP_UNSUPPORTED', 'bwrap'],
    ['bwrap: prctl(PR_SET_SECCOMP): Operation not permitted', 'SANDBOX_SECCOMP_UNSUPPORTED', 'seccomp'],
    ['bwrap: Failed to bind mount: Permission denied', 'SANDBOX_PROBE_FAILED', 'bwrap'],
    ['bwrap: Failed to bind mount /opt/userns/bin: Permission denied', 'SANDBOX_PROBE_FAILED', 'bwrap'],
    ['bwrap: execvp "/opt/custom seccomp/python3": Operation not permitted', 'SANDBOX_PROBE_FAILED', 'bwrap'],
    ['bwrap: warning: userns unavailable\nbwrap: prctl(PR_SET_SECCOMP): Permission denied', 'SANDBOX_SECCOMP_UNSUPPORTED', 'seccomp'],
    ['Operation not permitted', 'SANDBOX_PROBE_FAILED', 'probe'],
  ])('按失败阶段分类：%s', async (stderr, reasonCode, stage) => {
    const { service, log } = probeFixture(`fs.writeSync(2, ${JSON.stringify(stderr)}); process.exitCode = 1`)
    expect(await service.initialize()).toMatchObject({ available: false, status: 'probe_failed', reasonCode })
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'Sandbox', expect.stringContaining(reasonCode),
      expect.objectContaining({ stage, exitCode: 1 }))
  })

  it('Python EPERM 不误报 userns，启动及手动重检各记录一次脱敏诊断，客户端不收到 stderr', async () => {
    const stderr = 'Traceback (most recent call last):\n  File "/home/private user/probe.py", line 1\n'
      + 'PermissionError: [Errno 1] Operation not permitted token=private-token\n' + 'x'.repeat(5000)
    const { service, log } = probeFixture(`fs.writeSync(2, ${JSON.stringify(stderr)}); process.exitCode = 1`)
    const initial = await service.initialize()
    const [retry, concurrent] = await Promise.all([service.reprobe(), service.reprobe()])
    for (const summary of [initial, retry, concurrent, service.getSummary()]) {
      expect(summary).toMatchObject({ available: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: expect.stringContaining('Python') })
      expect(summary).not.toHaveProperty('diagnostic')
      expect(JSON.stringify(summary)).not.toMatch(/private|PermissionError|stderr|userns/i)
    }
    expect(log).toHaveBeenCalledTimes(2)
    for (const [, , , detail] of log.mock.calls) {
      expect(detail).toMatchObject({ stage: 'python', exitCode: 1, stderr: expect.stringContaining('PermissionError') })
      expect(detail.stderr).not.toMatch(/private|\/home|[\r\n]/)
      expect(detail.stderr.length).toBeLessThanOrEqual(1024)
    }
  })

  it.each([
    [{ net_isolated: false }, 'network', 'SANDBOX_PROBE_FAILED'],
    [{ seccomp_netlink: false }, 'seccomp', 'SANDBOX_SECCOMP_UNSUPPORTED'],
  ] as const)('拒绝未通过的隔离检查：%j', async (overrides, stage, reasonCode) => {
    const checks = { seccomp_setsid: true, seccomp_netlink: true, net_isolated: true, root_isolated: true, rlimit_ok: true, ...overrides }
    const { service, log } = probeFixture(`
      fs.writeSync(3, JSON.stringify({ 'child-pid': process.pid }))
      fs.writeSync(1, 'PROBE_READY:{"checks":')
      setTimeout(() => fs.writeSync(1, JSON.stringify(${JSON.stringify(checks)}) + '}\\n'), 20)
    `)
    expect(await service.initialize()).toMatchObject({ available: false, reasonCode })
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'Sandbox', expect.any(String), expect.objectContaining({ stage }))
  })
})

describe.skipIf(process.platform !== 'linux')('沙盒自检与实际运行目录', () => {
  it.each([false, true])('初始化新目录和遗留 0500 父目录（遗留：%s）', (legacy) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-runtime-'))
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
    const directory = path.join(root, 'sandbox')
    if (legacy) fs.mkdirSync(directory, { mode: 0o500 })

    const result = prepareSandboxRuntime(root)
    expect(result.emptyCwd).toBe(path.join(directory, 'empty-cwd'))
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700)
    expect(fs.statSync(result.emptyCwd).mode & 0o777).toBe(0o500)
    expect(fs.readdirSync(result.emptyCwd)).toEqual([])
    expect(fs.statSync(result.workerScript).mode & 0o777).toBe(0o444)
    const inode = fs.statSync(result.workerScript).ino
    expect(prepareSandboxRuntime(root)).toEqual(result)
    expect(fs.statSync(result.workerScript).ino).toBe(inode)
  })

  it('目录是符号链接时自检失败且不修改其目标，排除目录异常后可在线重检', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-runtime-'))
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
    const target = path.join(root, 'unrelated')
    const directory = path.join(root, 'sandbox')
    fs.mkdirSync(target, { mode: 0o500 })
    fs.symlinkSync(target, directory)
    const log = vi.fn()
    const service = new SandboxCapabilityService(undefined, { platform: 'linux', arch: 'x64', logger: { log },
      probeRunner: async () => ({ ok: true }) })
    service.installRuntimeCheck(() => prepareSandboxRuntime(root))
    expect(await service.initialize()).toMatchObject({ available: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: expect.stringContaining('重新自检') })
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'Sandbox', expect.stringContaining('工作目录'), expect.objectContaining({ stage: 'runtime-directory' }))
    expect(fs.statSync(target).mode & 0o777).toBe(0o500)
    expect(fs.readdirSync(target)).toEqual([])
    fs.unlinkSync(directory)
    expect(await service.reprobe()).toMatchObject({ available: true, status: 'available' })
  })
})

it.skipIf(process.platform !== 'linux' || process.arch !== 'x64')('真实 bwrap 禁用 NETLINK 后仍可验证仅有回环接口并完成自检', async ({ skip }) => {
  const bwrapPath = '/usr/bin/bwrap'
  const pythonPath = '/usr/bin/python3'
  // 仅按独立的基础隔离命令判断宿主是否支持测试，绝不根据被测探针返回的错误跳过。
  const baseline = spawnSync(bwrapPath, [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    ...buildLinuxReadOnlySystemMounts(pythonPath), '--dev', '/dev', '--proc', '/proc',
    '--size', '16777216', '--tmpfs', '/tmp', '--chdir', '/tmp', '--', pythonPath, '-I', '-c', 'pass',
  ], { timeout: 3000, killSignal: 'SIGKILL' })
  if (baseline.status !== 0) return skip('当前宿主不支持基础 bwrap + Python 隔离命令')

  const service = new SandboxCapabilityService({ bwrapPath, pythonPath })
  const summary = await service.initialize()
  expect(summary, summary.message).toMatchObject({
    available: true, status: 'available', runtime: { pythonVersion: expect.stringMatching(/^3\./) },
  })
})
