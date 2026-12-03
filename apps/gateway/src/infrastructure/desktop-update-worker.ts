import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { KeikoDesktopExitRecord, KeikoDesktopInstallation, KeikoDesktopUpdateTransaction, KeikoUpdateOperation, KeikoUpdateResult } from '@keiko/protocol/gateway'
import { compareKeikoVersions, identifyKeikoDistributionSource } from '@keiko/protocol/gateway'
import { assertDesktopSignerContinuity, prepareDesktopDistribution, verifyMacDesktopApplication,
  verifyPreparedDesktopDistribution, verifyWindowsDesktopSignature } from './desktop-distribution.js'
import { verifyDesktopBundleDirectory } from './desktop-bundle.js'
import { readAuthenticatedExternal, verifyDesktopNativeOwner } from './desktop-context.js'
import { assertOwnedProgramDirectory } from './service-installation.js'
import { verifyServiceBundleDirectory } from './service-bundle.js'
import { currentUpdateWorkerArtifact } from './update-worker-artifact.js'
import { acquireServiceOperationLock } from './service-operation-lock.js'
import { assertDesktopInstallation, assertWindowsDesktopRegistration, desktopApplicationSha256, desktopInstallationStateRoot, desktopReplacementPaths,
  readDesktopUpdateTransaction, saveDesktopUpdateTransaction } from './desktop-update-state.js'
import { assertUpdatePath, isUpdateProcessAlive, readUpdateJson, reportUpdateStage, updateProcessIdentity, writeUpdateJson } from './web-update-state.js'
import { executeResourceCommand as execute } from './resource-command.js'
import { changeUpdatePreferences } from './update-preferences.js'
import { updateError } from './update-error.js'

const ps = (value: string) => "'" + value.replace(/'/g, "''") + "'"
const sh = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'"

/**
 * 在待停宿主/Job 之外执行完整应用更新；准备完成才请求退出，每个替换和启动动作先保存意图。
 * 恢复只消费原候选与原安装；候选可能打开数据后永不自动启动旧程序。
 */
export async function applyDesktopDistributionOperation(dataRoot: string, directory: string,
  operation: KeikoUpdateOperation): Promise<KeikoUpdateResult> {
  const saved = readUpdateJson(path.join(directory, 'desktop-installation.json')) as KeikoDesktopInstallation
  assertDesktopInstallation(saved)
  const runner = currentUpdateWorkerArtifact()
  const candidate = operation.candidate
  const coordinator = updateProcessIdentity(process.pid)
  if (!candidate || candidate.manifest.kind !== 'desktop' || !saved || saved.dataRoot !== dataRoot ||
      candidate.manifest.appVersion !== operation.targetVersion || candidate.source !== operation.registry ||
      candidate.channel !== operation.channel || !coordinator || saved.bundle.serviceVersion !== operation.previousGatewayVersion ||
      !runner || path.resolve(runner.root) !== path.join(directory, 'artifact') || runner.serviceVersion !== saved.bundle.serviceVersion ||
      compareKeikoVersions(candidate.manifest.appVersion!, saved.bundle.appVersion) <= 0 ||
      compareKeikoVersions(candidate.manifest.serviceVersion, saved.bundle.serviceVersion) < 0) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面操作、原安装或固定候选不一致；拒绝降级和来源接管。')
  }
  const stateRoot = desktopInstallationStateRoot(saved.applicationRoot)
  assertUpdatePath(stateRoot, true)
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 })
  assertOwnedProgramDirectory(stateRoot)
  const release = acquireServiceOperationLock(stateRoot)
  const inheritedRoot = process.env.KEIKO_SERVICE_OPERATION_ROOT
  process.env.KEIKO_SERVICE_OPERATION_ROOT = stateRoot
  const controller = new AbortController()
  const abort = () => controller.abort(updateError('KEIKO_UPDATE_INTERRUPTED', '桌面更新中断；原候选、程序及恢复事实已保留。'))
  const timeout = setTimeout(abort, 60 * 60_000)
  process.on('SIGINT', abort); process.on('SIGTERM', abort)
  let transaction: KeikoDesktopUpdateTransaction | undefined
  try {
    const file = path.join(stateRoot, 'operation.json')
    const pending = readDesktopUpdateTransaction(file)
    if (pending && pending.stage !== 'succeeded') {
      if (pending.id !== operation.id || JSON.stringify(pending.candidate) !== JSON.stringify(candidate) ||
          JSON.stringify(pending.installation) !== JSON.stringify(saved) || pending.directory !== directory ||
          isUpdateProcessAlive(pending.coordinator)) throw updateError('KEIKO_UPDATE_BUSY', '已有其他应用更新或原协调器仍在运行。')
      transaction = { ...pending, coordinator }
    } else {
      if (pending?.id === operation.id) {
        await verifyInstalledApplication(pending, controller.signal)
        await waitForCandidate(pending, controller.signal)
        return result(pending)
      }
      transaction = { version: 1, id: operation.id, directory, installation: saved, candidate, coordinator,
        startedAt: operation.startedAt, stage: 'preparing', candidateMayHaveOpenedData: false, launchRequested: false }
    }
    saveDesktopUpdateTransaction(transaction)
    // 重新读一次完整结构后才解释任何本机路径；初始页面快照也不被当作可执行授权。
    readDesktopUpdateTransaction(file)
    writeResumeWrapper(transaction, runner.entry)
    const signal = controller.signal
    const paths = desktopReplacementPaths(transaction)
    transaction.stagedApplication = paths.stagedApplication
    transaction.previousApplication = paths.previousApplication
    reportUpdateStage('checking')
    if (!transaction.candidateMayHaveOpenedData) {
      const mac = process.platform === 'darwin'
      const installed = mac && transaction.stage === 'switching' && fs.existsSync(paths.previousApplication) &&
        fs.existsSync(paths.candidateApplication) && !fs.existsSync(paths.stagedApplication)
      const relocated = installed ? paths.candidateApplication : mac && fs.existsSync(paths.stagedApplication) ? paths.stagedApplication : undefined
      let prepared: string
      if (transaction.candidateDirectory) {
        prepared = await verifyPreparedDesktopDistribution(candidate, transaction.candidateDirectory, signal, relocated)
      } else {
        if (relocated) throw updateError('KEIKO_UPDATE_STATE_INVALID', '暂存 APP 缺少原归档的恢复记录。')
        const next = await prepareDesktopDistribution(candidate, directory, signal)
        transaction.candidateDirectory = next.directory
        saveDesktopUpdateTransaction(transaction)
        prepared = next.application
      }
      reportUpdateStage('installing')
      const original = installed || mac && !fs.existsSync(saved.applicationRoot) && transaction.stage === 'switching'
        ? paths.previousApplication : saved.currentApplication
      assertOriginalApplication(saved, original)
      if (!mac && transaction.stage !== 'switching') await assertWindowsDesktopRegistration(saved.applicationRoot, saved.bundle.appVersion)
      await assertDesktopSignerContinuity(original, prepared, candidate, signal)
      if (mac && !installed) prepared = await stageMacApplication(transaction, prepared, signal)
      const preparedIdentity = mac ? directoryIdentity(prepared) : undefined
      if (['preparing', 'prepared'].includes(transaction.stage)) {
        transaction.stage = 'prepared'; transaction.error = undefined; saveDesktopUpdateTransaction(transaction)
      }
      reportUpdateStage('staging')
      if (['prepared', 'waiting_exit'].includes(transaction.stage)) {
        transaction.stage = 'waiting_exit'; transaction.error = undefined; saveDesktopUpdateTransaction(transaction)
        writeUpdateJson(path.join(dataRoot, 'runtime/desktop-update-exit.json'), { version: 1, operationId: transaction.id,
          launchId: saved.owner.launchId, manifestSha256: candidate.manifestSha256, coordinator })
      }
      await waitForOriginalExit(transaction, signal)
      await assertNoApplicationReferences(saved.applicationRoot)
      transaction.stage = 'switching'; saveDesktopUpdateTransaction(transaction)
      reportUpdateStage('restarting')
      if (mac) await switchMacApplication(transaction, prepared, preparedIdentity!, signal)
      else await installWindowsApplication(transaction, prepared, signal)
      signal.throwIfAborted()
      transaction.candidateMayHaveOpenedData = true
      transaction.stage = 'starting'; saveDesktopUpdateTransaction(transaction)
    } else {
      if (!['starting', 'committing'].includes(transaction.stage)) throw updateError('KEIKO_UPDATE_STATE_INVALID', '候选可能开库但启动阶段不一致，保留程序等待核对。')
      await verifyInstalledApplication(transaction, signal)
    }
    let existing: Awaited<ReturnType<typeof readAuthenticatedExternal>>
    try { existing = await readAuthenticatedExternal(dataRoot) } catch { /* 启动中的候选尚未发布 ready；下面继续核对物理引用。 */ }
    if (!existing) {
      if (!transaction.launchRequested || !await applicationHasReferences(paths.candidateApplication)) {
        transaction.launchRequested = true; saveDesktopUpdateTransaction(transaction)
        await launchApplication(transaction, signal)
      }
    } else assertCandidateGateway(transaction, existing)
    reportUpdateStage('verifying')
    await waitForCandidate(transaction, signal)
    transaction.stage = 'committing'; transaction.error = undefined; saveDesktopUpdateTransaction(transaction)
    const presetSource = identifyKeikoDistributionSource(candidate.source)
    changeUpdatePreferences(path.join(dataRoot, 'config/desktop-update.json'), () => ({
      version: 1,
      channel: candidate.channel,
      registry: candidate.source,
      ...(presetSource ? { source: presetSource } : {}),
      sourceType: 'oss-distribution',
    }))
    if (process.platform === 'win32') await removeApplicationStartTask(transaction)
    transaction.stage = 'succeeded'; saveDesktopUpdateTransaction(transaction)
    return result(transaction)
  } catch (error) {
    if (transaction) {
      // 若进程恰在移走旧 APP 后失败，仅恢复其原位置，不越过数据兼容边界自动运行旧程序。
      if (process.platform === 'darwin' && !transaction.candidateMayHaveOpenedData) {
        const paths = desktopReplacementPaths(transaction)
        if (!fs.existsSync(saved.applicationRoot) && fs.existsSync(paths.previousApplication)) {
          assertOriginalApplication(saved, paths.previousApplication)
          fs.renameSync(paths.previousApplication, saved.applicationRoot)
        }
      }
      transaction.error = { code: (error as { code?: string }).code ?? 'KEIKO_UPDATE_COMMAND_FAILED',
        message: transaction.candidateMayHaveOpenedData ? '候选可能已打开数据；请恢复同一应用候选，不能自动降级。' : '应用更新尚未完成；原程序及固定候选保留，请使用独立恢复入口继续。' }
      saveDesktopUpdateTransaction(transaction)
    }
    throw error
  } finally {
    clearTimeout(timeout); process.off('SIGINT', abort); process.off('SIGTERM', abort)
    try { release() } finally {
      if (inheritedRoot === undefined) delete process.env.KEIKO_SERVICE_OPERATION_ROOT
      else process.env.KEIKO_SERVICE_OPERATION_ROOT = inheritedRoot
    }
  }
}

async function stageMacApplication(transaction: KeikoDesktopUpdateTransaction, prepared: string, signal: AbortSignal): Promise<string> {
  const target = desktopReplacementPaths(transaction).stagedApplication
  assertUpdatePath(target, true)
  assertOwnedProgramDirectory(prepared)
  if (prepared === target) return target
  if (fs.existsSync(target)) throw updateError('KEIKO_UPDATE_BUSY', '候选 APP 暂存位置已占用。')
  signal.throwIfAborted()
  try { fs.renameSync(prepared, target); return target }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error }
  const temporary = target + '.copy'
  assertUpdatePath(temporary, true)
  if (fs.existsSync(temporary)) {
    assertOwnedProgramDirectory(temporary)
    await assertNoApplicationReferences(temporary)
    fs.rmSync(temporary, { recursive: true })
  }
  await fs.promises.cp(prepared, temporary, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false })
  await verifyMacDesktopApplication(temporary, transaction.candidate, transaction.directory, signal)
  fs.renameSync(temporary, target)
  return target
}

async function waitForOriginalExit(transaction: KeikoDesktopUpdateTransaction, signal: AbortSignal): Promise<void> {
  const installation = transaction.installation
  const processes = [{ name: '桌面宿主', identity: installation.owner.host },
    { name: '监管进程', identity: installation.owner.guardian }, { name: 'Gateway', identity: installation.gateway }]
  const deadline = Date.now() + 120_000
  let previous: string | undefined
  for (;;) {
    signal.throwIfAborted()
    const alive = processes.filter(({ identity }) => isUpdateProcessAlive(identity))
    const pending = alive.map(({ name, identity }) => `${name}（PID ${identity.pid}）`).join('、')
    if (pending !== previous) {
      console.error(`Keiko desktop update ${transaction.id}: ${pending ? '等待退出：' + pending : '原应用进程均已退出。'}`)
      previous = pending
    }
    if (!alive.length) break
    if (Date.now() >= deadline) throw updateError('KEIKO_UPDATE_BUSY', `等待原应用退出超时，仍在运行：${pending}。未替换程序；可在宿主重试停机后恢复同一更新。`)
    await delay(500, undefined, { signal })
  }
  const exit = readUpdateJson(path.join(installation.dataRoot, 'runtime/desktop-exit.json')) as KeikoDesktopExitRecord | undefined
  if (!exit || exit.version !== 1 || JSON.stringify(exit.owner) !== JSON.stringify(installation.owner) || !exit.graceful || exit.exitCode !== 0 ||
      !Number.isFinite(Date.parse(exit.finishedAt)) || Date.parse(exit.finishedAt) < Date.parse(transaction.startedAt)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '原 guardian 的正常进程树退出证据缺失，保留程序，不能仅凭根进程消失替换应用。')
  }
}

/** 同次操作内只复用实际完成签名校验的目录。恢复时由原归档与签名重新核验。 */
function directoryIdentity(directory: string): string {
  assertOwnedProgramDirectory(directory)
  const { dev, ino } = fs.lstatSync(directory, { bigint: true })
  return `${dev}:${ino}`
}

async function switchMacApplication(transaction: KeikoDesktopUpdateTransaction, prepared: string, identity: string, signal: AbortSignal): Promise<void> {
  const { stagedApplication, previousApplication, candidateApplication } = desktopReplacementPaths(transaction)
  await assertNoApplicationReferences(prepared)
  signal.throwIfAborted()
  if (directoryIdentity(prepared) !== identity) throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '已核验的候选 APP 目录被替换。')
  if (prepared === candidateApplication) {
    assertOriginalApplication(transaction.installation, previousApplication)
    return
  }
  if (prepared !== stagedApplication) throw updateError('KEIKO_UPDATE_STATE_INVALID', 'APP 暂存位置与操作不匹配。')
  if (fs.existsSync(candidateApplication)) {
    assertOriginalApplication(transaction.installation)
    if (fs.existsSync(previousApplication)) throw updateError('KEIKO_UPDATE_BUSY', '旧 APP 保留位置已占用，拒绝覆盖。')
    fs.renameSync(candidateApplication, previousApplication)
  } else assertOriginalApplication(transaction.installation, previousApplication)
  fs.renameSync(stagedApplication, candidateApplication)
}

async function installWindowsApplication(transaction: KeikoDesktopUpdateTransaction, installer: string, signal: AbortSignal): Promise<void> {
  const installation = transaction.installation
  assertOriginalApplication(installation)
  assertUpdatePath(desktopReplacementPaths(transaction).candidateApplication, true)
  await assertDesktopSignerContinuity(installation.currentApplication, installer, transaction.candidate, signal)
  // 外部安装根/第三个版本/冲突注册表不属于可重装的中断；必须在候选校验的 catch 之外拒绝。
  await assertWindowsDesktopRegistration(installation.applicationRoot, [installation.bundle.appVersion, transaction.candidate.manifest.appVersion!])
  try {
    await verifyInstalledApplication(transaction, signal)
    await assertWindowsDesktopRegistration(transaction.installation.applicationRoot, transaction.candidate.manifest.appVersion!)
    return
  } catch { /* 固定安装器可恢复首次执行前/执行中中断；尚未启动候选，所有应用引用已核对退出。 */ }
  await execute(installer, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-',
    '/DIR=' + transaction.installation.applicationRoot, '/LOG=' + path.join(transaction.directory, 'installer.log')],
  { signal, timeout: 20 * 60_000, maxBuffer: 65_536 })
  await assertWindowsDesktopRegistration(transaction.installation.applicationRoot, transaction.candidate.manifest.appVersion!)
  await verifyInstalledApplication(transaction, signal)
}

async function verifyInstalledApplication(transaction: KeikoDesktopUpdateTransaction, signal: AbortSignal): Promise<void> {
  const application = desktopReplacementPaths(transaction).candidateApplication
  if (process.platform === 'darwin') await verifyMacDesktopApplication(application, transaction.candidate, transaction.directory, signal)
  else {
    const bundle = verifyDesktopBundleDirectory(path.join(application, 'resources'), transaction.candidate.manifest)
    if (bundle.source !== transaction.candidate.source) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '候选应用声明了其他发行源。')
    await verifyWindowsDesktopSignature(path.join(application, 'Keiko.exe'), transaction.candidate, signal)
  }
}

async function launchApplication(transaction: KeikoDesktopUpdateTransaction, signal: AbortSignal): Promise<void> {
  const application = desktopReplacementPaths(transaction).candidateApplication
  if (process.platform === 'darwin') {
    await execute('/usr/bin/open', ['-n', '-a', application, '--args', '--data-root', transaction.installation.dataRoot], { signal })
    return
  }
  const name = 'keiko-app-start-' + transaction.id
  const executable = path.join(application, 'Keiko.exe')
  const args = '--data-root ' + windowsArgument(transaction.installation.dataRoot)
  // 独立启动任务避开更新器 Job；无触发器、不重试、不限制正常应用运行时长，健康核验后只注销定义。
  await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
    '$t=Get-ScheduledTask -TaskName ' + ps(name) + ' -ErrorAction SilentlyContinue; ' +
    'if($t){if($t.Actions.Count -ne 1 -or $t.Actions[0].Execute -ine ' + ps(executable) + ' -or $t.Actions[0].Arguments -cne ' + ps(args) +
    "){throw 'Application start task mismatch'}}else{" +
    '$a=New-ScheduledTaskAction -Execute ' + ps(executable) + ' -Argument ' + ps(args) + '; ' +
    '$p=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited; ' +
    '$s=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew; ' +
    'Register-ScheduledTask -TaskName ' + ps(name) + ' -InputObject (New-ScheduledTask -Action $a -Principal $p -Settings $s) | Out-Null}; ' +
    'Start-ScheduledTask -TaskName ' + ps(name)], { signal, timeout: 30_000 })
}

async function waitForCandidate(transaction: KeikoDesktopUpdateTransaction, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 120_000
  for (;;) {
    signal.throwIfAborted()
    let existing: Awaited<ReturnType<typeof readAuthenticatedExternal>>
    try { existing = await readAuthenticatedExternal(transaction.installation.dataRoot) } catch { /* 启动中不把暂不可鉴权视作已停止。 */ }
    if (existing) { assertCandidateGateway(transaction, existing); return }
    if (Date.now() >= deadline) throw updateError('GATEWAY_NOT_READY', '新应用尚未确认就绪；程序与数据已保留，请恢复同一候选，不自动回退。')
    await delay(1000, undefined, { signal })
  }
}

function assertCandidateGateway(transaction: KeikoDesktopUpdateTransaction, existing: NonNullable<Awaited<ReturnType<typeof readAuthenticatedExternal>>>): void {
  const gateway = existing.gateway
  const candidateApplication = desktopReplacementPaths(transaction).candidateApplication
  const service = path.join(candidateApplication, process.platform === 'darwin' ? 'Contents/Resources/service' : 'resources/service')
  if (gateway.runtimeMode !== 'desktop' || !gateway.desktopOwner || gateway.desktopOwner.appVersion !== transaction.candidate.manifest.appVersion ||
      gateway.version !== transaction.candidate.manifest.serviceVersion || gateway.executable !== path.join(service, 'app/dist/cli.js') ||
      gateway.desktopOwner.launchId === transaction.installation.owner.launchId) throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '运行中的实例不是此次固定候选应用。')
  verifyDesktopNativeOwner(gateway.desktopOwner, path.join(candidateApplication, process.platform === 'darwin' ? 'Contents/MacOS/Keiko' : 'Keiko.exe'))
}

async function removeApplicationStartTask(transaction: KeikoDesktopUpdateTransaction): Promise<void> {
  await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Get-ScheduledTask -TaskName " + ps('keiko-app-start-' + transaction.id) +
    ' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false'])
}

function assertOriginalApplication(installation: KeikoDesktopInstallation, application = installation.currentApplication): void {
  assertUpdatePath(application, true)
  if (desktopApplicationSha256(application, installation.applicationFingerprint) !== installation.applicationSha256) {
    throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '原应用文件树已被外部修改，拒绝覆盖或重新执行安装器。')
  }
  const resources = path.join(application, process.platform === 'darwin' ? 'Contents/Resources' : 'resources')
  if (JSON.stringify(readUpdateJson(path.join(resources, 'keiko-desktop.json'))) !== JSON.stringify(installation.bundle)) {
    throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '原应用已被外部替换，拒绝覆盖。')
  }
  const service = verifyServiceBundleDirectory(path.join(resources, 'service'))
  if (service.serviceVersion !== installation.bundle.serviceVersion) throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '原应用随附服务版本发生变化。')
}

async function assertNoApplicationReferences(applicationRoot: string): Promise<void> {
  if (await applicationHasReferences(applicationRoot)) throw updateError('KEIKO_UPDATE_BUSY', '此安装仍有其他宿主、运行时或工具进程引用，未替换应用。')
}

async function applicationHasReferences(applicationRoot: string): Promise<boolean> {
  const { stdout } = process.platform === 'darwin'
    ? await execute('/bin/ps', ['-ww', '-axo', 'comm='], { maxBuffer: 8 * 1024 * 1024 })
    : await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath }"], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.split(/\r?\n/).some((line) => {
    const executable = line.trim()
    const relative = path.relative(process.platform === 'win32' ? applicationRoot.toLowerCase() : applicationRoot,
      process.platform === 'win32' ? executable.toLowerCase() : executable)
    return path.isAbsolute(executable) && (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
  })
}

function result(transaction: KeikoDesktopUpdateTransaction): KeikoUpdateResult {
  return { channel: transaction.candidate.channel, registry: transaction.candidate.source,
    previousVersion: transaction.installation.bundle.appVersion, targetVersion: transaction.candidate.manifest.appVersion,
    cliVersion: null, cliUpdated: false, gateway: { installed: false, version: transaction.candidate.manifest.serviceVersion,
      running: true, runningVersion: transaction.candidate.manifest.serviceVersion,
      updated: transaction.installation.bundle.serviceVersion !== transaction.candidate.manifest.serviceVersion } }
}

function writeResumeWrapper(transaction: KeikoDesktopUpdateTransaction, entry: string): void {
  const root = path.join(transaction.directory, 'artifact')
  const node = path.join(root, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node')
  const args = [path.join(root, entry), '__desktop-update-resume', transaction.installation.dataRoot, transaction.id]
  const file = path.join(transaction.directory, process.platform === 'win32' ? 'resume.ps1' : 'resume.sh')
  const text = process.platform === 'win32'
    ? "$ErrorActionPreference='Stop'\nforeach($k in @('NODE_OPTIONS','NODE_PATH','NODE_REPL_EXTERNAL_MODULE')){Remove-Item -LiteralPath ('Env:'+ $k) -ErrorAction SilentlyContinue}\n& " + [node, ...args].map(ps).join(' ') + '\nexit $LASTEXITCODE\n'
    : '#!/bin/sh\nunset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE\nexec ' + [node, ...args].map(sh).join(' ') + '\n'
  if (fs.existsSync(file)) {
    assertUpdatePath(file)
    if (fs.readFileSync(file, 'utf8') !== text) throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面恢复包装器已被外部修改。')
    return
  }
  fs.writeFileSync(file, text, { mode: 0o700, flag: 'wx' })
}

function windowsArgument(value: string): string { return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"' }
