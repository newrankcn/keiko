import { runGatewayCli } from '../apps/gateway/dist/cli.js'

/**
 * 根目录本地开发入口：启动前已构建 Gateway 与静态 Web 产物，
 * 直接前台运行 development 环境 Gateway 托管页面，避免运行期间源码动态生效，
 * 并完整复用 Gateway CLI 的凭据初始化与信号收口协调。
 */
const extraArgs = process.argv.slice(2)
if (extraArgs[0] === '--') extraArgs.shift()

const exitCode = await runGatewayCli([
  'gateway',
  'run',
  '--env',
  'development',
  ...extraArgs,
])
if (exitCode !== 0) process.exitCode = exitCode
