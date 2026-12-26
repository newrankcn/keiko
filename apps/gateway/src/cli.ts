#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isSea } from 'node:sea'
import { fileURLToPath } from 'node:url'
import { getGatewayHttpErrorName, getGatewayBaseUrl, isGatewayResponse, type SessionSummaryItem } from '@keiko/protocol/gateway'
import {
  GatewayCredentialStore,
  GATEWAY_TOKEN_FILE_NAME,
  expandTilde,
  initializeStorageDirectories,
  resolveStoragePaths,
  resolveDefaultGatewayPort,
  type GatewayServiceManagerOptions,
  type GatewaySystemdServiceUser,
  type StoragePaths,
  GatewayServiceManager,
  GatewayRuntimeMetadataStore,
  SettingsManager,
} from './infrastructure/index.js'
import { runGatewayProcess } from './infrastructure/gateway-lifecycle.js'
import { currentServiceBundle } from './infrastructure/service-bundle.js'
import { prepareGatewayResources } from './infrastructure/gateway-resources.js'
import { runServiceBundleInstall, runServiceBundleUpdate } from './infrastructure/service-distribution-cli.js'
import { runServiceInspect } from './infrastructure/service-install-transaction.js'
import { assertServiceNotUninstalling, currentServiceInstallation, rememberServiceRegistration } from './infrastructure/service-installation.js'
import { currentNativeArtifactRoot } from './infrastructure/service-manager/native-artifact.js'
import { applyGatewayUpdate, runDirectInstall, runKeikoUpdate } from './infrastructure/cli-update.js'
import { registerUpdateLauncher } from './infrastructure/web-update-launcher.js'
import { runWebUpdateWorker } from './infrastructure/web-update-worker.js'
import { readKeikoVersion } from './infrastructure/keiko-version.js'
import { keikoFetch as fetch } from '@keiko/protocol/http'
import { runExtensionCli } from './extension-cli.js'
import { discoverGatewayService, defaultGatewayServiceScope, ensureGatewayServiceReadable, repairGatewayServiceAccess } from './infrastructure/service-manager/discovery.js'
import { runGatewayCommand } from './infrastructure/gateway-command.js'
import { linkDirectCommand, resolveDirectInstallation } from './infrastructure/direct-installation.js'
import { runDesktopGateway } from './infrastructure/desktop-gateway.js'
import { currentDesktopBundle } from './infrastructure/desktop-bundle.js'
import { desktopConsoleConnection, desktopLaunchContext } from './infrastructure/desktop-context.js'
import { updateProcessIdentity } from './infrastructure/web-update-state.js'
import { redactSensitiveText } from './infrastructure/file-logger.js'
import { runServiceBundleUninstall, runServiceUninstallWorker } from './infrastructure/service-uninstall.js'
import { recordDesktopTreeExit } from './infrastructure/desktop-stop.js'

interface GatewayCliOptions {
  command: 'prepare' | 'install' | 'start' | 'stop' | 'restart' | 'status' | 'uninstall' | 'run'
  force: boolean
  start: boolean
  json: boolean
  dataRoot?: string
  token?: string
  tokenFile?: string
  environment?: 'production' | 'development'
  host?: string
  port?: number
  runAsUser?: string
  scope?: 'user' | 'system'
  ripgrepPath?: string
}

interface SessionsCliOptions {
  json: boolean
  all: boolean
  limit: number
  dataRoot?: string
  tokenFile?: string
  environment?: 'production' | 'development'
}

const CLI_HELP = `Keiko local agent service

Usage:
  keiko gateway <prepare|install|start|stop|restart|status|uninstall|run> [options]
  keiko sessions [--all] [--limit <count>] [--json]
  keiko extension <install|update|list|enable|disable|uninstall|apply|host> [options]
  keiko update [--channel <tag>] [--target-version <version>] [--registry <url>] [--data-root <path>] [--scope <user|system>] [--json]
  keiko uninstall [--scope <user|system>] [--json]

Global options:
  -h, --help       Show help
  -v, --version    Show version

Gateway install options:
  --run-as-user <user>  Run a root-installed Linux system service as this user
  --scope <user|system> Select a Linux service explicitly; existing services are detected automatically
  --rg-path <path>      Pin an absolute rg path; prepare/install can prepare a missing managed rg

Gateway preparation:
  keiko gateway prepare [--json] checks Node/SQLite/rg without creating business data or starting services
  gateway install also prepares resources; gateway run only checks and never downloads

Uninstall:
  gateway uninstall stops and unregisters a service, keeping the program installed
  keiko uninstall removes an official managed service installation through an independent task
  both preserve business data; uninstall acceptance is not the final removal result

Update options:
  --source <name>       Use an official distribution source: github (default) or newrankcn
  --channel <tag>       Remember an OSS channel after success; stable maps to latest
  --target-version <v>  Install an exact update version without resolving the channel again
  --registry <url>      Use and remember a preset name or custom HTTPS update registry after success
                       Updates the managed CLI and existing Gateway; downgrades are refused`

/**
 * Keiko Gateway 管理 CLI。
 * 安装命令负责凭据初始化和平台服务注册；服务进程本身仍由应用宿主管理生命周期。
 */
export async function runGatewayCli(argv = process.argv.slice(2)): Promise<number> {
  try {
    const helpRequested =
      argv.length === 0 ||
      argv[0] === '--help' ||
      argv[0] === '-h' ||
      ((argv[0] === 'gateway' || argv[0] === 'sessions' || argv[0] === 'update' || argv[0] === 'extension' || argv[0] === 'uninstall') &&
        (argv[1] === '--help' || argv[1] === '-h'))
    if (helpRequested) {
      console.log(CLI_HELP)
      return 0
    }
    if (argv[0] === '--version' || argv[0] === '-v') {
      console.log(readKeikoVersion())
      return 0
    }

    if (argv[0] === '__repair-service-access') {
      if (argv.length !== 2 || argv[1] !== '--json') throw cliError('Invalid system unit permission repair')
      console.log(JSON.stringify({ ok: true, definitionPath: repairGatewayServiceAccess(lookupSystemUser) }))
      return 0
    }

    if (argv[0] === '__inspect-service') {
      return await runServiceInspect(argv)
    }

    if (argv[0] === '__install-service') return await runServiceBundleInstall(argv)
    if (argv[0] === 'uninstall') return await runServiceBundleUninstall(argv)
    if (argv[0] === '__uninstall-service-run') {
      if (argv.length !== 2) throw cliError('无效的完整卸载协调器参数。')
      return await runServiceUninstallWorker(argv[1]!)
    }
    if (argv[0] === '__desktop-process') {
      if (!currentDesktopBundle() || argv.length !== 2 || !/^[1-9]\d*$/.test(argv[1]!)) throw cliError('无效的桌面进程身份查询。')
      console.log(JSON.stringify(updateProcessIdentity(Number(argv[1]))))
      return 0
    }
    if (argv[0] === '__desktop-stopped') {
      if (argv.length !== 6 || argv[5] !== '--json' || !['true', 'false'].includes(argv[3]!) ||
          !(argv[4] === 'null' || /^\d{1,10}$/.test(argv[4]!))) throw cliError('无效的桌面退出交接参数。')
      recordDesktopTreeExit(argv[1]!, JSON.parse(argv[2]!), argv[3] === 'true', argv[4] === 'null' ? null : Number(argv[4]))
      console.log(JSON.stringify({ ok: true }))
      return 0
    }
    if (argv[0] === '__desktop-context' || argv[0] === '__desktop-external-credential' || argv[0] === '__desktop-console') {
      const options: { dataRoot?: string; hostPid?: number; guardianPid?: number } = {}
      for (let index = 1; index < argv.length; index++) {
        if (argv[index] === '--json') continue
        const option = argv[index]
        const value = argv[++index]
        if (!value || value.startsWith('--')) throw cliError('桌面准备选项缺少值。')
        if (option === '--data-root') options.dataRoot = value
        else if ((option === '--host-pid' || option === '--guardian-pid') && /^[1-9]\d*$/.test(value)) {
          if (option === '--host-pid') options.hostPid = Number(value)
          else options.guardianPid = Number(value)
        } else throw cliError('未知桌面准备选项。')
      }
      const context = await desktopLaunchContext(options)
      if (argv[0] === '__desktop-console') {
        console.log(JSON.stringify(await desktopConsoleConnection(context)))
      } else if (argv[0] === '__desktop-external-credential') {
        if (!context.existing) throw cliError('已连接的外部服务不再可核验。')
        const token = new GatewayCredentialStore(path.join(context.dataRoot, 'config', GATEWAY_TOKEN_FILE_NAME)).read()
        if (!token) throw cliError('外部实例的连接凭据不可用。')
        const { gateway, process: gatewayProcess } = context.existing
        console.log(JSON.stringify({ token, instanceId: gateway.instanceId, pid: gateway.pid,
          startedAt: gateway.startedAt, processFingerprint: gatewayProcess.fingerprint,
        } satisfies import('@keiko/protocol/gateway').KeikoDesktopExternalCredential))
      } else console.log(JSON.stringify(context))
      return 0
    }
    if (argv[0] === '__desktop-gateway') {
      if (argv.length !== 1) throw cliError('桌面 Gateway 不接受公开命令参数。')
      return await runDesktopGateway()
    }

    if (argv[0] === '__link-command') {
      if (!isSea() || argv.length !== 1) throw cliError('Invalid command entry installation')
      const installation = resolveDirectInstallation(currentNativeArtifactRoot())
      if (!installation) throw cliError('Command entry requires a managed direct installation')
      console.log(JSON.stringify({ ok: true, command: linkDirectCommand(installation) }))
      return 0
    }

    if (argv[0] === '__gateway-restart') {
      if (argv.length !== 3 || isSea()) throw cliError('无效的重启任务参数。')
      const { runGatewayRestartWorker } = await import('./infrastructure/gateway-restart.js')
      return await runGatewayRestartWorker(argv[1]!, argv[2]!)
    }
    if (argv[0] === '__web-update-run' || argv[0] === '__desktop-update-resume') {
      if ((!isSea() && !currentServiceBundle()) || argv.length !== 3) throw cliError('Invalid internal update worker arguments')
      // 专用一次性进程在结果收尾后明确退出，不让意外残留的流句柄延长生命周期。
      let exitCode = 1
      try { exitCode = await runWebUpdateWorker(argv[1]!, argv[2]!, argv[0] === '__desktop-update-resume') }
      catch (error) {
        const reason = error instanceof Error ? error.message : '更新入口失败。'
        console.error(redactSensitiveText('Keiko: ' + reason))
        console.error('Keiko: inspect runtime/update.json and the operation update.log')
      }
      process.exit(exitCode)
    }
    if (argv[0] === 'sessions') {
      return await runSessionsCli(parseSessionsCliOptions(argv))
    }
    if (argv[0] === 'extension') return await runExtensionCli(argv.slice(1))
    if (argv[0] === 'update' || argv[0] === '__update-gateway' || argv[0] === '__install-cli') {
      if (argv[0] === 'update' && currentServiceBundle()) return await runServiceBundleUpdate(argv)
      const identity = { lookupUser: lookupSystemUser, asUser: withEffectiveUser }
      if (argv[0] === '__install-cli') return await runDirectInstall(argv, identity)
      return argv[0] === 'update' ? await runKeikoUpdate(argv, identity) : await applyGatewayUpdate(argv, identity)
    }

    let options = parseGatewayCliOptions(argv)
    if (currentDesktopBundle()) throw cliError('桌面随附 CLI 不提供系统服务注册或前台启动，请通过 Keiko 应用管理它拥有的 Gateway。')
    if (['install', 'start', 'restart', 'run'].includes(options.command)) {
      const bundle = currentServiceBundle()
      if (bundle && path.basename(path.dirname(bundle.root)) === 'releases') assertServiceNotUninstalling(path.dirname(path.dirname(bundle.root)))
    }
    if (options.ripgrepPath !== undefined) process.env.KEIKO_RG_PATH = options.ripgrepPath
    if (options.command === 'prepare' && isSea()) throw cliError('旧 SEA 入口不支持 npm 资源准备，请使用新 npm CLI 或完整服务包。')
    if (options.command === 'prepare' || options.command === 'install' && !isSea()) {
      // sudo 子进程收到显式工具路径；普通用户先完成资源准备，再初始化凭据或修改服务。
      const installUser = options.runAsUser ?? process.env.SUDO_USER
      const resources = await runResourcePreparation(!(options.command === 'install' && process.geteuid?.() === 0 && installUser && installUser !== 'root'))
      options.ripgrepPath = resources.ripgrep.path
      if (options.command === 'prepare') {
        if (options.json) console.log(JSON.stringify({ ok: true, ...resources }))
        else console.log(`运行资源已就绪\nNode: ${resources.node.path} (${resources.node.version})\nSQLite: ${resources.sqlite.version}\nrg: ${resources.ripgrep.path} (${resources.ripgrep.version})`)
        return 0
      }
    }
    if (options.command !== 'run') {
      await ensureGatewayServiceReadable(options.scope)
      const installUsername = options.command === 'install' && options.scope !== 'user' && process.getuid?.() === 0
        ? options.runAsUser ?? (process.env.SUDO_USER !== 'root' ? process.env.SUDO_USER : undefined) : undefined
      const requested = createGatewayContext(options, installUsername ? lookupSystemUser(installUsername) : undefined)
      const target = discoverGatewayService(requested.dataRoot, {
        scope: options.scope, explicitDataRoot: Boolean(options.dataRoot || process.env.KEIKO_HOME),
        environment: options.environment ?? process.env.KEIKO_ENV,
      })
      const installed = target.configuration
      options = {
        ...options, scope: target.scope ?? (options.command === 'install'
          ? options.runAsUser && process.platform === 'linux' ? 'system' : defaultGatewayServiceScope() : undefined),
        dataRoot: target.dataRoot,
        tokenFile: options.tokenFile ?? installed?.gatewayTokenFile,
        environment: options.environment ?? installed?.environment,
        host: options.host ?? installed?.host,
        port: options.port ?? installed?.port,
        runAsUser: options.runAsUser ?? (options.command === 'install' ? installed?.runAsUser : undefined),
        ripgrepPath: options.ripgrepPath ?? installed?.ripgrepPath,
      }
      if (process.platform === 'linux' && options.scope === 'system' && process.getuid?.() !== 0 && options.command !== 'status') {
        if (options.command === 'install') {
          options.runAsUser ??= os.userInfo().username
          // 在用户身份下初始化配置和凭据，提权命令只传文件路径。
          const context = createGatewayContext(options)
          initializeGatewayInstallation(options, context)
          options.tokenFile = context.tokenFile
          options.token = undefined
        }
        const command = gatewayArguments(options)
        const output = await runGatewayCommand(process.execPath,
          isSea() ? command : [fileURLToPath(import.meta.url), ...command], true)
        if (output) console.log(output)
        return 0
      }
    }
    const systemdServiceUser = resolveSystemdServiceUser(options)
    const context = createGatewayContext(options, systemdServiceUser)
    const installationUser = options.command === 'install' || options.command === 'uninstall'
      ? systemdServiceUser ?? resolveServiceInstallationUser() : undefined

    if (options.command === 'run') {
      return await runForegroundGateway(options, context)
    }

    if (options.command === 'install') {
      const installation = withEffectiveUser(installationUser, currentServiceInstallation)
      if (installation?.dataRoot && path.resolve(installation.dataRoot) !== context.dataRoot) {
        throw cliError('当前完整服务安装已登记其他数据根；请先通过原数据根解除服务注册。')
      }
      const token = initializeGatewayInstallation(options, context, systemdServiceUser)
      const manager = createServiceManager(options, context, token, systemdServiceUser)
      const status = await manager.install({ force: options.force, start: options.start })
      if (!systemdServiceUser && !currentServiceBundle()) await registerUpdateLauncher(context.dataRoot)
      const ok = !options.start || status.state === 'running'
      if (ok) withEffectiveUser(installationUser, () => rememberServiceRegistration(context.dataRoot, status.state === 'running'))
      printResult(status, options.json, ok)
      return ok ? 0 : 1
    }

    const manager = createServiceManager(options, context, context.credentials.read())
    const status =
      options.command === 'start'
        ? await manager.start()
        : options.command === 'stop'
          ? await manager.stop()
          : options.command === 'restart'
            ? await manager.restart()
            : options.command === 'uninstall'
              ? await manager.uninstall()
              : await manager.status()
    const ok = (options.command !== 'start' && options.command !== 'restart') || status.state === 'running'
    if (options.command === 'uninstall') withEffectiveUser(installationUser, () => rememberServiceRegistration(undefined, false))
    printResult(status, options.json, ok)
    return ok ? 0 : 1
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error))
    const payload = {
      ok: false,
      error: {
        code: (error as { code?: string })?.code ?? 'KEIKO_CLI_ERROR',
        message: argv[0]?.startsWith('__desktop-') ? redactSensitiveText(normalized.message).replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@') : normalized.message,
      },
    }
    if (argv.includes('--json')) {
      if (argv[0] === 'update' || argv[0] === '__install-cli') console.log(JSON.stringify(payload))
      else console.error(JSON.stringify(payload))
    } else {
      console.error(`Keiko: ${normalized.message}`)
    }
    return 1
  }
}

/** 将 CLI 参数解析为稳定的 Gateway 生命周期选项。 */
export function parseGatewayCliOptions(argv: readonly string[]): GatewayCliOptions {
  if (argv[0] !== 'gateway') {
    throw cliError('Usage: keiko gateway <prepare|install|start|stop|restart|status|uninstall|run>')
  }

  const command = argv[1]
  if (
    command !== 'prepare' &&
    command !== 'install' &&
    command !== 'start' &&
    command !== 'stop' &&
    command !== 'restart' &&
    command !== 'status' &&
    command !== 'uninstall' &&
    command !== 'run'
  ) {
    throw cliError('Unknown Gateway command')
  }

  const options: GatewayCliOptions = {
    command,
    force: false,
    start: true,
    json: false,
  }

  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--force') {
      options.force = true
    } else if (argument === '--no-start') {
      options.start = false
    } else if (argument === '--json') {
      options.json = true
    } else if (argument === '--data-root' || argument === '--token' || argument === '--token-file' || argument === '--host' || argument === '--port' || argument === '--env' || argument === '--run-as-user' || argument === '--scope' || argument === '--rg-path') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw cliError(`${argument} requires a value`)
      if (argument === '--data-root') options.dataRoot = value
      if (argument === '--token') options.token = value
      if (argument === '--token-file') options.tokenFile = value
      if (argument === '--host') options.host = value
      if (argument === '--run-as-user') options.runAsUser = value
      if (argument === '--rg-path') {
        if (!path.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) throw cliError('--rg-path requires an absolute path')
        options.ripgrepPath = value
      }
      if (argument === '--scope') {
        if (process.platform !== 'linux' || (value !== 'user' && value !== 'system')) throw cliError('--scope must be user or system on Linux')
        options.scope = value
      }
      if (argument === '--env') {
        if (value !== 'production' && value !== 'development') {
          throw cliError('--env must be production or development')
        }
        options.environment = value
      }
      if (argument === '--port') {
        const port = Number(value)
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw cliError('--port must be an integer from 1 to 65535')
        }
        options.port = port
      }
    } else if (argument.startsWith('--')) {
      throw cliError(`Unknown option: ${argument}`)
    } else {
      throw cliError(`Unexpected argument: ${argument}`)
    }
  }

  if (options.command !== 'install' && options.token) {
    throw cliError('--token is only valid with gateway install')
  }
  if (options.command !== 'install' && options.start === false) {
    throw cliError('--no-start is only valid with gateway install')
  }
  if (options.command !== 'install' && options.force) {
    throw cliError('--force is only valid with gateway install')
  }
  if (options.command !== 'install' && options.runAsUser) {
    throw cliError('--run-as-user is only valid with gateway install')
  }
  if (options.command === 'run' && options.scope) throw cliError('--scope is only valid for service management')
  if (options.command === 'prepare' && (options.dataRoot || options.tokenFile || options.environment || options.host || options.port || options.scope)) {
    throw cliError('gateway prepare only accepts --json and --rg-path; it does not access a business data directory')
  }
  return options
}

/** 将已发现的服务参数显式传给提权子进程，不依赖 sudo 的 HOME 或环境变量。 */
function gatewayArguments(options: GatewayCliOptions): string[] {
  return ['gateway', options.command,
    ...(options.scope ? ['--scope', options.scope] : []),
    ...(options.dataRoot ? ['--data-root', options.dataRoot] : []),
    ...(options.tokenFile ? ['--token-file', options.tokenFile] : []),
    ...(options.environment ? ['--env', options.environment] : []),
    ...(options.host ? ['--host', options.host] : []),
    ...(options.port ? ['--port', String(options.port)] : []),
    ...(options.runAsUser ? ['--run-as-user', options.runAsUser] : []),
    ...(options.ripgrepPath ? ['--rg-path', options.ripgrepPath] : []),
    ...(options.force ? ['--force'] : []), ...(!options.start ? ['--no-start'] : []),
    ...(options.json ? ['--json'] : [])]
}

interface GatewayContext {
  paths: StoragePaths
  dataRoot: string
  tokenFile: string
  credentials: GatewayCredentialStore
}

interface PosixCredentialProcess {
  geteuid(): number
  seteuid(id: number | string): void
  getegid(): number
  setegid(id: number | string): void
  getgroups(): number[]
  setgroups(groups: ReadonlyArray<string | number>): void
  initgroups(user: string | number, extraGroup: string | number): void
}

function createGatewayContext(
  options: Pick<GatewayCliOptions, 'dataRoot' | 'tokenFile' | 'environment'>,
  systemdServiceUser?: GatewaySystemdServiceUser,
): GatewayContext {
  const environment = options.environment ?? process.env.KEIKO_ENV
  const configuredDataRoot = options.dataRoot ?? process.env.KEIKO_HOME
  const dataRoot = systemdServiceUser
    ? configuredDataRoot
      ? expandUserHome(configuredDataRoot, systemdServiceUser.homeDir)
      : path.join(
          systemdServiceUser.homeDir,
          environment === 'development' ? '.keiko-dev' : '.keiko',
        )
    : options.dataRoot
  const paths = resolveStoragePaths({ dataRoot, env: environment })
  const configuredTokenFile = options.tokenFile ?? process.env.KEIKO_GATEWAY_TOKEN_FILE
  const tokenFile = path.resolve(
    systemdServiceUser
      ? expandUserHome(
          configuredTokenFile ?? path.join(paths.configPath, GATEWAY_TOKEN_FILE_NAME),
          systemdServiceUser.homeDir,
        )
      : expandTilde(configuredTokenFile ?? path.join(paths.configPath, GATEWAY_TOKEN_FILE_NAME)),
  )
  return {
    paths,
    dataRoot: paths.dataRoot,
    tokenFile,
    credentials: new GatewayCredentialStore(tokenFile),
  }
}

/** 解析只读列表选项；数据目录与 Gateway 安装使用同一套解析规则。 */
function parseSessionsCliOptions(argv: readonly string[]): SessionsCliOptions {
  const options: SessionsCliOptions = { json: false, all: false, limit: 100 }
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') options.json = true
    else if (argument === '--all') options.all = true
    else if (argument === '--limit' || argument === '--data-root' ||
      argument === '--token-file' || argument === '--env') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw cliError(`${argument} requires a value`)
      if (argument === '--limit') {
        const limit = Number(value)
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
          throw cliError('--limit must be an integer from 1 to 1000')
        }
        options.limit = limit
      }
      if (argument === '--data-root') options.dataRoot = value
      if (argument === '--token-file') options.tokenFile = value
      if (argument === '--env') {
        if (value !== 'production' && value !== 'development') {
          throw cliError('--env must be production or development')
        }
        options.environment = value
      }
    } else throw cliError(`Unknown option: ${argument}`)
  }
  return options
}

/** 从当前数据目录的运行时地址读取摘要；不直接打开正在使用的 Agent 数据库。 */
async function runSessionsCli(options: SessionsCliOptions): Promise<number> {
  const context = createGatewayContext(options)
  const runtime = new GatewayRuntimeMetadataStore(context.paths.runtimePath).read()
  if (!runtime) {
    throw Object.assign(new Error('Gateway is not running for this data root'), {
      code: 'GATEWAY_NOT_READY',
    })
  }
  const token = process.env.KEIKO_GATEWAY_TOKEN?.trim() || context.credentials.read()
  if (!token) {
    throw Object.assign(new Error('Gateway credential is unavailable'), {
      code: 'GATEWAY_CREDENTIALS_UNAVAILABLE',
    })
  }
  const query = new URLSearchParams({
    scope: options.all ? 'all' : 'current', limit: String(options.limit),
  })
  const response = await fetch(`${getGatewayBaseUrl(runtime)}/v1/sessions/summary?${query}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Keiko-Client': 'cli' },
    signal: AbortSignal.timeout(5000),
  })
  const result: unknown = await response.json().catch(() => null)
  if (!isGatewayResponse(result)) {
    throw Object.assign(new Error('Gateway returned an incompatible response envelope'), { code: 'GATEWAY_PROTOCOL_MISMATCH' })
  }
  if (!response.ok || result.code !== 0) {
    throw Object.assign(new Error(result.msg || `Gateway returned HTTP ${response.status}`), {
      code: getGatewayHttpErrorName(result.code) ?? 'GATEWAY_HTTP_ERROR', responseCode: result.code, status: response.status,
    })
  }
  const body = result.data as { sessions?: SessionSummaryItem[] } | null
  if (!Array.isArray(body?.sessions)) {
    throw Object.assign(new Error('Gateway returned an invalid Session list'), {
      code: 'GATEWAY_INVALID_JSON',
    })
  }
  if (options.json) console.log(JSON.stringify({ ok: true, sessions: body.sessions }))
  else printSessions(body.sessions, options.all)
  return 0
}

/** 表格保留完整逻辑键；历史行额外显示实体 ID 以支持精确清理。 */
function printSessions(sessions: readonly SessionSummaryItem[], all: boolean): void {
  const headers = [
    'SESSION KEY', ...(all ? ['SESSION ID'] : []), 'CHANNEL', 'DM SCOPE',
    'MODEL', 'MESSAGES', 'UPDATED', 'STATUS', 'RUN STATUS', ...(all ? ['CURRENT'] : []),
  ]
  const now = Date.now()
  const rows = sessions.map((session) => [
    session.sessionKey, ...(all ? [session.id] : []), session.channel ?? '-',
    session.dmScope ?? '-', session.modelId ?? '-', String(session.messageCount),
    formatRelativeTime(session.updatedAt, now), session.status, session.activeRunStatus ?? 'idle',
    ...(all ? [session.isCurrent ? 'yes' : 'no'] : []),
  ])
  const widths = headers.map((header, index) => Math.max(
    header.length, ...rows.map((row) => row[index]!.length),
  ))
  const format = (row: readonly string[]) => row.map((value, index) =>
    value.padEnd(widths[index]!)).join('  ')
  console.log(format(headers))
  console.log('-'.repeat(widths.reduce((sum, width) => sum + width, 0) + 2 * (widths.length - 1)))
  for (const row of rows) console.log(format(row))
}

function formatRelativeTime(value: string, now: number): string {
  const elapsed = Math.max(0, now - Date.parse(value))
  if (!Number.isFinite(elapsed)) return '-'
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min${minutes === 1 ? '' : 's'} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  if (hours < 48) return 'yesterday'
  return value.slice(0, 10)
}

function createServiceManager(
  options: GatewayCliOptions,
  context: GatewayContext,
  token: string | undefined,
  systemdServiceUser?: GatewaySystemdServiceUser,
): GatewayServiceManager {
  const environment = options.environment ?? process.env.KEIKO_ENV ?? 'production'
  const bundle = currentServiceBundle()
  const entrypoint = bundle ? fileURLToPath(import.meta.url) : resolveGatewayEntrypoint()

  const serviceOptions: GatewayServiceManagerOptions = {
    dataRoot: context.dataRoot,
    entrypoint,
    nodeExecutable: process.execPath,
    nativeArtifactRoot: currentNativeArtifactRoot(),
    ...(isSea() ? { launchCommand: { executable: process.execPath, args: ['gateway', 'run'] } }
      : bundle ? { launchCommand: { executable: process.execPath, args: [entrypoint, 'gateway', 'run',
          '--data-root', context.dataRoot, '--env', environment === 'development' ? 'development' : 'production',
          '--host', options.host ?? process.env.HOST ?? '127.0.0.1',
          '--port', String(options.port ?? parsePort(process.env.PORT) ?? resolveDefaultGatewayPort(environment)),
          '--token-file', context.tokenFile] },
        ...(bundle.manifest.windowsServiceLauncher ? { windowsServiceLauncher: path.join(bundle.root, bundle.manifest.windowsServiceLauncher) } : {}) } : {}),
    host: options.host ?? process.env.HOST ?? '127.0.0.1',
    port: options.port ?? parsePort(process.env.PORT) ?? resolveDefaultGatewayPort(environment),
    environment: environment === 'development' ? 'development' : 'production',
    gatewayToken: token,
    gatewayTokenFile: context.tokenFile,
    ripgrepPath: options.ripgrepPath,
    systemdServiceUser,
    linuxServiceScope: options.scope,
  }
  return new GatewayServiceManager(serviceOptions)
}

/**
 * 解析 root 安装对应的 systemd 运行身份。
 * sudo 场景默认继承原始用户；直接 root 登录必须显式选择，避免静默安装 root Gateway。
 */
function resolveSystemdServiceUser(
  options: GatewayCliOptions,
): GatewaySystemdServiceUser | undefined {
  const isLinuxRoot =
    process.platform === 'linux' &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0

  if (!isLinuxRoot) {
    if (options.runAsUser && options.scope !== 'system') {
      throw cliError('--run-as-user is only supported for root Linux installations')
    }
    return undefined
  }
  if (options.scope === 'user') return undefined
  if (options.command !== 'install') return undefined

  const sudoUser = process.env.SUDO_USER?.trim()
  const username = options.runAsUser?.trim() || (sudoUser && sudoUser !== 'root' ? sudoUser : undefined)
  if (!username) {
    throw cliError(
      'Refusing to install a root Gateway service; pass --run-as-user <non-root-user> (or --run-as-user root only for an isolated container)',
    )
  }

  const identity = lookupSystemUser(username)
  if (identity.uid === 0) {
    console.error(
      'Warning: the Gateway service will run as root; this is intended only for isolated containers.',
    )
  }
  return identity
}

/** 提权注销时仍由原安装账号读写安装记录；直接 root 不代写其他账号的程序目录。 */
function resolveServiceInstallationUser(): GatewaySystemdServiceUser | undefined {
  const bundle = currentServiceBundle()
  if (!bundle || process.platform !== 'linux' || process.geteuid?.() !== 0 || fs.statSync(bundle.root).uid === 0) return undefined
  const username = process.env.SUDO_USER
  if (!username || username === 'root') throw cliError('请使用原安装账号运行服务管理命令；Keiko 会在需要时自行提权。')
  const user = lookupSystemUser(username)
  if (user.uid !== fs.statSync(bundle.root).uid) throw cliError('提权账号与完整服务包所有者不同，拒绝修改安装记录。')
  return user
}

/** 以目标服务用户初始化数据目录和凭据，避免 root 创建目标用户无法访问的文件。 */
function initializeGatewayInstallation(
  options: GatewayCliOptions,
  context: GatewayContext,
  systemdServiceUser?: GatewaySystemdServiceUser,
): string {
  return withEffectiveUser(systemdServiceUser, () => {
    initializeStorageDirectories(context.paths)
    new SettingsManager(context.paths.settingsFilePath).loadSettings()
    return context.credentials.ensure({
      token: options.token ?? process.env.KEIKO_GATEWAY_TOKEN,
      force: options.force,
    })
  })
}

/** 在 root 安装阶段临时使用目标 UID/GID 执行用户目录写入，完成后恢复安装进程身份。 */
function withEffectiveUser<T>(
  user: GatewaySystemdServiceUser | undefined,
  operation: () => T,
): T {
  const credentialProcess = process as NodeJS.Process & Partial<PosixCredentialProcess>
  if (
    !user ||
    user.uid === 0 ||
    !hasPosixCredentialApi(credentialProcess) ||
    credentialProcess.geteuid() !== 0
  ) {
    return operation()
  }

  const originalUid = credentialProcess.geteuid()
  const originalGid = credentialProcess.getegid()
  const originalGroups = credentialProcess.getgroups()
  try {
    credentialProcess.initgroups(user.username, user.gid)
    credentialProcess.setegid(user.gid)
    credentialProcess.seteuid(user.uid)
    return operation()
  } finally {
    credentialProcess.seteuid(originalUid)
    credentialProcess.setegid(originalGid)
    credentialProcess.setgroups(originalGroups)
  }
}

function hasPosixCredentialApi(
  value: NodeJS.Process & Partial<PosixCredentialProcess>,
): value is NodeJS.Process & PosixCredentialProcess {
  return (
    typeof value.geteuid === 'function' &&
    typeof value.seteuid === 'function' &&
    typeof value.getegid === 'function' &&
    typeof value.setegid === 'function' &&
    typeof value.getgroups === 'function' &&
    typeof value.setgroups === 'function' &&
    typeof value.initgroups === 'function'
  )
}

/** 通过系统 NSS 查询本地服务用户，拒绝未知用户或不完整的 passwd 记录。 */
function lookupSystemUser(username: string): GatewaySystemdServiceUser {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*\$?$/.test(username)) {
    throw cliError(`Invalid service username: ${username}`)
  }

  let record: string | undefined
  const getent = ['/usr/bin/getent', '/bin/getent'].find((candidate) => fs.existsSync(candidate))
  if (getent) {
    try {
      record = execFileSync(getent, ['passwd', username], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      // 最小化系统可能没有可用的 getent 结果，继续读取本地 passwd。
    }
  }
  if (!record) {
    try {
      record = fs
        .readFileSync('/etc/passwd', 'utf8')
        .split(/\r?\n/)
        .find((line) => line.split(':', 1)[0] === username)
    } catch {
      // 统一在下方报告未知用户。
    }
  }

  const fields = record?.split(':')
  const uid = Number(fields?.[2])
  const gid = Number(fields?.[3])
  const homeDir = fields?.[5]
  let homeIsDirectory = false
  if (homeDir) {
    try {
      homeIsDirectory = fs.statSync(homeDir).isDirectory()
    } catch {
      homeIsDirectory = false
    }
  }
  if (
    fields?.[0] !== username ||
    !Number.isInteger(uid) ||
    uid < 0 ||
    !Number.isInteger(gid) ||
    gid < 0 ||
    !homeDir ||
    !path.isAbsolute(homeDir) ||
    !homeIsDirectory
  ) {
    throw cliError(`Unknown or unusable service user: ${username}`)
  }
  return { username, uid, gid, homeDir: path.resolve(homeDir) }
}

function expandUserHome(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2))
  }
  return inputPath
}

function resolveGatewayEntrypoint(): string {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.join(moduleDirectory, 'index.js'),
    path.resolve(moduleDirectory, '..', 'dist', 'index.js'),
  ]
  const entrypoint = candidates.find((candidate) => fs.existsSync(candidate))
  if (!entrypoint) {
    throw cliError(
      `Gateway build is missing: ${candidates[0]}; run pnpm build:source first`,
    )
  }
  return entrypoint
}

async function runForegroundGateway(
  options: GatewayCliOptions,
  context: GatewayContext,
): Promise<number> {
  if (process.platform !== 'win32') process.title = 'keiko'
  return runGatewayProcess(() => {
    // 信号协调已登记后才准备凭据；前台复用本地 Token，不要求每次手动复制。
    const configuredToken = options.token?.trim() || process.env.KEIKO_GATEWAY_TOKEN?.trim()
    const token = configuredToken || context.credentials.read() || context.credentials.ensure()
    return {
      dataRoot: context.dataRoot,
      gatewayToken: token,
      gatewayTokenFile: context.tokenFile,
      env: options.environment ?? process.env.KEIKO_ENV,
      host: options.host,
      port: options.port,
    }
  }, ({ app }) => {
    const status = app.getGatewayStatus()
    console.log(`Keiko Gateway listening on ${getGatewayBaseUrl(status)}`)
  })
}

/** 显式资源准备在取消后等待下载/解压收口，清理暂存和锁，再恢复调用方的信号语义。 */
async function runResourcePreparation(allowDownload: boolean) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on('SIGINT', abort)
  process.on('SIGTERM', abort)
  try { return await prepareGatewayResources({ allowDownload, signal: controller.signal }) }
  finally { process.off('SIGINT', abort); process.off('SIGTERM', abort) }
}

/** 输出服务实际状态和可选诊断信息；JSON 的 ok 与生命周期命令退出结果保持一致。 */
function printResult(value: unknown, json: boolean, ok = true): void {
  if (json) {
    console.log(JSON.stringify({ ok, ...((value as object) ?? {}) }))
    return
  }
  const status = value as { state?: string; serviceName?: string; definitionPath?: string; detail?: string }
  console.log(
    [
      `state: ${status.state ?? 'unknown'}`,
      status.serviceName ? `service: ${status.serviceName}` : undefined,
      status.definitionPath ? `definition: ${status.definitionPath}` : undefined,
      status.detail ? `detail: ${status.detail}` : undefined,
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

function parsePort(value: string | undefined): number | undefined {
  if (!value) return undefined
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

function cliError(message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = 'KEIKO_CLI_INVALID_ARGUMENTS'
  return error
}

/** npm 全局命令可能通过符号链接启动，需解析真实路径后判断是否为 CLI 主模块。 */
function isMainModule(): boolean {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

// SEA 的启动入口显式调用 runGatewayCli，导入这里时不得再启动第二次。
if (!isSea() && isMainModule()) {
  runGatewayCli().then((exitCode) => {
    if (exitCode !== 0) process.exitCode = exitCode
  })
}
