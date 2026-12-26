import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { getGatewayBaseUrl } from '@keiko/protocol/gateway'
import type { KeikoDesktopCommand, KeikoDesktopEvent } from '@keiko/protocol/gateway'
import { GatewayLifecycle } from './gateway-lifecycle.js'
import { GatewayCredentialStore, GATEWAY_TOKEN_FILE_NAME } from './gateway-credentials.js'
import { resolveStoragePaths } from './storage-path.js'
import { SettingsManager } from './settings-manager.js'
import { redactSensitiveText } from './file-logger.js'

/**
 * Electron 桌面主进程的私有 Gateway 子进程入口；stdin/stdout 承载 JSON 行控制协议，业务日志统一输出至 stderr。
 * 停机、启动期取消与父进程崩溃（stdin EOF）共用 GatewayLifecycle 优雅收口，失败保留进程以允许显式重试。
 */
export async function runDesktopGateway(): Promise<number> {
  if (process.stdin.isTTY || process.stdout.isTTY) {
    throw new Error('桌面 Gateway 必须由 Keiko Desktop 通过私有 stdio 管道启动。')
  }

  const lifecycle = new GatewayLifecycle()
  const originalLog = console.log
  console.log = (...args: unknown[]) => console.error(...args)

  let started = false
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

  const failure = async (
    stage: 'handshake' | 'starting' | 'stopping',
    error: unknown,
    requestId?: string,
  ) => {
    const message = redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 2000)
    await emit({
      version: 1,
      type: 'failure',
      requestId,
      stage,
      code: (error as { code?: string })?.code ?? 'GATEWAY_SERVICE_COMMAND_FAILED',
      message,
    })
    console.error(`Keiko desktop gateway (${stage}): ${message}`)
  }

  const finish = async (requestId?: string) => {
    await emit({ version: 1, type: 'stopped', requestId, exitCode })
    clearInterval(protection)
    clearTimeout(handshakeTimeout)
    clearTimeout(startupTimeout)
    process.off('SIGINT', signalStop)
    process.off('SIGTERM', signalStop)
    process.stdin.off('data', onData)
    process.stdin.off('end', onLost)
    process.stdin.off('close', onLost)
    process.stdin.off('error', onLost)
    process.stdout.off('error', onLost)
    process.stdin.destroy()
    console.log = originalLog
    complete(exitCode)
  }

  const shutdown = (requestId?: string): Promise<void> => {
    requested = true
    clearTimeout(handshakeTimeout)
    clearTimeout(startupTimeout)
    return stopping ??= lifecycle.stop().then(() => finish(requestId)).catch(async (error: unknown) => {
      stopping = undefined
      await failure('stopping', error, requestId)
    })
  }

  const signalStop = () => { void shutdown() }
  const onLost = () => { connected = false; void shutdown() }
  const onInvalid = (error: unknown) => { exitCode = 1; void failure('handshake', error).then(() => shutdown()) }

  const handleStart = async (command: Extract<KeikoDesktopCommand, { type: 'start' }>) => {
    if (command.env !== 'production' && command.env !== 'development') {
      throw new Error('桌面启动环境只能为 production 或 development。')
    }
    if (command.dataRoot !== undefined && (typeof command.dataRoot !== 'string' || !path.isAbsolute(command.dataRoot) || /[\u0000-\u001f\u007f]/.test(command.dataRoot))) {
      throw new Error('桌面数据目录必须为合法绝对路径。')
    }
    if (requested) return
    clearTimeout(handshakeTimeout)
    const paths = resolveStoragePaths({ dataRoot: command.dataRoot, env: command.env })
    const settings = new SettingsManager(paths.settingsFilePath).loadSettings({ createIfMissing: false })
    if (settings.gateway?.bind === '0.0.0.0') {
      throw new Error('桌面模式只允许本机回环监听；请调整 gateway.bind 或改用服务模式。')
    }
    // 底层继续维护实例 gateway-token 以派生持久化 JWT 签名密钥并兼容本机 CLI，不再向桌面产品层透出。
    const credential = new GatewayCredentialStore(path.join(paths.dataRoot, 'config', GATEWAY_TOKEN_FILE_NAME))
    const token = credential.read() ?? credential.ensure()
    const result = await lifecycle.start({
      env: command.env,
      dataRoot: paths.dataRoot,
      gatewayToken: token,
      gatewayTokenFile: credential.filePath,
      runtimeMode: 'desktop',
      host: '127.0.0.1',
    })
    if (requested) return
    const gateway = result.app.getGatewayStatus()
    if (!['127.0.0.1', '::1', 'localhost'].includes(gateway.host)) {
      throw new Error('桌面 Gateway 监听地址必须为本机回环地址。')
    }
    clearTimeout(startupTimeout)
    await emit({ version: 1, type: 'ready', gateway, url: getGatewayBaseUrl(gateway) })
  }

  let input = ''
  const decoder = new StringDecoder('utf8')
  const onData = (chunk: Buffer) => {
    input += decoder.write(chunk)
    if (Buffer.byteLength(input) > 65_536) { onInvalid(new Error('桌面控制帧超过大小上限。')); return }
    let newline: number
    while ((newline = input.indexOf('\n')) !== -1) {
      const line = input.slice(0, newline)
      input = input.slice(newline + 1)
      if (!line.trim()) continue
      try {
        const command = JSON.parse(line) as KeikoDesktopCommand
        if (!command || command.version !== 1) throw new Error('桌面控制协议版本无效。')
        if (command.type === 'start') {
          if (started || requested) throw new Error('桌面控制通道不能重复启动 Gateway。')
          started = true
          void handleStart(command).catch(async (error: unknown) => {
            exitCode = 1
            await failure('starting', error)
            await shutdown()
          })
        } else {
          if (typeof command.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(command.requestId)) {
            throw new Error('桌面控制命令缺少合法 requestId。')
          }
          if (command.type === 'stop') {
            void shutdown(command.requestId)
          } else {
            throw new Error('未知桌面控制命令。')
          }
        }
      } catch (error) {
        onInvalid(error)
        return
      }
    }
  }

  const handshakeTimeout = setTimeout(() => onInvalid(new Error('桌面控制握手超时。')), 15_000)
  const startupTimeout = setTimeout(() => {
    exitCode = 1
    void failure('starting', new Error('桌面 Gateway 启动超时。')).then(() => shutdown())
  }, 120_000)

  process.on('SIGINT', signalStop)
  process.on('SIGTERM', signalStop)
  process.stdin.on('data', onData)
  process.stdin.on('end', onLost)
  process.stdin.on('close', onLost)
  process.stdin.on('error', onLost)
  process.stdout.on('error', onLost)
  return completion
}
