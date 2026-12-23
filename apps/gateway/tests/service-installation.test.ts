import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KeikoDistributionTarget, KeikoServiceBundleManifest, KeikoServiceInstallation, KeikoServiceInstallTransaction } from '@keiko/protocol/gateway'
import * as serviceBundle from '../src/infrastructure/service-bundle.js'
import {
  assertOwnedCommandDirectory,
  assertOwnedProgramDirectory,
  prepareServiceCommandDirectory,
  serviceCommandPath,
  serviceReleaseDirectory,
  switchServiceCommand,
} from '../src/infrastructure/service-installation.js'
import {
  applyServiceDistribution,
  parseInspectServiceResponse,
  runServiceInspect,
  snapshotServiceForCandidate,
} from '../src/infrastructure/service-install-transaction.js'
import { updateError } from '../src/infrastructure/update-error.js'
import type { SystemSettingsService } from '../src/infrastructure/system-settings-service.js'
import { WebUpdateService } from '../src/infrastructure/web-update-service.js'
import { writeUpdateJson } from '../src/infrastructure/web-update-state.js'

const DIGEST = 'a'.repeat(64)
const CURRENT_TARGET = `${process.platform}-${process.arch}` as KeikoDistributionTarget

function createInstallationRecord(installDir: string, binDir: string): KeikoServiceInstallation {
  const version = '0.3.0-alpha.3'
  const archiveExtension = CURRENT_TARGET.startsWith('win32-') ? 'zip' : 'tar.gz'
  return {
    schemaVersion: 1,
    managedBy: 'keiko-service-install-v1',
    sourceType: 'oss-distribution',
    installDir,
    binDir,
    installedAt: '2026-12-13T00:00:00.000Z',
    runtimeVerified: false,
    current: {
      source: 'https://niop-github-obj.newrank.cn/keiko/releases/',
      channel: 'alpha',
      manifestPath: `${CURRENT_TARGET}/${version}/manifest.json`,
      manifestSha256: DIGEST,
      manifest: {
        schemaVersion: 1,
        kind: 'service',
        serviceVersion: version,
        target: CURRENT_TARGET,
        sourceSha256: DIGEST,
        businessSha256: DIGEST,
        dependencySnapshotSha256: DIGEST,
        controlProtocol: { minimum: 1, maximum: 1 },
        node: { version: '24.21.0', archiveSha256: DIGEST },
        ripgrep: { version: '15.1.0', archiveSha256: DIGEST },
        artifacts: [
          {
            path: `${CURRENT_TARGET}/${version}/keiko-${version}-${CURRENT_TARGET}.${archiveExtension}`,
            sha256: DIGEST,
            size: 1024,
            purpose: ['install', 'update'],
          },
        ],
        signing: { status: 'unsigned' },
        licenses: 'Apache-2.0',
      },
    },
  }
}

describe('service installation directory ownership and permissions', () => {
  const tempDirs: string[] = []

  function createTempDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-service-install-')))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('每个 Gateway 仅定位一次服务包，写入时仍实时识别候选提交和卸载标记', () => {
    const root = createTempDir()
    const installDir = path.join(root, 'service')
    const next = createInstallationRecord(installDir, path.join(root, 'bin'))
    const locate = vi.spyOn(serviceBundle, 'currentServiceBundle').mockReturnValue({
      root: serviceReleaseDirectory(installDir, next.current) + path.sep,
      manifest: {} as KeikoServiceBundleManifest,
    })
    const create = () => new WebUpdateService(path.join(root, 'data'), next.current.manifest.serviceVersion,
      {} as SystemSettingsService, async () => undefined)
    const updates = create()
    expect(updates.isBlocked()).toBe(false)
    const operation = path.join(installDir, 'service-operation.json')
    const id = '11111111-1111-4111-8111-111111111111'
    const transaction: KeikoServiceInstallTransaction = {
      schemaVersion: 1, id, installDir, startedAt: next.installedAt, stage: 'committing', candidate: next.current, next,
      registerService: false, coordinator: { pid: 1, fingerprint: DIGEST }, candidateMayHaveOpenedData: true,
    }
    writeUpdateJson(operation, transaction)
    expect(updates.isBlocked()).toBe(true)
    writeUpdateJson(operation, { ...transaction, stage: 'succeeded' })
    expect(updates.isBlocked()).toBe(false)

    const directory = path.join(root, id)
    fs.mkdirSync(directory, { mode: 0o700 })
    const marker = path.join(installDir, 'service-uninstall.json')
    writeUpdateJson(marker, { schemaVersion: 1, id, directory })
    expect(updates.isBlocked()).toBe(true)
    writeUpdateJson(marker, { schemaVersion: 1, id, directory: installDir })
    expect(() => updates.isBlocked()).toThrow(/卸载恢复引用无效/)
    expect(locate).toHaveBeenCalledOnce()

    locate.mockReturnValue(undefined)
    const unpackaged = create()
    expect(unpackaged.isBlocked()).toBe(false)
    writeUpdateJson(path.join(root, 'data/runtime/desktop-update.json'), { version: 0 })
    expect(() => unpackaged.isBlocked()).toThrow(/桌面更新索引无效/)
    expect(locate).toHaveBeenCalledTimes(2)
  })

  it('rejects non-directory paths with directory-specific error messages', () => {
    const root = createTempDir()
    const file = path.join(root, 'not-a-dir')
    fs.writeFileSync(file, 'placeholder')

    expect(() => assertOwnedProgramDirectory(file)).toThrow(/更新路径必须位于真实目录|程序目录/)
    expect(() => assertOwnedCommandDirectory(file)).toThrow(/更新路径必须位于真实目录|命令目录/)
  })

  it('keeps strict 0o022 checks for programDir while allowing 0775 group-writable binDir on POSIX', () => {
    if (process.platform === 'win32') return

    const root = createTempDir()
    const programDir = path.join(root, 'keiko-service')
    const binDir = path.join(root, 'local-bin')
    fs.mkdirSync(programDir, { mode: 0o700 })
    fs.mkdirSync(binDir, { mode: 0o700 })

    // 程序目录严格禁止 g+w（0775）与 o+w（0777），并在报错中明确指出路径和修复方式。
    fs.chmodSync(programDir, 0o775)
    expect(() => assertOwnedProgramDirectory(programDir)).toThrow(
      new RegExp(`程序目录（${escapeRegExp(programDir)}）权限为 0775.*chmod go-w`),
    )
    fs.chmodSync(programDir, 0o700)
    expect(() => assertOwnedProgramDirectory(programDir)).not.toThrow()

    // 公共命令目录放行 Ubuntu/UPG 默认的 0775（g+w），仍拒绝 0777（o+w）。
    fs.chmodSync(binDir, 0o775)
    expect(() => assertOwnedCommandDirectory(binDir)).not.toThrow()
    expect(() => prepareServiceCommandDirectory(binDir)).not.toThrow()

    const record = createInstallationRecord(programDir, binDir)
    expect(() => switchServiceCommand(record)).not.toThrow()
    expect(fs.existsSync(serviceCommandPath(record))).toBe(true)

    fs.chmodSync(binDir, 0o777)
    expect(() => assertOwnedCommandDirectory(binDir)).toThrow(
      new RegExp(`命令目录（${escapeRegExp(binDir)}）权限为 0777.*chmod o-w`),
    )
  })

  it('allows non-existent binDir in prepareServiceCommandDirectory without creating it', () => {
    const root = createTempDir()
    const pendingBinDir = path.join(root, 'future-bin')

    expect(() => prepareServiceCommandDirectory(pendingBinDir)).not.toThrow()
    expect(fs.existsSync(pendingBinDir)).toBe(false)
  })

  it('fails fast before creating installDir when binDir is world-writable on POSIX', async () => {
    if (process.platform === 'win32') return

    const root = createTempDir()
    const installDir = path.join(root, 'keiko-service')
    const binDir = path.join(root, 'world-writable-bin')
    fs.mkdirSync(binDir, { mode: 0o700 })
    fs.chmodSync(binDir, 0o777)

    const record = createInstallationRecord(installDir, binDir)
    await expect(
      applyServiceDistribution(record.current, { installDir, binDir }),
    ).rejects.toThrow(/命令目录.*权限为 0777.*chmod o-w/)
    expect(fs.existsSync(installDir)).toBe(false)
  })
})

describe('cross-version service inspection delegation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function createServiceSnapshot(dataRoot: string): NonNullable<KeikoServiceInstallTransaction['service']> {
    return {
      dataRoot,
      environment: 'production',
      host: '127.0.0.1',
      port: 16369,
      gatewayTokenFile: path.join(dataRoot, 'config', 'gateway-token'),
      launchCommand: {
        executable: path.resolve(dataRoot, '..', 'bundle', 'runtime', 'bin', 'node'),
        args: [path.resolve(dataRoot, '..', 'bundle', 'app', 'dist', 'cli.js'), 'gateway', 'run'],
      },
      version: '0.4.0',
      running: true,
      definitionHash: DIGEST,
      enabled: true,
      ...(process.platform === 'linux' ? { scope: 'user' as const } : {}),
    }
  }

  it('validates __inspect-service JSON response shape and dataRoot ownership', () => {
    const dataRoot = path.resolve(os.tmpdir(), 'keiko-inspect-data')
    const snapshot = createServiceSnapshot(dataRoot)

    expect(parseInspectServiceResponse(JSON.stringify({ ok: true, service: snapshot }), dataRoot)).toEqual(snapshot)
    expect(parseInspectServiceResponse(JSON.stringify({ ok: true, service: null }), dataRoot)).toBeUndefined()
    expect(() => parseInspectServiceResponse('not-json', dataRoot)).toThrow(/不是有效 JSON/)
    expect(() => parseInspectServiceResponse(JSON.stringify({ ok: false, service: snapshot }), dataRoot)).toThrow(/快照无效/)
    expect(() => parseInspectServiceResponse(
      JSON.stringify({ ok: true, service: { ...snapshot, dataRoot: path.resolve(os.tmpdir(), 'other-data') } }),
      dataRoot,
    )).toThrow(/数据根不匹配/)
    expect(() => parseInspectServiceResponse(
      JSON.stringify({ ok: true, service: { ...snapshot, definitionHash: 'not-a-sha256' } }),
      dataRoot,
    )).toThrow(/字段不完整/)
  })

  it('delegates post-switch verification to candidate bundle and only falls back when __inspect-service is unsupported', async () => {
    const dataRoot = path.resolve(os.tmpdir(), 'keiko-post-switch-data')
    const candidateRoot = path.resolve(os.tmpdir(), 'keiko-candidate-bundle')
    const candidateSnapshot = createServiceSnapshot(dataRoot)
    const localSnapshot = { ...candidateSnapshot, version: '0.3.4-alpha.1' }

    const readLocal = vi.fn(async () => {
      throw updateError('GATEWAY_SERVICE_INVALID', 'Custom systemd directives cannot be preserved automatically')
    })
    const readWithCandidate = vi.fn(async () => candidateSnapshot)

    await expect(
      snapshotServiceForCandidate(dataRoot, 'user', candidateRoot, undefined, true, { readLocal, readWithCandidate }),
    ).resolves.toEqual(candidateSnapshot)
    expect(readWithCandidate).toHaveBeenCalledOnce()
    expect(readLocal).not.toHaveBeenCalled()

    // 候选包不支持 __inspect-service 时才回退本地解析。
    const legacyCandidate = vi.fn(async () => {
      throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', 'Usage: keiko gateway <prepare|install|start|stop|restart|status|uninstall|run>')
    })
    const workingLocal = vi.fn(async () => localSnapshot)
    await expect(
      snapshotServiceForCandidate(dataRoot, 'user', candidateRoot, undefined, true, {
        readLocal: workingLocal,
        readWithCandidate: legacyCandidate,
      }),
    ).resolves.toEqual(localSnapshot)
    expect(workingLocal).toHaveBeenCalledOnce()

    // 候选包返回真实配置错误时直接上抛，不静默回退。
    const invalidCandidate = vi.fn(async () => {
      throw updateError('GATEWAY_SERVICE_INVALID', 'Custom systemd directives cannot be preserved automatically')
    })
    const fallbackLocal = vi.fn(async () => localSnapshot)
    await expect(
      snapshotServiceForCandidate(dataRoot, 'user', candidateRoot, undefined, true, {
        readLocal: fallbackLocal,
        readWithCandidate: invalidCandidate,
      }),
    ).rejects.toThrow(/Custom systemd directives/)
    expect(fallbackLocal).not.toHaveBeenCalled()
  })

  it('falls back to candidate inspection during recovery/rollback only when local parsing hits GATEWAY_SERVICE_INVALID', async () => {
    const dataRoot = path.resolve(os.tmpdir(), 'keiko-recovery-data')
    const candidateRoot = path.resolve(os.tmpdir(), 'keiko-candidate-bundle')
    const candidateSnapshot = createServiceSnapshot(dataRoot)

    const localInvalid = vi.fn(async () => {
      throw updateError('GATEWAY_SERVICE_INVALID', 'Custom systemd directives cannot be preserved automatically')
    })
    const readWithCandidate = vi.fn(async () => candidateSnapshot)
    await expect(
      snapshotServiceForCandidate(dataRoot, 'user', candidateRoot, undefined, false, {
        readLocal: localInvalid,
        readWithCandidate,
      }),
    ).resolves.toEqual(candidateSnapshot)
    expect(localInvalid).toHaveBeenCalledOnce()
    expect(readWithCandidate).toHaveBeenCalledOnce()

    // 候选包无 __inspect-service 时保留本地原始错误。
    const legacyCandidate = vi.fn(async () => {
      throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', 'Usage: keiko gateway <prepare|install|start|stop|restart|status|uninstall|run>')
    })
    await expect(
      snapshotServiceForCandidate(dataRoot, 'user', candidateRoot, undefined, false, {
        readLocal: localInvalid,
        readWithCandidate: legacyCandidate,
      }),
    ).rejects.toThrow(/Custom systemd directives/)

    // 非 GATEWAY_SERVICE_INVALID 错误（如归属冲突）直接上抛，不委派候选包。
    const localConflict = vi.fn(async () => {
      throw updateError('GATEWAY_SERVICE_CONFLICT', 'Gateway service uses another data directory')
    })
    const unusedCandidate = vi.fn(async () => candidateSnapshot)
    await expect(
      snapshotServiceForCandidate(dataRoot, 'user', candidateRoot, undefined, false, {
        readLocal: localConflict,
        readWithCandidate: unusedCandidate,
      }),
    ).rejects.toThrow(/another data directory/)
    expect(unusedCandidate).not.toHaveBeenCalled()
  })

  it('validates __inspect-service CLI arguments strictly', async () => {
    await expect(
      runServiceInspect(['__inspect-service', '--data-root', 'relative/path', '--json']),
    ).rejects.toMatchObject({ code: 'KEIKO_CLI_INVALID_ARGUMENTS' })
    await expect(
      runServiceInspect(['__inspect-service', '--data-root', path.resolve(os.tmpdir(), 'data')]),
    ).rejects.toMatchObject({ code: 'KEIKO_CLI_INVALID_ARGUMENTS' })
    await expect(
      runServiceInspect(['__inspect-service', '--data-root', path.resolve(os.tmpdir(), 'data'), '--unknown', '1', '--json']),
    ).rejects.toMatchObject({ code: 'KEIKO_CLI_INVALID_ARGUMENTS' })
  })
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
