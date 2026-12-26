import { KeikoApp } from '../app.js'
import type { AppConfig } from '../app.js'
import { GatewayInitializationError } from './gateway-initialization-error.js'
import { resolveDefaultGatewayPort } from './gateway-port.js'
import { redactSensitiveText } from './file-logger.js'
import { isSea } from 'node:sea'
import { prepareGatewayResources } from './gateway-resources.js'
import { assertServiceStartupAllowed } from './service-installation.js'

/**
 * 持有启动中的应用和构造失败的清理入口，供库调用及进程入口共用。
 * 停机先取消后续启动阶段，再等待已进入的阶段收口；失败保留所有权，允许显式重试。
 */
export class GatewayLifecycle {
  private app?: KeikoApp
  private initializationFailure?: GatewayInitializationError
  private readonly controller = new AbortController()
  private startup?: Promise<{ app: KeikoApp } & Awaited<ReturnType<KeikoApp['start']>>>
  private stopping?: Promise<void>

  /** 启动只执行一次；停机后不允许通过同一所有者重新启动。 */
  start(options: AppConfig = {}) {
    this.controller.signal.throwIfAborted()
    return this.startup ??= Promise.resolve().then(async () => {
      this.controller.signal.throwIfAborted()
      assertServiceStartupAllowed()
      if (!isSea()) await prepareGatewayResources({ signal: this.controller.signal })
      this.controller.signal.throwIfAborted()
      try {
        this.app = new KeikoApp(options)
      } catch (error) {
        if (error instanceof GatewayInitializationError) this.initializationFailure = error
        throw error
      }
      const port = options.port ?? (process.env.PORT
        ? parseInt(process.env.PORT, 10) : resolveDefaultGatewayPort(options.env))
      const host = options.host ?? process.env.HOST ?? '127.0.0.1'
      const result = await this.app.start(port, host, this.controller.signal)
      return { app: this.app, ...result }
    })
  }

  /** 同步记录退出意图；并发停机共享结果，失败后的下一次调用重新尝试关闭。 */
  stop(): Promise<void> {
    this.controller.abort()
    return this.stopping ??= (async () => {
      // 立即关闭应用准入并取消启动；不等 start 返回后才记录应用内的停机意图。
      const appStop = this.app?.stop().then(() => undefined, (error: unknown) => ({ error }))
      await this.startup?.catch(() => undefined)
      if (appStop) {
        const failure = await appStop
        if (failure) throw failure.error
      } else {
        await this.initializationFailure?.cleanup()
      }
    })().catch((error: unknown) => {
      this.stopping = undefined
      throw error
    })
  }
}

/**
 * 运行前台 Gateway，首次异步准备前登记持续有效的信号处理并持有进程保护句柄。
 * 仅在全部清理成功后返回退出码；停机失败会保留进程及 SIGINT/SIGTERM 重试入口。
 * prepare 在退出处理登记后准备本次启动配置；onReady 仅在未收到退出请求时调用。
 */
export async function runGatewayProcess(
  prepare: () => AppConfig,
  onReady: (result: Awaited<ReturnType<GatewayLifecycle['start']>>) => void,
): Promise<number> {
  const lifecycle = new GatewayLifecycle()
  let requested = false
  let exitCode = 0
  let stopping: Promise<void> | undefined
  let complete!: (code: number) => void
  const completion = new Promise<number>((resolve) => { complete = resolve })
  // 信号监听本身不保证事件循环存活；该句柄只在资源关闭成功后释放。
  const protection = setInterval(() => undefined, 2_147_483_647)
  const reportFailure = (stage: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(redactSensitiveText(`Keiko: ${stage}: ${message}`))
  }
  const shutdown = (): Promise<void> => {
    requested = true
    return stopping ??= lifecycle.stop().then(() => {
      clearInterval(protection)
      process.off('SIGINT', signalShutdown)
      process.off('SIGTERM', signalShutdown)
      complete(exitCode)
    }).catch((error: unknown) => {
      stopping = undefined
      throw error
    })
  }
  const signalShutdown = () => {
    void shutdown().catch((error: unknown) => {
      reportFailure('停机失败，已保留进程和保护状态；可再次发送 SIGINT/SIGTERM 重试', error)
    })
  }
  process.on('SIGINT', signalShutdown)
  process.on('SIGTERM', signalShutdown)

  try {
    const result = await lifecycle.start({ ...prepare(),
      ...(process.platform === 'win32' ? { requestRestartShutdown: shutdown } : {}),
    })
    if (!requested) onReady(result)
  } catch (error) {
    // 请求退出造成的 AbortError 属于正常停机；其他启动错误仍以失败退出码收尾。
    if (!requested || !(error instanceof Error) || error.name !== 'AbortError') {
      exitCode = 1
      reportFailure('启动失败', error)
    }
    try { await shutdown() }
    catch (cleanupError) {
      reportFailure('启动清理失败，已保留进程和保护状态；可再次发送 SIGINT/SIGTERM 重试', cleanupError)
    }
  }
  return completion
}
