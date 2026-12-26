import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses'

const buildDir = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(buildDir, '..')

/**
 * electron-builder afterPack 钩子：
 * 1. 写入 desktop-build-meta.json，固化构建签名模式（signed / unsigned）与目标平台，供运行时更新器自适应；
 * 2. 通过 @electron/fuses 加固 Electron 二进制（禁用 RunAsNode、NODE_OPTIONS、远程调试参数，启用 ASAR 校验）；
 * 3. macOS 下为随附 resources/service 内的 Mach-O 二进制签名（无正式证书时自动 ad-hoc 签名，满足 Apple Silicon 运行要求）。
 * @param {import('electron-builder').AfterPackContext} context 打包上下文
 */
export default async function afterPack(context) {
  const platform = context.electronPlatformName
  const arch = archName(context.arch)
  const target = `${platform}-${arch}`
  const isMac = platform === 'darwin'
  const appPath = isMac
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
    : context.appOutDir
  const resourcesDir = isMac ? path.join(appPath, 'Contents', 'Resources') : path.join(appPath, 'resources')
  const executablePath = isMac
    ? appPath
    : path.join(appPath, `${context.packager.appInfo.productFilename}.exe`)

  const signingMode = resolveSigningMode(platform)
  const buildMeta = {
    schemaVersion: 1,
    appVersion: context.packager.appInfo.version,
    target,
    signingMode,
    channel: process.env.KEIKO_DESKTOP_CHANNEL || inferChannel(context.packager.appInfo.version),
    source: process.env.KEIKO_DESKTOP_SOURCE || 'github',
    builtAt: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(resourcesDir, 'desktop-build-meta.json'), `${JSON.stringify(buildMeta, null, 2)}\n`, 'utf8')

  await flipFuses(executablePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  })

  if (isMac) {
    const serviceDir = path.join(resourcesDir, 'service')
    if (fs.existsSync(serviceDir)) {
      signMacServiceMachO(serviceDir, signingMode === 'signed' ? process.env.CSC_NAME : undefined)
    }
    // 无正式证书时对整个 .app 补做 ad-hoc 签名，确保在 Apple Silicon 上直接通过内核签名检查。
    if (signingMode === 'unsigned') {
      execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
    }
  }
}

function resolveSigningMode(platform) {
  if (platform === 'darwin') {
    const hasCert = Boolean(process.env.CSC_LINK || process.env.CSC_NAME)
    const hasNotarize = Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID)
    return hasCert && hasNotarize ? 'signed' : 'unsigned'
  }
  if (platform === 'win32') {
    return process.env.CSC_LINK || process.env.WIN_CSC_LINK ? 'signed' : 'unsigned'
  }
  return 'unsigned'
}

function inferChannel(version) {
  const pre = version.split('-')[1]
  if (!pre) return 'stable'
  const id = pre.split('.')[0]
  return id === 'alpha' || id === 'beta' ? id : 'stable'
}

function archName(archEnum) {
  // builder-util Arch: 0=ia32, 1=x64, 2=armv7l, 3=arm64, 4=universal
  if (archEnum === 3 || archEnum === 'arm64') return 'arm64'
  if (archEnum === 1 || archEnum === 'x64') return 'x64'
  return String(archEnum)
}

function signMacServiceMachO(serviceDir, identity) {
  const nodeEntitlements = path.join(desktopRoot, 'macos', 'node.entitlements.plist')
  const files = collectMachOFiles(serviceDir)
  for (const file of files) {
    const isNode = file.endsWith(path.join('runtime', 'bin', 'node'))
    const args = ['--force']
    if (identity) {
      args.push('--options', 'runtime', '--timestamp', '--sign', identity)
    } else {
      args.push('--sign', '-')
    }
    if (isNode && fs.existsSync(nodeEntitlements)) {
      args.push('--entitlements', nodeEntitlements)
    }
    args.push(file)
    execFileSync('codesign', args, { stdio: 'inherit' })
  }
}

function collectMachOFiles(dir, result = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectMachOFiles(fullPath, result)
      continue
    }
    if (!entry.isFile()) continue
    const fd = fs.openSync(fullPath, 'r')
    try {
      const header = Buffer.alloc(4)
      if (fs.readSync(fd, header, 0, 4, 0) === 4) {
        const magic = header.readUInt32LE(0)
        if (magic === 0xfeedfacf || magic === 0xbebafeca) {
          result.push(fullPath)
        }
      }
    } finally {
      fs.closeSync(fd)
    }
  }
  return result
}
