import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { KeikoDesktopEnvironment, KeikoDesktopSigningMode, KeikoDistributionSourceId, KeikoUpdateChannel } from '@keiko/protocol/gateway'
import { isKeikoDistributionSourceId } from '@keiko/protocol/gateway'

/** 打包期写入资源目录的构建元数据；无该文件（本地开发）时回落到默认无签名状态。 */
export interface DesktopBuildMetadata {
  appVersion: string
  target: string
  signingMode: KeikoDesktopSigningMode
  channel: KeikoUpdateChannel
  source: KeikoDistributionSourceId
}

/** 桌面运行期固定环境上下文，隔离正式版（~/.keiko）与开发版（~/.keiko-dev）。 */
export interface DesktopRuntimeEnvironment {
  readonly environment: KeikoDesktopEnvironment
  readonly isPackaged: boolean
  readonly appDisplayName: string
  readonly userDataFolderName: string
  readonly appUserModelId: string
  readonly dataRoot: string
  readonly defaultPort: number
  readonly signingMode: KeikoDesktopSigningMode
  readonly defaultUpdateChannel: KeikoUpdateChannel
  readonly defaultUpdateSource: KeikoDistributionSourceId
  readonly assetsDirectory: string
  readonly gatewayCommand: { executable: string; cliPath: string; ripgrepPath?: string }
}

/**
 * 解析桌面运行环境：
 * - 正式安装包固定走 production（~/.keiko，端口 16369，userData = Keiko）；
 * - 本地 pnpm dev:desktop 走 development（~/.keiko-dev，端口 16370，userData = Keiko-Dev）；
 * - 两者使用独立目录、端口与单实例锁，可在同一台电脑并行运行互不干扰。
 */
export function resolveDesktopEnvironment(options: {
  isPackaged: boolean
  resourcesPath: string
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  appVersion?: string
}): DesktopRuntimeEnvironment {
  const argv = options.argv ?? process.argv
  const env = options.env ?? process.env
  const explicitDev = argv.includes('--keiko-env=development') || env.KEIKO_ENV === 'development'
  const environment: KeikoDesktopEnvironment = options.isPackaged ? 'production' : explicitDev || !options.isPackaged ? 'development' : 'production'
  const isDev = environment === 'development'
  const dataRoot = resolveStandardDataRoot(environment, env.KEIKO_HOME)
  const buildMeta = readBuildMetadata(options.isPackaged ? options.resourcesPath : undefined, options.appVersion ?? '0.0.0')
  const desktopRoot = resolveDevDesktopRoot()
  const assetsDirectory = options.isPackaged
    ? path.join(options.resourcesPath, 'assets')
    : path.join(desktopRoot, 'assets')

  const gatewayCommand = options.isPackaged
    ? resolvePackagedGatewayCommand(options.resourcesPath)
    : resolveDevelopmentGatewayCommand(desktopRoot)

  return {
    environment,
    isPackaged: options.isPackaged,
    appDisplayName: isDev ? 'Keiko (Dev)' : 'Keiko',
    userDataFolderName: isDev ? 'Keiko-Dev' : 'Keiko',
    appUserModelId: isDev ? 'cn.newrank.keiko.desktop.dev' : 'cn.newrank.keiko.desktop',
    dataRoot,
    defaultPort: isDev ? 16370 : 16369,
    signingMode: options.isPackaged ? buildMeta.signingMode : 'unsigned',
    defaultUpdateChannel: buildMeta.channel,
    defaultUpdateSource: buildMeta.source,
    assetsDirectory,
    gatewayCommand,
  }
}

/** 严格遵循仓库 storage-path.ts 的唯一数据根目录约定：KEIKO_HOME -> ~/.keiko / ~/.keiko-dev。 */
export function resolveStandardDataRoot(environment: KeikoDesktopEnvironment, keikoHome?: string): string {
  const trimmed = keikoHome?.trim()
  if (trimmed) {
    const expanded = trimmed === '~'
      ? os.homedir()
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed
    return path.resolve(expanded)
  }
  return path.join(os.homedir(), environment === 'development' ? '.keiko-dev' : '.keiko')
}

function readBuildMetadata(resourcesPath: string | undefined, fallbackVersion: string): DesktopBuildMetadata {
  const fallback: DesktopBuildMetadata = {
    appVersion: fallbackVersion,
    target: `${process.platform}-${process.arch}`,
    signingMode: 'unsigned',
    channel: inferChannelFromVersion(fallbackVersion),
    source: 'github',
  }
  if (!resourcesPath) return fallback
  const file = path.join(resourcesPath, 'desktop-build-meta.json')
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DesktopBuildMetadata>
    return {
      appVersion: typeof raw.appVersion === 'string' && raw.appVersion ? raw.appVersion : fallback.appVersion,
      target: typeof raw.target === 'string' && raw.target ? raw.target : fallback.target,
      signingMode: raw.signingMode === 'signed' ? 'signed' : 'unsigned',
      channel: raw.channel === 'alpha' || raw.channel === 'beta' || raw.channel === 'stable' ? raw.channel : fallback.channel,
      source: isKeikoDistributionSourceId(raw.source) ? raw.source : fallback.source,
    }
  } catch {
    return fallback
  }
}

function inferChannelFromVersion(version: string): KeikoUpdateChannel {
  const pre = version.split('-')[1]
  if (!pre) return 'stable'
  const head = pre.split('.')[0]
  return head === 'alpha' || head === 'beta' ? head : 'stable'
}

function resolveDevDesktopRoot(): string {
  // 编译后位于 apps/desktop/out/main/index.js，源码测试时位于 apps/desktop/src/main/env.ts
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(currentDir, '../..')
}

function resolvePackagedGatewayCommand(resourcesPath: string): { executable: string; cliPath: string; ripgrepPath?: string } {
  const serviceRoot = path.join(resourcesPath, 'service')
  const isWin = process.platform === 'win32'
  const executable = path.join(serviceRoot, isWin ? 'runtime/node.exe' : 'runtime/bin/node')
  const cliPath = path.join(serviceRoot, 'app/dist/cli.js')
  const ripgrepPath = path.join(serviceRoot, 'app/native-tools/ripgrep', isWin ? 'rg.exe' : 'rg')
  return { executable, cliPath, ripgrepPath }
}

function resolveDevelopmentGatewayCommand(desktopRoot: string): { executable: string; cliPath: string; ripgrepPath?: string } {
  const repoRoot = path.resolve(desktopRoot, '../..')
  const cliPath = path.join(repoRoot, 'apps/gateway/dist/cli.js')
  // 开发态使用本机兼容 Node（优先 KEIKO_DESKTOP_NODE，回退 PATH 中的 node）
  const executable = process.env.KEIKO_DESKTOP_NODE?.trim() || (process.platform === 'win32' ? 'node.exe' : 'node')
  const ripgrepPath = process.env.KEIKO_RG_PATH?.trim() || undefined
  return { executable, cliPath, ripgrepPath }
}
