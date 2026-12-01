import fs from 'node:fs'
import path from 'node:path'
import type { KeikoSelectedDistribution, KeikoServiceInstallTransaction , KEIKO_DISTRIBUTION_TARGETS } from '@keiko/protocol/gateway'
import { isKeikoDistributionSourceId, isKeikoDistributionVersion, KEIKO_DISTRIBUTION_SOURCES } from '@keiko/protocol/gateway'
import { currentServiceBundle } from './service-bundle.js'
import { currentServiceInstallation, serviceInstallDefaults } from './service-installation.js'
import { assertSelectedDistribution, DEFAULT_DISTRIBUTION_SOURCE, selectDistribution } from './distribution-client.js'
import { applyServiceDistribution } from './service-install-transaction.js'
import { resolveStoragePaths } from './storage-path.js'
import { readUpdateJson, assertUpdatePath } from './web-update-state.js'
import { normalizeDirectChannel, directRegistry, environmentDistributionSource } from './registry-download.js'
import { updateError } from './update-error.js'
import { readUpdatePreferences } from './update-preferences.js'
import { currentDesktopBundle } from './desktop-bundle.js'

/** 完整包安装脚本的唯一交接；候选来自已校验本地文件，普通 npm 入口不能冒充完整包安装器。 */
export async function runServiceBundleInstall(argv: readonly string[]): Promise<number> {
  if (currentDesktopBundle()) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '桌面随附服务不能登记为独立服务安装，请安装完整应用。')
  const bundle = currentServiceBundle()
  if (!bundle) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '完整服务包安装交接必须使用随附 Node 和 CLI。')
  const defaults = serviceInstallDefaults()
  let installDir = defaults.installDir
  let binDir: string | undefined
  let dataRoot: string | undefined
  let scope: 'user' | 'system' | undefined
  let selectionFile: string | undefined
  let cliOnly = false
  let json = false
  for (let index = 1; index < argv.length; index++) {
    const option = argv[index]
    if (option === '--cli-only') { cliOnly = true; continue }
    if (option === '--json') { json = true; continue }
    const value = argv[++index]
    if (!value || value.startsWith('--')) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '完整包安装选项缺少值。')
    if (option === '--selection-file') selectionFile = path.resolve(value)
    else if (option === '--install-dir') installDir = path.resolve(value)
    else if (option === '--bin-dir') binDir = path.resolve(value)
    else if (option === '--data-root') dataRoot = path.resolve(value)
    else if (option === '--scope' && process.platform === 'linux' && ['user', 'system'].includes(value)) scope = value as 'user' | 'system'
    else throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `未知完整包安装选项：${option}`)
  }
  if (!selectionFile) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '完整包安装缺少固定发行候选。')
  assertUpdatePath(selectionFile)
  const candidate = JSON.parse(fs.readFileSync(selectionFile, 'utf8')) as KeikoSelectedDistribution
  assertSelectedDistribution(candidate)
  const data = cliOnly ? undefined : resolveStoragePaths({ dataRoot }).dataRoot
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on('SIGINT', abort); process.on('SIGTERM', abort)
  try {
    const record = await applyServiceDistribution(candidate, { installDir, binDir: binDir ?? (process.platform === 'win32' ? path.join(installDir, 'bin') : defaults.binDir),
      dataRoot: data, scope, registerService: !cliOnly, candidateRoot: bundle.root, signal: controller.signal })
    if (json) console.log(JSON.stringify({ ok: true, installation: record }))
    else console.log(`Keiko ${record.current.manifest.serviceVersion} 已安装\n程序目录：${record.installDir}\n命令目录：${record.binDir}\n${record.dataRoot ? `业务数据：${record.dataRoot}` : '未注册 Gateway 服务'}`)
    return 0
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort) }
}

/** 新完整包由自己的独立 CLI/协调器升级；普通 npm 来源明确交给 npm，不回退旧 registry 链。 */
export async function runServiceBundleUpdate(argv: readonly string[]): Promise<number> {
  if (currentDesktopBundle()) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '桌面随附服务只能随完整应用更新，不能单独运行 keiko update 替换。')
  const installation = currentServiceInstallation()
  if (!installation) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '当前不是受管完整服务包；普通 npm 安装请显式停机后使用 npm 升级。')
  const preferences = installation.dataRoot ? readUpdatePreferences(path.join(installation.dataRoot, 'config/update.json')) : undefined
  const preferredSource = preferences?.source ? KEIKO_DISTRIBUTION_SOURCES[preferences.source] : undefined
  let source = environmentDistributionSource() ?? preferredSource ?? installation.current.source ?? DEFAULT_DISTRIBUTION_SOURCE
  let explicitSource = false
  let explicitRegistry = false
  let channel = preferences?.channel ?? installation.current.channel
  let version: string | undefined
  let scope: 'user' | 'system' | undefined
  let dataRoot: string | undefined
  let json = false
  for (let index = 1; index < argv.length; index++) {
    const option = argv[index]
    if (option === '--json') { json = true; continue }
    const value = argv[++index]
    if (!value || value.startsWith('--')) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '更新选项缺少值。')
    if (option === '--source') {
      if (!isKeikoDistributionSourceId(value)) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `未知更新源：${value}（仅支持 github 或 newrankcn）。`)
      explicitSource = true
      source = KEIKO_DISTRIBUTION_SOURCES[value]
    }
    else if (option === '--registry') {
      explicitRegistry = true
      source = directRegistry(value)
    }
    else if (option === '--channel') channel = normalizeDirectChannel(value)
    else if (option === '--target-version' && isKeikoDistributionVersion(value)) version = value
    else if (option === '--data-root') dataRoot = path.resolve(value)
    else if (option === '--scope' && process.platform === 'linux' && ['user', 'system'].includes(value)) scope = value as 'user' | 'system'
    else throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `未知或无效的更新选项：${option}`)
  }
  if (explicitSource && explicitRegistry) {
    throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '--source 与 --registry 不能同时指定。')
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on('SIGINT', abort); process.on('SIGTERM', abort)
  try {
    const pending = readUpdateJson(path.join(installation.installDir, 'service-operation.json')) as KeikoServiceInstallTransaction | undefined
    const target = `${process.platform}-${process.arch}` as typeof KEIKO_DISTRIBUTION_TARGETS[number]
    // 普通恢复固定原候选；显式指定新版本时重新选择，由事务执行器核对是否可放弃旧候选。
    const unfinished = pending && pending.stage !== 'succeeded' ? pending : undefined
    const candidate = unfinished && (!version || version === unfinished.candidate.manifest.serviceVersion) ? unfinished.candidate
      : await selectDistribution(source, 'service', target, { channel, version, signal: controller.signal })
    const next = await applyServiceDistribution(candidate, { installDir: installation.installDir, binDir: installation.binDir,
      dataRoot: dataRoot ?? installation.dataRoot, scope: scope ?? unfinished?.requestedScope,
      registerService: unfinished?.registerService, signal: controller.signal })
    if (json) console.log(JSON.stringify({ ok: true, installation: next }))
    else console.log(`Keiko 已切换到 ${next.current.manifest.serviceVersion}；${next.runtimeVerified ? '运行版本与健康状态已核验' : '保留停止/未注册状态，运行核验待下次显式启动'}`)
    return 0
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort) }
}
