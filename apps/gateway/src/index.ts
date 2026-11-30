export * from './transport/http/server.js'
export * from './app.js'
export * from './infrastructure/service-manager/index.js'
export { GatewayInitializationError } from './infrastructure/gateway-initialization-error.js'

import type { AppConfig } from './app.js'
import { getGatewayBaseUrl } from '@keiko/protocol/gateway'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { GatewayLifecycle, runGatewayProcess } from './infrastructure/gateway-lifecycle.js'
import { GatewayInitializationError } from './infrastructure/gateway-initialization-error.js'

/**
 * 创建并启动一个 Gateway 实例。
 * 平台服务和测试均通过该入口启动，避免客户端重复装配 Gateway 运行时。
 * 端口优先使用显式选项、PORT，再按运行环境选择开发 16370 / 生产 16369。
 * keiko.json 中显式配置的 gateway.port / bind 在应用启动时覆盖上述参数。
 * 启动失败先清理；若清理仍失败，抛出的 GatewayInitializationError 保留 cleanup 重试入口。
 * 嵌入式调用不接管进程信号，调用方须持有 app 或失败对象，直至确认资源关闭。
 */
export async function runGateway(options: AppConfig = {}) {
  const lifecycle = new GatewayLifecycle()
  try { return await lifecycle.start(options) }
  catch (error) {
    try { await lifecycle.stop() }
    catch { throw new GatewayInitializationError(error, () => lifecycle.stop()) }
    throw error
  }
}

/** 只匹配本模块的真实入口路径，导入库时不能因宿主也叫 index.js 而误启动服务。 */
function isGatewayEntrypoint(): boolean {
  if (!process.argv[1]) return false
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}

if (isGatewayEntrypoint()) {
  if (process.platform !== 'win32') process.title = 'keiko'
  void runGatewayProcess(() => ({}), ({ app, report }) => {
    const status = app.getGatewayStatus()
    console.log(`Keiko Gateway listening on ${getGatewayBaseUrl(status)}`)
    console.log(`Data Root: ${status.dataRoot}`)
    console.log(`Database Path: ${app.paths.dbPath}`)
    console.log(`Recovery scan report:`, report)
  }).then((exitCode) => { process.exitCode = exitCode })
}
