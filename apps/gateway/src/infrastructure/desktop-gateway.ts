import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { getGatewayBaseUrl, isKeikoDesktopOwner } from '@keiko/protocol/gateway'
import type { KeikoDesktopCommand, KeikoDesktopEvent, KeikoDesktopOwner } from '@keiko/protocol/gateway'
import { currentDesktopBundle } from './desktop-bundle.js'
import { GatewayLifecycle } from './gateway-lifecycle.js'
import { GatewayCredentialStore, GATEWAY_TOKEN_FILE_NAME } from './gateway-credentials.js'
import { resolveStoragePaths } from './storage-path.js'
import { SettingsManager } from './settings-manager.js'
import { updateProcessIdentity, isUpdateProcessAlive } from './web-update-state.js'
import { redactSensitiveText } from './file-logger.js'
import { verifyDesktopNativeOwner } from './desktop-context.js'
import { assertDesktopUpdateStartupAllowed } from './desktop-update-state.js'
import { desktopUpdateExitRequest } from './desktop-update-control.js'

/**
 * 原生 guardian 的私有 Gateway 子进程入口；stdin/stdout 是继承管道，业务日志只到 stderr。
 * 停机、启动期取消和父进程失联复用 GatewayLifecycle，失败保留保护句柄和管道以允许重试。
 * 必须随完整桌面包启动，禁止将此入口注册为系统服务或无宿主后台运行。
 */
export async function runDesktopGateway(): Promise<number> {
  const bundle = currentDesktopBundle()
  if (!bundle || !['darwin', 'win32'].includes(process.platform) || process.stdin.isTTY || process.stdout.isTTY) {
    throw new Error('桌面 Gateway 必须由完整应用通过私有继承管道启动。')
  }
  const lifecycle = new GatewayLifecycle()
  const originalLog = console.log
  console.log = (...args: unknown[]) => console.error(...args)
  let owner: KeikoDesktopOwner | undefined
  let desktopDataRoot: string | undefined
  let deliveredUpdateRequest: string | undefined
  let updateRequestFailureReported = false
  let credential: GatewayCredentialStore | undefined
  let ready = false
  let requested = false
  let connected = true
  let exitCode = 0
  let stopping: Promise<void> | undefined
  let complete!: (code: number) => void
  const completion = new Promise<number>((resolve) => { complete = resolve })
  const protection = setInterval(() => undefined, 2_147_483_647)
  const emit = async (event: KeikoDesktopEvent): Promise<void> => {
    if (!connected || process.stdout.destroyed) return
    await new Promise<void>((resolve) => {
      try { process.stdout.write(JSON.stringify(event) + '\n', () => resolve()) }
      catch { connected = false; resolve() }
    })
  }
  const failure = async (stage: 'handshake' | 'starting' | 'stopping' | 'credential', error: unknown, requestId?: string) => {
    const message = redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 2000)
    await emit({ version: 1, type: 'failure', launchId: owner?.launchId, requestId, stage,
      code: (error as { code?: string })?.code ?? 'GATEWAY_SERVICE_COMMAND_FAILED', message })
    console.error(`Keiko desktop: ${stage}: ${message}`)
  }
  const finish = async (requestId?: string) => {
    await emit({ version: 1, type: 'stopped', launchId: owner?.launchId ?? '', requestId, exitCode })
    clearInterval(protection)
    clearInterval(watchdog)
    clearTimeout(handshakeTimeout)
    clearTimeout(startupTimeout)
    process.off('SIGINT', signalStop)
    process.off('SIGTERM', signalStop)
    process.stdin.off('data', data)
    process.stdin.off('end', lost)
    process.stdin.off('error', lost)
    process.stdout.off('error', lost)
    process.stdin.destroy()
    console.log = originalLog
    complete(exitCode)
  }
  const shutdown = (requestId?: string): Promise<void> => {
    requested = true
    ready = false
    clearTimeout(handshakeTimeout)
    clearTimeout(startupTimeout)
    return stopping ??= lifecycle.stop().then(() => finish(requestId)).catch(async (error: unknown) => {
      stopping = undefined
      await failure('stopping', error, requestId)
    })
  }
  const signalStop = () => { void shutdown() }
  const lost = () => { connected = false; void shutdown() }
  const invalid = (error: unknown) => { exitCode = 1; void failure('handshake', error).then(() => shutdown()) }
  const start = async (command: Extract<KeikoDesktopCommand, { type: 'start' }>) => {
    if (!isKeikoDesktopOwner(command.owner) || command.owner.appVersion !== bundle.appVersion ||
        command.owner.guardian.pid !== process.ppid || !isUpdateProcessAlive(command.owner.guardian) ||
        !isUpdateProcessAlive(command.owner.host) || !path.isAbsolute(command.dataRoot) || /[\u0000-\u001f\u007f]/.test(command.dataRoot)) {
      throw new Error('桌面握手的运行包、父进程身份或数据根无效。')
    }
    if (requested) return
    verifyDesktopNativeOwner(command.owner)
    owner = command.owner
    clearTimeout(handshakeTimeout)
    // GUI 宿主已整理 PATH/代理；这里额外固定 cwd 与应用专用启动值，避免继承终端覆盖。
    process.chdir(os.homedir())
    for (const key of ['NODE_OPTIONS', 'KEIKO_ENV', 'DB_PATH', 'HOST', 'PORT', 'KEIKO_GATEWAY_TOKEN', 'KEIKO_GATEWAY_TOKEN_FILE']) delete process.env[key]
    process.env.KEIKO_ENV = 'production'
    const paths = resolveStoragePaths({ dataRoot: command.dataRoot, env: 'production' })
    const settings = new SettingsManager(paths.settingsFilePath).loadSettings({ createIfMissing: false })
    if (settings.gateway?.bind === '0.0.0.0') throw new Error('桌面模式只允许回环监听；请修改 gateway.bind 或改用服务模式。')
    const existing = canonicalDataRoot(paths.dataRoot)
    assertDesktopUpdateStartupAllowed(existing, bundle)
    desktopDataRoot = existing
    credential = new GatewayCredentialStore(path.join(existing, 'config', GATEWAY_TOKEN_FILE_NAME))
    const token = credential.read() ?? credential.ensure()
    const result = await lifecycle.start({ env: 'production', dataRoot: existing, gatewayToken: token,
      gatewayTokenFile: credential.filePath, desktopOwner: owner, host: '127.0.0.1' })
    if (requested) return
    const gateway = result.app.getGatewayStatus()
    const identity = updateProcessIdentity(process.pid)
    if (!identity || !['127.0.0.1', '::1', 'localhost'].includes(gateway.host)) throw new Error('桌面 Gateway 就绪身份或监听地址异常。')
    clearTimeout(startupTimeout)
    ready = true
    await emit({ version: 1, type: 'ready', launchId: owner.launchId, gateway, process: identity, url: getGatewayBaseUrl(gateway) })
  }
  let started = false
  let input = ''
  const decoder = new StringDecoder('utf8')
  const data = (chunk: Buffer) => {
    input += decoder.write(chunk)
    if (Buffer.byteLength(input) > 65_536) { invalid(new Error('桌面控制帧超过大小上限。')); return }
    let newline: number
    while ((newline = input.indexOf('\n')) !== -1) {
      const line = input.slice(0, newline)
      input = input.slice(newline + 1)
      try {
        const command = JSON.parse(line) as KeikoDesktopCommand
        if (!command || command.version !== 1) throw new Error('桌面控制协议版本无效。')
        if (command.type === 'start') {
          if (started || requested) throw new Error('桌面控制通道不能重复启动 Gateway。')
          started = true
          void start(command).catch(async (error: unknown) => { exitCode = 1; await failure('starting', error); await shutdown() })
        } else {
          if (!owner || command.launchId !== owner.launchId || typeof command.requestId !== 'string' ||
              !/^[A-Za-z0-9_-]{1,128}$/.test(command.requestId)) throw new Error('桌面控制命令身份无效。')
          if (command.type === 'stop') void shutdown(command.requestId)
          else if (command.type === 'credential' && ready && !requested) {
            try {
              const token = credential?.read()
              if (!token) throw new Error('Gateway 凭据尚不可用。')
              void emit({ version: 1, type: 'credential', launchId: owner.launchId, requestId: command.requestId, token })
            } catch (error) { void failure('credential', error, command.requestId) }
          } else throw new Error('当前状态不接受该桌面控制命令。')
        }
      } catch (error) { invalid(error); return }
    }
  }
  const handshakeTimeout = setTimeout(() => invalid(new Error('桌面控制握手超时。')), 15_000)
  const startupTimeout = setTimeout(() => { exitCode = 1; void failure('starting', new Error('桌面 Gateway 启动超时。')).then(() => shutdown()) }, 120_000)
  const watchdog = setInterval(() => {
    if (!owner || requested) return
    try {
      if (!isUpdateProcessAlive(owner.guardian) || !isUpdateProcessAlive(owner.host)) { lost(); return }
    } catch { lost(); return }
    try {
      if (ready && desktopDataRoot) {
        const update = desktopUpdateExitRequest(desktopDataRoot, owner)
        const key = update ? update.operationId + ':' + update.coordinator.fingerprint : undefined
        if (update && key !== deliveredUpdateRequest) {
          deliveredUpdateRequest = key
          void emit({ version: 1, type: 'update-exit', launchId: owner.launchId, operationId: update.operationId })
        }
      }
    }
    catch {
      if (!updateRequestFailureReported) console.error('Keiko desktop: 更新退出请求无法核验，原应用保持运行；请检查更新诊断。')
      updateRequestFailureReported = true
    }
  }, 2000)
  process.on('SIGINT', signalStop)
  process.on('SIGTERM', signalStop)
  process.stdin.on('data', data)
  process.stdin.on('end', lost)
  process.stdin.on('error', lost)
  process.stdout.on('error', lost)
  return completion
}

/** 对不存在的末级目录也按真实父目录规范化；宿主据同一路径建立单实例归属。 */
function canonicalDataRoot(value: string): string {
  const missing: string[] = []
  let current = path.resolve(value)
  while (!fs.existsSync(current)) {
    missing.unshift(path.basename(current))
    const parent = path.dirname(current)
    if (parent === current) throw new Error('桌面数据根没有可核验的真实父目录。')
    current = parent
  }
  return path.join(fs.realpathSync(current), ...missing)
}
