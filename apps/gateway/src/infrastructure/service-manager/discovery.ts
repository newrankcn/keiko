import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { isSea } from 'node:sea'
import { fileURLToPath } from 'node:url'
import { parseInstalledDefinition } from './installed-config.js'
import type { GatewayLaunchCommand } from '@keiko/protocol/gateway'
import type { GatewayLinuxServiceScope } from './types.js'
import type { UpdateCommandRunner } from '../update-support.js'
import { runGatewayCommand } from '../gateway-command.js'

const SYSTEM_GATEWAY_UNIT = '/etc/systemd/system/keiko-gateway.service'

/** 发现旧系统 unit 前迁移其读取权限；仅 EACCES / EPERM 请求 sudo，用户级服务不提权。 */
export async function ensureGatewayServiceReadable(scope?: GatewayLinuxServiceScope, runner?: UpdateCommandRunner, repair?: GatewayLaunchCommand): Promise<void> {
  if (process.platform !== 'linux' || process.getuid?.() === 0 || scope === 'user') return
  try {
    fs.accessSync(SYSTEM_GATEWAY_UNIT, fs.constants.R_OK)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code !== 'EACCES' && code !== 'EPERM') throw error
  }
  const args = ['__repair-service-access', '--json']
  await runGatewayCommand(repair?.executable ?? process.execPath,
    repair ? [...repair.args, ...args] : isSea() ? args : [fileURLToPath(new URL('../../cli.js', import.meta.url)), ...args], true, runner)
  fs.accessSync(SYSTEM_GATEWAY_UNIT, fs.constants.R_OK)
}

/** 修复旧版 0600 系统 unit；核对托管归属及 sudo 原账号，只调整此 unit，不触及凭据或数据目录。 */
export function repairGatewayServiceAccess(lookupUser: (username: string) => { uid: number }): string {
  if (process.platform !== 'linux' || process.geteuid?.() !== 0) throw discoveryError('System unit permission repair requires administrator privileges')
  const descriptor = fs.openSync(SYSTEM_GATEWAY_UNIT, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(descriptor)
    const content = fs.readFileSync(descriptor, 'utf8')
    if (!stat.isFile() || stat.uid !== 0 || !content.includes('# keiko-gateway-managed-service-v1') ||
        !content.includes('# ServiceName=keiko-gateway.service')) {
      throw discoveryError('Refusing to change permissions of an unmanaged Gateway unit')
    }
    const configuration = parseInstalledDefinition('linux', content, true)
    const caller = process.env.SUDO_UID
    if (caller && caller !== '0' && lookupUser(configuration.runAsUser!).uid !== Number(caller)) {
      throw discoveryError(`Gateway system service belongs to ${configuration.runAsUser}; use its original account`)
    }
    fs.fchmodSync(descriptor, 0o644)
    return SYSTEM_GATEWAY_UNIT
  } finally { fs.closeSync(descriptor) }
}

/**
 * 从实际 unit 发现当前账号的 Gateway，不以调用者是否 root 代替服务作用域。
 * 显式数据根必须匹配；同一账号同时存在两种服务时要求指定 scope，避免操作错误实例。
 */
export function discoverGatewayService(
  dataRoot: string,
  options: { scope?: GatewayLinuxServiceScope; explicitDataRoot?: boolean; environment?: string } = {},
) {
  if (process.platform !== 'linux') return { dataRoot, scope: undefined, configuration: undefined }
  const username = os.userInfo().username
  const scopes: GatewayLinuxServiceScope[] = options.scope ? [options.scope] : ['user', 'system']
  let mismatch: string | undefined
  const found = scopes.flatMap((scope) => {
    const file = scope === 'system' ? SYSTEM_GATEWAY_UNIT
      : path.join(os.homedir(), '.config/systemd/user/keiko-gateway.service')
    if (!fs.existsSync(file)) return []
    const stat = fs.lstatSync(file)
    const content = fs.readFileSync(file, 'utf8')
    if (!stat.isFile() || stat.isSymbolicLink() || !content.includes('# keiko-gateway-managed-service-v1') ||
        !content.includes('# ServiceName=keiko-gateway.service')) {
      throw discoveryError(`Existing Gateway service is not managed by Keiko: ${file}`)
    }
    const configuration = parseInstalledDefinition('linux', content, scope === 'system')
    if (options.environment && configuration.environment !== options.environment) return []
    if (options.explicitDataRoot && path.resolve(configuration.dataRoot) !== path.resolve(dataRoot)) {
      mismatch = `Gateway service uses another data directory: ${configuration.dataRoot}`
      return []
    }
    if (scope === 'system' && process.getuid?.() !== 0 && configuration.runAsUser !== username) {
      mismatch = `Gateway system service belongs to ${configuration.runAsUser}; use its original account`
      return []
    }
    return [{ dataRoot: configuration.dataRoot, scope, configuration }]
  })
  if (found.length > 1) throw discoveryError('Both user and system Gateway services exist; specify --scope user or --scope system')
  if (found.length === 0 && mismatch) throw discoveryError(mismatch)
  return found[0] ?? { dataRoot, scope: options.scope, configuration: undefined }
}

/** 首次安装优先使用可用的用户服务；无用户 bus 的服务器或 LXC 使用系统服务。 */
export function defaultGatewayServiceScope(): GatewayLinuxServiceScope | undefined {
  if (process.platform !== 'linux') return undefined
  if (process.getuid?.() === 0) return 'system'
  const result = spawnSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore', timeout: 5000 })
  return result.status === 0 ? 'user' : 'system'
}

function discoveryError(message: string): Error {
  return Object.assign(new Error(message), { code: 'GATEWAY_SERVICE_CONFLICT' })
}
