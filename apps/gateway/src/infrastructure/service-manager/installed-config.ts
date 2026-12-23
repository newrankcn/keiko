import fs from 'node:fs'
import path from 'node:path'
import type { GatewayInstalledConfiguration, GatewayLaunchCommand } from '@keiko/protocol/gateway'
import { readNativeArtifact } from './native-artifact.js'
import { compareVersions } from '../semver.js'
import type { GatewayServicePlatform } from './types.js'

type DefinitionConfiguration = Pick<GatewayInstalledConfiguration,
  'dataRoot' | 'environment' | 'host' | 'port' | 'gatewayTokenFile' | 'launchCommand' | 'runAsUser' | 'ripgrepPath'>

/** 读取 Keiko 生成的三平台定义；不执行其中的命令，无法保留的配置拒绝自动覆盖。 */
export function parseInstalledDefinition(
  platform: GatewayServicePlatform,
  content: string,
  systemService: boolean,
  plist?: unknown,
): DefinitionConfiguration {
  let environment: Record<string, unknown>
  let launchCommand: GatewayLaunchCommand
  let runAsUser: string | undefined
  if (platform === 'win32') {
    const value = JSON.parse(content) as Record<string, unknown>
    environment = {
      KEIKO_HOME: value.dataRoot, KEIKO_ENV: value.environment,
      HOST: value.host, PORT: String(value.port),
      KEIKO_GATEWAY_TOKEN_FILE: value.gatewayTokenFile,
      ...(value.ripgrepPath ? { KEIKO_RG_PATH: value.ripgrepPath } : {}),
    }
    launchCommand = value.launchCommand as GatewayLaunchCommand
  } else if (platform === 'darwin') {
    const value = plist as Record<string, unknown> & {
      EnvironmentVariables?: Record<string, unknown>; ProgramArguments?: unknown
    }
    if (!value || !Array.isArray(value.ProgramArguments)) throw invalid('Invalid LaunchAgent configuration')
    // 保留对 0.3.4-alpha.1 已写入 ExitTimeOut=30 的兼容解析，仍拒绝其他自定义超时值。
    const keys = new Set(['KeikoManaged', 'Label', 'AssociatedBundleIdentifiers', 'ProgramArguments', 'EnvironmentVariables', 'RunAtLoad', 'KeepAlive', 'ExitTimeOut'])
    if (Object.keys(value).some((key) => !keys.has(key)) || value.RunAtLoad !== true || value.KeepAlive !== true ||
        (value.ExitTimeOut !== undefined && value.ExitTimeOut !== 30)) {
      throw invalid('Custom LaunchAgent settings cannot be preserved automatically')
    }
    environment = value.EnvironmentVariables ?? {}
    const [executable, ...args] = value.ProgramArguments as string[]
    launchCommand = { executable: executable!, args }
  } else {
    environment = {}
    let command: string[] | undefined
    // 保留对 0.3.4-alpha.1 已写入 TimeoutStopSec=35 的兼容解析，仍拒绝其他自定义超时值。
    const directives = new Set(['Description', 'After', 'Type', 'User', 'WorkingDirectory', 'Environment', 'ExecStart', 'Restart', 'RestartSec', 'TimeoutStopSec', 'WantedBy'])
    const fixed: Record<string, string> = {
      Description: 'Keiko Gateway', After: 'default.target', Type: 'simple', Restart: 'on-failure', RestartSec: '3', TimeoutStopSec: '35',
      WantedBy: systemService ? 'multi-user.target' : 'default.target',
    }
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#') || /^\[(Unit|Service|Install)\]$/.test(line)) continue
      const assignment = line.indexOf('=')
      const directive = line.slice(0, assignment)
      if (assignment < 1 || !directives.has(directive) ||
        (fixed[directive] !== undefined && line.slice(assignment + 1) !== fixed[directive])) {
        throw invalid('Custom systemd directives cannot be preserved automatically')
      }
      if (line.startsWith('Environment=')) {
        for (const assignment of systemdWords(line.slice('Environment='.length))) {
          const index = assignment.indexOf('=')
          if (index < 1) throw invalid('Invalid systemd environment assignment')
          environment[assignment.slice(0, index)] = assignment.slice(index + 1)
        }
      } else if (line.startsWith('ExecStart=')) {
        if (command) throw invalid('Multiple systemd ExecStart directives are unsupported')
        command = systemdWords(line.slice('ExecStart='.length)).map((word) => word.replace(/\$\$/g, '$'))
      } else if (line.startsWith('User=')) {
        runAsUser = line.slice('User='.length).trim()
      }
    }
    if (!command?.length) throw invalid('Gateway ExecStart is missing')
    launchCommand = { executable: command[0]!, args: command.slice(1) }
    if (systemService && !runAsUser) throw invalid('System service requires an explicit User directive')
    if (!systemService && runAsUser) throw invalid('Unexpected User directive in a user service')
  }

  const allowedEnvironment = new Set(['KEIKO_HOME', 'KEIKO_ENV', 'HOST', 'PORT', 'KEIKO_GATEWAY_TOKEN_FILE', 'KEIKO_RG_PATH', 'HOME', 'USER', 'LOGNAME'])
  if (Object.keys(environment).some((key) => !allowedEnvironment.has(key))) {
    throw invalid('Custom service environment cannot be preserved automatically')
  }
  const dataRoot = environment.KEIKO_HOME
  const env = environment.KEIKO_ENV
  const host = environment.HOST
  const port = Number(environment.PORT)
  const ripgrepPath = environment.KEIKO_RG_PATH
  if (ripgrepPath !== undefined && (typeof ripgrepPath !== 'string' || !path.isAbsolute(ripgrepPath) || /[\u0000-\u001f\u007f]/.test(ripgrepPath))) {
    throw invalid('Installed Gateway rg path must be absolute')
  }
  const tokenFile = environment.KEIKO_GATEWAY_TOKEN_FILE ??
    (typeof dataRoot === 'string' ? path.join(dataRoot, 'config/gateway-token') : undefined)
  if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot) ||
    (env !== 'production' && env !== 'development') ||
    typeof host !== 'string' || !['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host) ||
    !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile) ||
    !launchCommand || typeof launchCommand.executable !== 'string' || !path.isAbsolute(launchCommand.executable) ||
    !Array.isArray(launchCommand.args) || launchCommand.args.some((arg) => typeof arg !== 'string') ||
    [dataRoot, tokenFile, launchCommand.executable, ...launchCommand.args].some((value) => /[\u0000-\u001f\u007f]/.test(value))) {
    throw invalid('Installed Gateway configuration is incomplete or invalid')
  }
  const nodeCli = path.isAbsolute(launchCommand.args[0] ?? '') &&
    path.basename(launchCommand.args[0]!) === 'cli.js' && launchCommand.args[1] === 'gateway'
  if (launchCommand.args[0] === 'gateway' || nodeCli) {
    const expected = [...(nodeCli ? [launchCommand.args[0]!] : []), 'gateway', 'run', '--data-root', dataRoot, '--env', env,
      '--host', host, '--port', String(port),
      ...(environment.KEIKO_GATEWAY_TOKEN_FILE || nodeCli ? ['--token-file', tokenFile] : [])]
    if (expected.length !== launchCommand.args.length || expected.some((value, index) => value !== launchCommand.args[index])) {
      throw invalid('Native Gateway command and service configuration do not match')
    }
  } else {
    const args = launchCommand.args
    if (!(args.length === 1 || (args.length === 2 && args[0] === '--title=keiko')) ||
      !path.isAbsolute(args[args.length - 1]!) || !args[args.length - 1]!.endsWith('.js')) {
      throw invalid('Custom Gateway launch arguments cannot be preserved automatically')
    }
  }
  return { dataRoot, environment: env, host, port, gatewayTokenFile: tokenFile, launchCommand, runAsUser, ripgrepPath }
}

/** 通过定义引用的产物或源码包确认服务版本，不用更新进程自身的版本代替。 */
export function readInstalledVersion(command: GatewayLaunchCommand): { version: string; nativeDigest?: string } {
  const root = process.platform === 'darwin'
    ? path.resolve(path.dirname(command.executable), '../../..') : path.dirname(command.executable)
  if (fs.existsSync(path.join(root, 'native-manifest.json'))) {
    const manifest = readNativeArtifact(root, false)
    if (path.resolve(root, manifest.executable) !== path.resolve(command.executable)) {
      throw invalid('Gateway executable does not match its native manifest')
    }
    compareVersions(manifest.version, manifest.version)
    return { version: manifest.version, nativeDigest: manifest.digest }
  }
  const entrypoint = command.args.find((argument) => path.isAbsolute(argument) && argument.endsWith('.js'))
  if (!entrypoint) throw invalid('Cannot determine the installed Gateway version')
  const value = JSON.parse(fs.readFileSync(path.resolve(path.dirname(entrypoint), '../package.json'), 'utf8')) as
    { name?: unknown; version?: unknown }
  if (value.name !== 'keiko' || typeof value.version !== 'string') throw invalid('Gateway package identity is invalid')
  compareVersions(value.version, value.version)
  return { version: value.version }
}

/** 仅解码 Keiko 生成的 systemd 单词格式，拒绝未知转义及运行时 specifier。 */
function systemdWords(value: string): string[] {
  const words: string[] = []
  let word = ''
  let quoted = false
  let started = false
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!
    if (character === '"') { quoted = !quoted; started = true }
    else if (character === '\\') {
      const next = value[++index]
      if (next !== '\\' && next !== '"') throw invalid('Unsupported systemd escape')
      word += next
      started = true
    } else if (character === '%') {
      if (value[++index] !== '%') throw invalid('Unsupported systemd specifier')
      word += '%'
      started = true
    } else if (/\s/.test(character) && !quoted) {
      if (started) words.push(word)
      word = ''
      started = false
    } else { word += character; started = true }
  }
  if (quoted) throw invalid('Unclosed systemd quote')
  if (started) words.push(word)
  return words
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), { code: 'GATEWAY_SERVICE_INVALID' })
}
