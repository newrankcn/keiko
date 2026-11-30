import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { GatewayLaunchCommand, KeikoServiceInstallation, KeikoServiceInstallTransaction, KeikoServiceUninstallOperation } from '@keiko/protocol/gateway'
import { currentDesktopBundle } from './desktop-bundle.js'
import { currentServiceBundle, serviceBundleForCommand, verifyServiceBundleDirectory, verifyServiceBundleLayout } from './service-bundle.js'
import { currentUpdateWorkerArtifact, stageUpdateWorkerArtifact, verifyUpdateWorkerArtifact } from './update-worker-artifact.js'
import { assertOwnedProgramDirectory, assertServiceInstallation, currentServiceInstallation, readServiceInstallation,
  serviceCommandPath, serviceCommandText, serviceReleaseDirectory, serviceUninstallMarker } from './service-installation.js'
import { acquireServiceOperationLock } from './service-operation-lock.js'
import { discoverGatewayService, ensureGatewayServiceReadable } from './service-manager/discovery.js'
import { GatewayServiceManager } from './service-manager/index.js'
import { GatewayRuntimeMetadataStore, isGatewayProcessAlive } from './gateway-runtime/index.js'
import { runGatewayCommand } from './gateway-command.js'
import { executeResourceCommand } from './resource-command.js'
import { assertUpdatePath, isUpdateProcessAlive, readUpdateJson, updateProcessIdentity, writeUpdateJson } from './web-update-state.js'
import { WebUpdateTask } from './web-update-task.js'
import { updateError } from './update-error.js'

const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex')
const sh = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'"
const ps = (value: string) => "'" + value.replace(/'/g, "''") + "'"

/**
 * 官方完整服务包的显式程序卸载入口；先在原终端完成必要的系统服务提权，再交给独立任务清理。
 * 返回只代表任务受理；最终结果保存在外部 operation.json，不提前声称程序已经删除。
 */
export async function runServiceBundleUninstall(argv: readonly string[]): Promise<number> {
  if (currentDesktopBundle()) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '桌面应用请通过系统应用卸载方式移除。')
  const installation = currentServiceInstallation()
  const bundle = currentServiceBundle()
  if (!installation || !bundle) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '完整程序卸载仅支持新格式官方受管服务包；npm 安装请先注销服务，再用 npm 移除。')
  let scope: 'user' | 'system' | undefined
  for (let index = 1; index < argv.length; index++) {
    if (argv[index] === '--json') continue
    if (argv[index] === '--scope' && process.platform === 'linux' && ['user', 'system'].includes(argv[index + 1]!)) {
      scope = argv[++index] as 'user' | 'system'
    } else throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '用法：keiko uninstall [--scope user|system] [--json]')
  }
  const prior = serviceUninstallMarker(installation.installDir)
  if (prior) throw updateError('KEIKO_UPDATE_BUSY', `已有卸载记录，请运行 ${resumeCommand(prior.directory)} 恢复；结果：${path.join(prior.directory, 'operation.json')}`)
  const systemTask = await WebUpdateTask.needsSystemTask()
  const caller = updateProcessIdentity(process.pid)
  if (!caller) throw updateError('KEIKO_UPDATE_STATE_INVALID', '无法核对卸载调用方身份。')
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/Keiko')
    : process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData/Local'), 'Keiko/Cache')
    : path.join(os.homedir(), '.cache/keiko')
  const task = new WebUpdateTask(path.join(base, 'service-uninstall'), crypto.randomUUID())
  for (const protectedRoot of [installation.installDir, installation.dataRoot].filter((value): value is string => Boolean(value))) {
    if (inside(protectedRoot, task.directory) || inside(task.directory, protectedRoot)) {
      throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '卸载协调目录必须与程序及业务数据根分离。')
    }
  }
  const release = acquireServiceOperationLock(installation.installDir)
  const inheritedRoot = process.env.KEIKO_SERVICE_OPERATION_ROOT
  process.env.KEIKO_SERVICE_OPERATION_ROOT = installation.installDir
  let operation: KeikoServiceUninstallOperation | undefined
  try {
    const pending = readUpdateJson(path.join(installation.installDir, 'service-operation.json')) as KeikoServiceInstallTransaction | undefined
    if (pending && pending.stage !== 'succeeded') throw updateError('KEIKO_UPDATE_BUSY', '安装或更新尚未提交，请先恢复原事务。')
    if (JSON.stringify(readServiceInstallation(installation.installDir)) !== JSON.stringify(installation)) {
      throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '安装记录已变化，请重新核对。')
    }
    validateProgramTree(installation)
    assertCommand(installation)
    assertUpdatePath(task.directory, true)
    fs.mkdirSync(task.directory, { recursive: true, mode: 0o700 })
    assertOwnedProgramDirectory(task.directory)
    const artifact = path.join(task.directory, 'artifact')
    const staged = await stageUpdateWorkerArtifact(bundle, artifact)
    const command = writeWrapper(task, artifact, staged.command)
    operation = { schemaVersion: 1, id: task.operationId, directory: task.directory, installation, caller,
      startedAt: new Date().toISOString(), stage: 'prepared', scope, files: [], directories: [] }
    save(operation)
    writeUpdateJson(path.join(installation.installDir, 'service-uninstall.json'), { schemaVersion: 1, id: operation.id, directory: operation.directory })
    operation.stage = 'unregistering'; save(operation)
    // 此步保留调用终端供 sudo 认证；卸载标记使子命令不清掉恢复所需的数据根登记。
    await unregisterService(installation, scope)
    assertNoRuntime(installation)
    validateProgramTree(installation)
    const inventory = inventoryProgram(installation.installDir)
    operation.files = inventory.files
    operation.directories = inventory.directories
    operation.stage = 'waiting'; save(operation)
    await task.startUninstall(command, systemTask)
    const result = { ok: true, accepted: true, operationId: operation.id, resultFile: path.join(task.directory, 'operation.json'),
      resume: resumeCommand(task.directory), dataRoot: installation.dataRoot ?? null }
    if (argv.includes('--json')) console.log(JSON.stringify(result))
    else console.log(`完整卸载已受理，调用进程退出后清理程序；业务数据保留。\n最终结果：${result.resultFile}\n中断恢复：${result.resume}`)
    return 0
  } catch (error) {
    if (operation) {
      if (['prepared', 'unregistering'].includes(operation.stage)) operation.stage = 'failed'
      operation.error = failure(error); save(operation)
    }
    throw error
  } finally {
    try { release() } finally {
      if (inheritedRoot === undefined) delete process.env.KEIKO_SERVICE_OPERATION_ROOT
      else process.env.KEIKO_SERVICE_OPERATION_ROOT = inheritedRoot
    }
  }
}

/** 独立副本中的卸载执行器；等待原 CLI 退出后再次核验引用，只清理固定摘要清单内的程序文件。 */
export async function runServiceUninstallWorker(directory: string): Promise<number> {
  directory = path.resolve(directory)
  assertOwnedProgramDirectory(directory)
  const operation = readOperation(directory)
  const worker = currentUpdateWorkerArtifact()
  if (!worker || path.resolve(worker.root) !== path.join(directory, 'artifact')) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '卸载协调器必须从原操作的独立运行副本执行。')
  }
  await verifyUpdateWorkerArtifact(worker, operation.installation.current.manifest.serviceVersion, { distribution: operation.installation.current.manifest })
  if (operation.stage === 'succeeded') return 0
  if (operation.coordinator && isUpdateProcessAlive(operation.coordinator)) throw updateError('KEIKO_UPDATE_BUSY', '原卸载协调器仍在运行。')
  const identity = updateProcessIdentity(process.pid)
  if (!identity) throw updateError('KEIKO_UPDATE_STATE_INVALID', '无法确定卸载协调器身份。')
  const deadline = Date.now() + 60_000
  while (isUpdateProcessAlive(operation.caller)) {
    if (Date.now() >= deadline) throw updateError('KEIKO_UPDATE_BUSY', '原 CLI 尚未退出，未删除程序。')
    await delay(500)
  }
  const installDir = operation.installation.installDir
  if (!fs.existsSync(installDir)) {
    await assertServiceRemoved(operation.installation, operation.scope)
    assertNoRuntime(operation.installation)
    await assertNoProgramReferences(installDir)
    const command = serviceCommandPath(operation.installation)
    assertCommand(operation.installation)
    if (fs.existsSync(command)) fs.unlinkSync(command)
    operation.stage = 'succeeded'; operation.error = undefined; save(operation); return 0
  }
  const release = acquireServiceOperationLock(installDir)
  let lockHeld = true
  const inheritedRoot = process.env.KEIKO_SERVICE_OPERATION_ROOT
  process.env.KEIKO_SERVICE_OPERATION_ROOT = installDir
  try {
    let marker = serviceUninstallMarker(installDir)
    if (!marker && operation.stage === 'removing') {
      // 最后一个控制文件移除后崩溃时，只允许对已删空的原清单收尾；不能接管新安装或未知文件。
      const remaining = inventoryProgram(installDir)
      if (remaining.files.length || remaining.directories.length) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '卸载门禁缺失且程序目录不为空，拒绝接管。')
      marker = { schemaVersion: 1, id: operation.id, directory }
      writeUpdateJson(path.join(installDir, 'service-uninstall.json'), marker)
    }
    if (!marker || marker.id !== operation.id || marker.directory !== directory) throw updateError('KEIKO_UPDATE_STATE_INVALID', '卸载门禁与外部记录不一致。')
    operation.coordinator = identity; save(operation)
    if (!['waiting', 'removing'].includes(operation.stage)) {
      // 前置注销未完成的恢复仍由用户终端执行，系统一次性任务不弹出不可见的提权提示。
      await unregisterService(operation.installation, operation.scope)
      assertNoRuntime(operation.installation)
      validateProgramTree(operation.installation)
      Object.assign(operation, inventoryProgram(installDir))
    }
    assertNoRuntime(operation.installation)
    await assertServiceRemoved(operation.installation, operation.scope)
    await assertNoProgramReferences(installDir)
    operation.stage = 'removing'; operation.error = undefined; save(operation)
    inventoryProgram(installDir, operation)
    const command = serviceCommandPath(operation.installation)
    assertCommand(operation.installation)
    if (!inside(installDir, command) && fs.existsSync(command)) fs.unlinkSync(command)
    for (const entry of operation.files) {
      const file = path.join(installDir, entry.path)
      if (!fs.existsSync(file)) continue
      assertUpdatePath(file)
      assertRemovalFile(file, fs.lstatSync(file), entry)
      fs.unlinkSync(file)
    }
    for (const relative of [...operation.directories].sort((a, b) => b.split('/').length - a.split('/').length)) {
      const target = path.join(installDir, relative)
      assertUpdatePath(target, true)
      if (fs.existsSync(target)) fs.rmdirSync(target)
    }
    // 最后释放门禁及锁；失败保留外部固定清单，恢复不会重新扩大删除范围。
    fs.unlinkSync(path.join(installDir, 'service-uninstall.json'))
    release(); lockHeld = false
    fs.rmdirSync(installDir)
    operation.stage = 'succeeded'; operation.error = undefined; save(operation)
    return 0
  } catch (error) {
    // 已固定清单的 waiting/removing 阶段必须保留，恢复不能扩大删除范围。
    if (['prepared', 'unregistering'].includes(operation.stage)) operation.stage = 'failed'
    operation.error = failure(error); save(operation)
    throw error
  } finally {
    try { if (lockHeld) release() } finally {
      if (inheritedRoot === undefined) delete process.env.KEIKO_SERVICE_OPERATION_ROOT
      else process.env.KEIKO_SERVICE_OPERATION_ROOT = inheritedRoot
    }
  }
}

async function assertServiceRemoved(installation: KeikoServiceInstallation, scope?: 'user' | 'system'): Promise<void> {
  if (!installation.dataRoot) return
  await ensureGatewayServiceReadable(scope, undefined, installationCli(installation))
  const found = discoverGatewayService(installation.dataRoot, { scope, explicitDataRoot: true })
  const manager = new GatewayServiceManager({ dataRoot: installation.dataRoot, linuxServiceScope: found.scope,
    launchCommand: { executable: process.execPath, args: ['gateway', 'run'] } })
  const configuration = await manager.readInstalledConfiguration()
  if (configuration && (inside(installation.installDir, configuration.launchCommand.executable) ||
    configuration.launchCommand.args.some((argument) => path.isAbsolute(argument) && inside(installation.installDir, argument)))) {
    throw updateError('GATEWAY_SERVICE_CONFLICT', '服务仍引用待卸载程序，保留程序等待核对。')
  }
}

async function unregisterService(installation: KeikoServiceInstallation, scope?: 'user' | 'system'): Promise<void> {
  if (!installation.dataRoot) return
  await ensureGatewayServiceReadable(scope, undefined, installationCli(installation))
  const found = discoverGatewayService(installation.dataRoot, { scope, explicitDataRoot: true })
  const manager = new GatewayServiceManager({ dataRoot: installation.dataRoot, linuxServiceScope: found.scope,
    launchCommand: { executable: process.execPath, args: ['gateway', 'run'] } })
  const configuration = await manager.readInstalledConfiguration()
  if (!configuration) return
  const bundle = serviceBundleForCommand(configuration.launchCommand)
  if (!bundle || path.resolve(bundle.root) !== serviceReleaseDirectory(installation.installDir, installation.current)) {
    throw updateError('GATEWAY_SERVICE_CONFLICT', '同名服务属于其他安装，拒绝注销。')
  }
  const runtime = new GatewayRuntimeMetadataStore(path.join(installation.dataRoot, 'runtime')).read()
  const cli = installationCli(installation)
  await runGatewayCommand(cli.executable, [...cli.args, 'gateway', 'uninstall',
    '--data-root', installation.dataRoot, ...(found.scope ? ['--scope', found.scope] : [])],
  found.scope === 'system' && process.platform === 'linux' && process.geteuid?.() !== 0)
  if (runtime && isGatewayProcessAlive(runtime)) throw updateError('GATEWAY_SERVICE_CONFLICT', '原服务进程尚未确认退出，保留程序。')
  if (await manager.readInstalledConfiguration()) throw updateError('GATEWAY_SERVICE_CONFLICT', '服务注册尚未解除，未清理程序。')
}

function installationCli(installation: KeikoServiceInstallation): GatewayLaunchCommand {
  const root = serviceReleaseDirectory(installation.installDir, installation.current)
  return { executable: path.join(root, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node'),
    args: [path.join(root, 'app/dist/cli.js')] }
}

function assertNoRuntime(installation: KeikoServiceInstallation): void {
  if (!installation.dataRoot) return
  const runtime = new GatewayRuntimeMetadataStore(path.join(installation.dataRoot, 'runtime')).read()
  if (runtime && isGatewayProcessAlive(runtime)) throw updateError('GATEWAY_SERVICE_CONFLICT', '数据根仍有运行实例，请先按其归属停止。')
}

/** 核对全部可见进程的绝对程序/参数引用；查询失败不按无人使用处理，也不结束未知进程。 */
async function assertNoProgramReferences(root: string): Promise<void> {
  if (process.platform === 'linux') {
    // 同账号进程即使修改了 argv/comm，仍以内核记录的真实可执行路径判断；不可查询不能当作退出。
    for (const name of fs.readdirSync('/proc').filter((name) => /^[1-9]\d*$/.test(name))) {
      const directory = path.join('/proc', name)
      try {
        if (fs.statSync(directory).uid !== process.geteuid?.()) continue
        const executable = fs.readlinkSync(path.join(directory, 'exe')).replace(/ \(deleted\)$/, '')
        if (inside(root, executable)) throw updateError('KEIKO_UPDATE_BUSY', '仍有进程使用此安装的运行时或工具，请结束对应命令后恢复卸载。')
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
  const { stdout } = process.platform === 'win32'
    ? await executeResourceCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | ForEach-Object { [Console]::WriteLine(($_.ExecutablePath + ' ' + $_.CommandLine)) }"], { maxBuffer: 8 * 1024 * 1024 })
    : await executeResourceCommand('/bin/ps', ['-ww', '-axo', 'comm=,args='], { maxBuffer: 8 * 1024 * 1024 })
  if ((process.platform === 'win32' ? stdout.toLowerCase() : stdout).includes(process.platform === 'win32' ? root.toLowerCase() : root)) {
    throw updateError('KEIKO_UPDATE_BUSY', '仍有进程引用此安装的 Node、CLI 或工具；请结束对应命令后恢复卸载。')
  }
}

function validateProgramTree(installation: KeikoServiceInstallation): void {
  const root = installation.installDir
  if (installation.dataRoot && fs.existsSync(installation.dataRoot)) {
    const data = fs.realpathSync(installation.dataRoot)
    const program = fs.realpathSync(root)
    if (inside(data, program) || inside(program, data)) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '实际业务数据与程序目录重叠，拒绝完整卸载。')
  }
  const binRelative = inside(root, installation.binDir) ? path.relative(root, installation.binDir) : undefined
  const binParts = binRelative?.split(path.sep).filter(Boolean) ?? []
  const allowed = new Set(['releases', 'service-installation.json', 'service-operation.json', 'service-uninstall.json',
    '.keiko-service-install-v1', '.service-operation.lock',
    ...(binRelative !== undefined ? [binParts[0] ?? path.basename(serviceCommandPath(installation))] : [])])
  if (fs.readdirSync(root).some((name) => !allowed.has(name))) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '程序根含未知文件，拒绝完整清理。')
  assertOwnedProgramDirectory(root)
  const releases = path.join(root, 'releases')
  assertUpdatePath(releases, true)
  for (const name of fs.readdirSync(releases)) {
    const releaseRoot = path.join(releases, name)
    const manifest = verifyServiceBundleDirectory(releaseRoot)
    verifyServiceBundleLayout(releaseRoot, manifest, false)
    const identity = name.slice(manifest.serviceVersion.length + 1, -manifest.target.length - 1)
    if (!/^[a-f0-9]{64}$/.test(identity) || name !== `${manifest.serviceVersion}-${identity}-${manifest.target}`) {
      throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '版本目录身份不明，拒绝清理。')
    }
  }
  const marker = path.join(root, '.keiko-service-install-v1')
  assertUpdatePath(marker, true)
  if (fs.readdirSync(marker).length) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '安装归属目录包含未知文件。')
  if (binRelative !== undefined) {
    for (let index = 0; index < binParts.length; index++) {
      const directory = path.join(root, ...binParts.slice(0, index + 1))
      assertUpdatePath(directory, true)
      const expected = binParts[index + 1] ?? path.basename(serviceCommandPath(installation))
      if (fs.existsSync(directory) && fs.readdirSync(directory).some((name) => name !== expected)) {
        throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '受管命令目录包含其他文件，拒绝清理。')
      }
    }
  }
}

/** 固定待删路径。中断后只核对实际剩余文件，无需依赖已经删除的包内清单。 */
function inventoryProgram(root: string, expected?: KeikoServiceUninstallOperation): Pick<KeikoServiceUninstallOperation, 'files' | 'directories'> {
  const files: KeikoServiceUninstallOperation['files'] = []
  const directories: string[] = []
  const allowedFiles = expected && new Map(expected.files.map((entry) => [entry.path, entry]))
  const allowedDirectories = expected && new Set(expected.directories)
  const visit = (relative: string) => {
    for (const name of fs.readdirSync(path.join(root, relative))) {
      const member = relative ? relative + '/' + name : name
      if (member === '.service-operation.lock' || member === 'service-uninstall.json') continue
      const file = path.join(root, member)
      const stat = fs.lstatSync(file)
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        if (allowedDirectories && !allowedDirectories.has(member)) throw unexpectedRemovalEntry(member)
        directories.push(member)
        visit(member)
      } else {
        if (!stat.isFile() || stat.isSymbolicLink()) throw unexpectedRemovalEntry(member)
        if (allowedFiles) {
          const entry = allowedFiles.get(member)
          if (!entry) throw unexpectedRemovalEntry(member)
          assertRemovalFile(file, stat, entry)
          files.push(entry)
        } else if (member.startsWith('releases/') && !member.endsWith('/keiko-service.json')) {
          files.push({ path: member, size: stat.size })
        } else files.push({ path: member, sha256: digest(fs.readFileSync(file)) })
      }
    }
  }
  visit('')
  return { files, directories }
}

function assertRemovalFile(file: string, stat: fs.Stats, entry: KeikoServiceUninstallOperation['files'][number]): void {
  if (!stat.isFile() || stat.isSymbolicLink() || (entry.sha256 === undefined ? stat.size !== entry.size
    : digest(fs.readFileSync(file)) !== entry.sha256)) throw unexpectedRemovalEntry(entry.path)
}

function unexpectedRemovalEntry(relative: string): Error {
  return updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '卸载清单外条目或文件已变化，保留待核对：' + relative)
}

function assertCommand(installation: KeikoServiceInstallation): void {
  const file = serviceCommandPath(installation)
  assertUpdatePath(file)
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== serviceCommandText(installation)) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '稳定命令已被其他程序修改，拒绝删除。')
  }
}

function writeWrapper(task: WebUpdateTask, artifact: string, command: GatewayLaunchCommand): GatewayLaunchCommand {
  const node = command.executable
  const entry = command.args[0]!
  const log = path.join(task.directory, 'update.log')
  if (process.platform === 'win32') {
    const script = path.join(task.directory, 'uninstall.ps1')
    fs.writeFileSync(script, "$ErrorActionPreference='Stop'\n& " + ps(node) + ' ' + ps(entry) + ' __uninstall-service-run ' + ps(task.directory) +
      ' *> ' + ps(log) + '\n$code=$LASTEXITCODE\nif($code -eq 0){Remove-Item -LiteralPath ' + ps(artifact) +
      ' -Recurse -Force; Get-ScheduledTask -TaskName ' + ps(task.name) +
      ' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false}\nexit $code\n', { mode: 0o600, flag: 'wx' })
    return { executable: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script] }
  }
  const script = path.join(task.directory, 'uninstall.sh')
  fs.writeFileSync(script, '#!/bin/sh\n' + [node, entry, '__uninstall-service-run', task.directory].map(sh).join(' ') +
    ' >>' + sh(log) + ' 2>&1\ncode=$?\nif [ "$code" -eq 0 ]; then\n  /bin/rm -rf -- ' + sh(artifact) + '\nfi\n' +
    (process.platform === 'darwin' ? '/bin/launchctl remove ' + sh(task.name) + '\n' : '') + 'exit "$code"\n', { mode: 0o700, flag: 'wx' })
  return { executable: '/bin/sh', args: [script] }
}

function resumeCommand(directory: string): string {
  return process.platform === 'win32' ? 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File ' + ps(path.join(directory, 'uninstall.ps1'))
    : '/bin/sh ' + sh(path.join(directory, 'uninstall.sh'))
}

function readOperation(directory: string): KeikoServiceUninstallOperation {
  const operation = readUpdateJson(path.join(directory, 'operation.json')) as KeikoServiceUninstallOperation | undefined
  const relative = (value: string) => typeof value === 'string' && value.length > 0 && !value.includes('\\') &&
    !path.isAbsolute(value) && value.split('/').every((part) => part && part !== '.' && part !== '..') &&
    value !== 'service-uninstall.json' && value.split('/')[0] !== '.service-operation.lock'
  if (!operation || operation.schemaVersion !== 1 || operation.directory !== directory || path.basename(directory) !== operation.id ||
      !/^[a-f0-9-]{36}$/.test(operation.id) || !['prepared', 'unregistering', 'waiting', 'removing', 'succeeded', 'failed'].includes(operation.stage) ||
      !Number.isFinite(Date.parse(operation.startedAt)) || operation.scope !== undefined && !['user', 'system'].includes(operation.scope) ||
      !operation.caller || !Number.isSafeInteger(operation.caller.pid) || operation.caller.pid <= 0 || !/^[a-f0-9]{64}$/.test(operation.caller.fingerprint) ||
      operation.coordinator !== undefined && (!Number.isSafeInteger(operation.coordinator.pid) || operation.coordinator.pid <= 0 || !/^[a-f0-9]{64}$/.test(operation.coordinator.fingerprint)) ||
      !Array.isArray(operation.files) || operation.files.some((entry) => !entry || !relative(entry.path) ||
        (entry.sha256 === undefined ? !entry.path.startsWith('releases/') || !Number.isSafeInteger(entry.size) || entry.size < 0
          : entry.size !== undefined || !/^[a-f0-9]{64}$/.test(entry.sha256))) ||
      !Array.isArray(operation.directories) || operation.directories.some((entry) => !relative(entry))) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '卸载恢复记录无效。')
  }
  assertServiceInstallation(operation.installation)
  if (inside(operation.installation.installDir, directory) || inside(directory, operation.installation.installDir) ||
      operation.installation.dataRoot && (inside(operation.installation.dataRoot, directory) || inside(directory, operation.installation.dataRoot))) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '卸载协调目录与受保护目录冲突。')
  }
  return operation
}

function save(operation: KeikoServiceUninstallOperation): void { writeUpdateJson(path.join(operation.directory, 'operation.json'), operation) }
function failure(error: unknown): { code: string; message: string } {
  return { code: (error as { code?: string }).code ?? 'KEIKO_UNINSTALL_FAILED', message: error instanceof Error ? error.message : String(error) }
}
function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
