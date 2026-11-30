import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { KeikoDesktopBundleManifest, KeikoDesktopFilesManifest, KeikoDistributionManifest } from '@keiko/protocol/gateway'
import { isKeikoDistributionBinary, isKeikoDistributionPath, isKeikoDistributionVersion } from '@keiko/protocol/gateway'
import { currentServiceBundle, readBinaryHeader, verifyServiceBundleDirectory, verifyServiceBundleLayout } from './service-bundle.js'
import { directRegistry, normalizeDirectChannel } from './registry-download.js'

/** 随附服务只从固定父目录识别桌面发行，不能由环境把普通服务伪装成应用。 */
export function currentDesktopBundle(): KeikoDesktopBundleManifest | undefined {
  const service = currentServiceBundle()
  if (!service || path.basename(service.root) !== 'service') return undefined
  return readDesktopBundle(path.dirname(service.root), service.manifest.serviceVersion, service.manifest.target)
}

/** 独立更新协调器核验候选完整应用资源根；不执行宿主、不打开业务数据库。 */
export function verifyDesktopBundleDirectory(resources: string, expected: KeikoDistributionManifest): KeikoDesktopBundleManifest {
  if (expected.kind !== 'desktop') throw new Error('桌面候选必须来自应用发行清单。')
  const service = verifyServiceBundleDirectory(path.join(resources, 'service'), expected)
  const bundle = readDesktopBundle(resources, service.serviceVersion, service.target)
  if (!bundle || bundle.appVersion !== expected.appVersion || bundle.hostSourceSha256 !== expected.hostSourceSha256 ||
      JSON.stringify(bundle.hostRuntime) !== JSON.stringify(expected.hostRuntime)) throw new Error('完整应用的宿主或运行环境与发行清单不符。')
  if (bundle.target.startsWith('win32-')) {
    verifyServiceBundleLayout(path.join(resources, 'service'), service)
    verifyDesktopHostFiles(path.dirname(resources), expected.hostFilesSha256)
    if (!isKeikoDistributionBinary(readBinaryHeader(path.join(path.dirname(resources), 'Keiko.exe')), bundle.target)) throw new Error('Windows 桌面宿主架构不匹配。')
  }
  return bundle
}

/** Windows 签名 EXE 不封存随附 DLL；校验宿主清单自身摘要，并按 lstat 核对文件存在性、类型、大小与无未登记资源。 */
export function verifyDesktopHostFiles(application: string, expectedSha256?: string): void {
  const file = path.join(application, 'resources/keiko-desktop-files.json')
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) throw new Error('桌面宿主文件清单无效。')
  const bytes = fs.readFileSync(file)
  if (expectedSha256 && crypto.createHash('sha256').update(bytes).digest('hex') !== expectedSha256) throw new Error('桌面宿主文件清单摘要不匹配。')
  const value = JSON.parse(bytes.toString('utf8')) as KeikoDesktopFilesManifest
  if (!value || value.schemaVersion !== 1 || !isKeikoDistributionVersion(value.appVersion) ||
      !/^[a-f0-9]{64}$/.test(value.hostSourceSha256) || !Array.isArray(value.files) || !value.files.length || value.files.length > 100_000) {
    throw new Error('桌面宿主文件清单格式无效。')
  }
  const description = JSON.parse(fs.readFileSync(path.join(application, 'resources/keiko-desktop.json'), 'utf8')) as KeikoDesktopBundleManifest
  if (description.appVersion !== value.appVersion || description.hostSourceSha256 !== value.hostSourceSha256) throw new Error('桌面宿主文件清单与应用身份不一致。')
  const remaining = new Map<string, number>()
  const folded = new Set<string>()
  for (const entry of value.files) {
    if (!entry || !isKeikoDistributionPath(entry.path) || entry.path.startsWith('resources/service/') ||
        entry.path === 'resources/keiko-desktop-files.json' || folded.has(entry.path.toLowerCase()) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('桌面宿主清单包含非法路径或摘要。')
    folded.add(entry.path.toLowerCase())
    remaining.set(entry.path, entry.size)
  }
  if (!remaining.has('Keiko.exe') || !remaining.has('resources/keiko-desktop.json')) throw new Error('桌面宿主清单缺少必要文件。')
  const visit = (relative: string) => {
    for (const member of fs.readdirSync(path.join(application, relative))) {
      const name = relative ? relative + '/' + member : member
      if (name === 'resources/service') continue
      const info = fs.lstatSync(path.join(application, name))
      if (info.isDirectory() && !info.isSymbolicLink()) visit(name)
      else if (!info.isFile() || info.isSymbolicLink() || name !== 'resources/keiko-desktop-files.json' &&
          (info.size !== remaining.get(name) || !remaining.delete(name))) {
        throw new Error('桌面应用包含清单外资源：' + name)
      }
    }
  }
  visit('')
  if (remaining.size) throw new Error('桌面宿主文件清单存在缺失文件。')
}

function readDesktopBundle(resources: string, serviceVersion: string, target: string): KeikoDesktopBundleManifest | undefined {
  const file = path.join(resources, 'keiko-desktop.json')
  let bytes: string
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) throw new Error('桌面发行描述必须为普通小型文件。')
    bytes = fs.readFileSync(file, 'utf8')
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const value = JSON.parse(bytes) as KeikoDesktopBundleManifest
  if (!value || value.schemaVersion !== 1 || value.kind !== 'desktop' || !isKeikoDistributionVersion(value.appVersion) ||
      typeof value.hostSourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.hostSourceSha256) ||
      (value.target?.startsWith('win32-') ? value.hostRuntime?.kind !== 'dotnet' || !/^\d+\.\d+\.\d+$/.test(value.hostRuntime.version)
        : value.hostRuntime?.kind !== 'system' || !/^\d+\.\d+\.\d+$/.test(value.hostRuntime.minimumSystemVersion)) ||
      value.serviceVersion !== serviceVersion || value.target !== target || value.target.startsWith('linux-') ||
      value.serviceDirectory !== 'service' || value.controlProtocol?.minimum !== 1 || value.controlProtocol.maximum !== 1 ||
      typeof value.source !== 'string' || directRegistry(value.source) !== value.source ||
      typeof value.channel !== 'string' || normalizeDirectChannel(value.channel) !== value.channel) {
    throw new Error('桌面发行版本、目标或控制协议与随附服务不匹配，请重新安装完整应用。')
  }
  return value
}
