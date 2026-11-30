import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isKeikoDistributionBinary, isKeikoDistributionVersion } from '@keiko/protocol/gateway'
import type { GatewayLaunchCommand, KeikoDistributionFile, KeikoDistributionManifest, KeikoServiceBundleManifest, KeikoUpdateWorkerManifest } from '@keiko/protocol/gateway'
import { currentServiceBundle, readBinaryHeader, verifyServiceBundleDirectory } from './service-bundle.js'
import { assertUpdatePath, readUpdateJson, writeUpdateJson } from './web-update-state.js'
import { updateError } from './update-error.js'

export const UPDATE_WORKER_ENTRY = 'app/dist/update-worker.mjs'
const DESCRIPTION = 'worker-manifest.json'
const nodePath = process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node'
const launcherPath = 'bin/keiko-service.exe'

/** 创建独立协调器，只复制随附 Node、单文件协调器及 Windows 启动器，并核对每个副本的固定摘要。 */
export async function stageUpdateWorkerArtifact(
  bundle: { root: string; manifest: KeikoServiceBundleManifest }, artifact: string, appVersion?: string,
): Promise<{ command: GatewayLaunchCommand; windowsLauncher?: string }> {
  assertUpdatePath(artifact, true)
  const manifest = bundle.manifest
  const files = new Map(manifest.files.map((entry) => [entry.path, entry]))
  const node = files.get(nodePath)
  const entry = files.get(UPDATE_WORKER_ENTRY)
  const launcher = files.get(launcherPath)
  if (!node || !entry || process.platform === 'win32' && !launcher) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '完整包缺少独立协调器资源，请重新构建完整包。')
  }
  fs.mkdirSync(artifact, { mode: 0o700 })
  for (const resource of [node, entry, ...(launcher ? [launcher] : [])]) {
    const source = path.join(bundle.root, resource.path)
    const destination = path.join(artifact, resource.path)
    assertUpdatePath(source)
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
    // 支持同卷克隆时由文件系统复制元数据。其他文件系统回退到异步复制，避免卡住 Gateway 事件循环。
    await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
    if (process.platform !== 'win32') await fs.promises.chmod(destination, resource.mode)
    await verifyWorkerFile(destination, resource, resource.path !== UPDATE_WORKER_ENTRY, manifest.target)
  }
  const description: KeikoUpdateWorkerManifest = { schemaVersion: 1, kind: 'update-worker',
    serviceVersion: manifest.serviceVersion, ...(appVersion ? { appVersion } : {}), target: manifest.target,
    nodeVersion: manifest.node.version, node, entry, ...(launcher ? { windowsServiceLauncher: launcher } : {}) }
  writeUpdateJson(path.join(artifact, DESCRIPTION), description)
  return { command: { executable: path.join(artifact, node.path), args: [path.join(artifact, entry.path)] },
    ...(launcher ? { windowsLauncher: path.join(artifact, launcher.path) } : {}) }
}

/** 从实际入口派生副本目录。历史恢复仍接受从原操作完整副本启动的 CLI。 */
export function currentUpdateWorkerArtifact() {
  const script = process.argv[1]
  if (!script || path.basename(script) !== path.basename(UPDATE_WORKER_ENTRY)) {
    const bundle = currentServiceBundle()
    return bundle && { root: path.resolve(bundle.root), serviceVersion: bundle.manifest.serviceVersion,
      entry: bundle.manifest.cli, nodePath: bundle.manifest.node.path, description: undefined }
  }
  const root = path.resolve(path.dirname(script), '../..')
  const description = readWorkerDescription(root)
  if (path.resolve(script) !== path.join(root, UPDATE_WORKER_ENTRY) || description.nodeVersion !== process.versions.node ||
      fs.realpathSync(path.join(root, nodePath)) !== fs.realpathSync(process.execPath)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '独立协调器入口或 Node 身份与副本不一致。')
  }
  return { root, serviceVersion: description.serviceVersion, entry: description.entry.path, nodePath: description.node.path, description }
}

/** 核对副本与原操作的版本和路径。历史完整副本沿用原发行身份核对。 */
export async function verifyUpdateWorkerArtifact(worker: NonNullable<ReturnType<typeof currentUpdateWorkerArtifact>>, expectedVersion: string,
  options: { appVersion?: string; distribution?: KeikoDistributionManifest; recheck?: boolean } = {}): Promise<void> {
  if (worker.serviceVersion !== expectedVersion || worker.description && worker.description.appVersion !== options.appVersion) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '独立协调器与原操作的服务或应用版本不一致。')
  }
  const description = worker.description
  if (!description) {
    verifyServiceBundleDirectory(worker.root, options.distribution)
    return
  }
  for (const resource of [description.node, description.entry, ...(description.windowsServiceLauncher ? [description.windowsServiceLauncher] : [])]) {
    const filename = path.join(worker.root, resource.path)
    assertUpdatePath(filename)
    // 准备时已对独立副本核对摘要。本次进程只验证入口和文件元数据，显式恢复再核对副本字节。
    if (options.recheck) await verifyWorkerFile(filename, resource, resource.path !== UPDATE_WORKER_ENTRY, description.target)
    else if (fs.lstatSync(filename).size !== resource.size) throw updateError('KEIKO_UPDATE_STATE_INVALID', '独立协调器文件大小不符。')
  }
}

function readWorkerDescription(root: string): KeikoUpdateWorkerManifest {
  const value = readUpdateJson(path.join(root, DESCRIPTION)) as KeikoUpdateWorkerManifest | undefined
  const resource = (file: KeikoDistributionFile | undefined, expected: string) => file?.path === expected &&
    Number.isSafeInteger(file.size) && file.size > 0 && /^[a-f0-9]{64}$/.test(file.sha256) && [0o644, 0o755].includes(file.mode)
  if (!value || value.schemaVersion !== 1 || value.kind !== 'update-worker' || value.target !== `${process.platform}-${process.arch}` ||
      !isKeikoDistributionVersion(value.serviceVersion) || value.appVersion !== undefined && !isKeikoDistributionVersion(value.appVersion) ||
      typeof value.nodeVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.nodeVersion) ||
      !resource(value.node, nodePath) || !resource(value.entry, UPDATE_WORKER_ENTRY) ||
      (process.platform === 'win32' ? !resource(value.windowsServiceLauncher, launcherPath) : value.windowsServiceLauncher !== undefined)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '独立协调器副本描述无效。')
  }
  return value
}

async function verifyWorkerFile(file: string, resource: KeikoDistributionFile, native: boolean,
  target: KeikoServiceBundleManifest['target']): Promise<void> {
  assertUpdatePath(file)
  const stat = fs.lstatSync(file)
  if (stat.size !== resource.size || process.platform !== 'win32' && (stat.mode & 0o7777) !== resource.mode ||
      native && !isKeikoDistributionBinary(readBinaryHeader(file), target)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', `独立协调器文件类型、大小或权限不符：${resource.path}`)
  }
  const digest = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk)
  if (digest.digest('hex') !== resource.sha256) throw updateError('KEIKO_UPDATE_STATE_INVALID', `独立协调器文件摘要不符：${resource.path}`)
}
