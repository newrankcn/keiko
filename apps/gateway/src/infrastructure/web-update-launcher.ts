import fs from 'node:fs'
import path from 'node:path'
import { isSea } from 'node:sea'
import type { KeikoUpdateLauncher, GatewayLaunchCommand } from '@keiko/protocol/gateway'
import { directArtifactRoot, readDirectInstallation, resolveDirectInstallation } from './direct-installation.js'
import { currentNativeArtifactRoot, readNativeArtifact } from './service-manager/native-artifact.js'
import { updateError } from './update-support.js'
import { assertUpdatePath, readUpdateJson, writeUpdateJson } from './web-update-state.js'

/** 安装来源只记录位置，页面永远不能指定待执行命令。 */
export function saveUpdateLauncher(dataRoot: string, launcher: KeikoUpdateLauncher): void {
  if (process.platform === 'linux' && process.geteuid?.() === 0) return
  writeUpdateJson(path.join(dataRoot, 'config/update-launcher.json'), launcher)
}

/** 手动 gateway install 只登记直接安装来源；旧 npm 安装须先迁移。 */
export async function registerUpdateLauncher(dataRoot: string): Promise<void> {
  if (!isSea() || (process.platform === 'linux' && process.geteuid?.() === 0)) return
  const direct = resolveDirectInstallation(currentNativeArtifactRoot())
  if (direct) { saveUpdateLauncher(dataRoot, { version: 1, kind: 'direct', installDir: direct.installDir }); return }
}

/** 从私有来源记录重新验证命令归属；不接受 link、未知平台或其他用户拥有的安装。 */
export function resolveWebUpdateLauncher(dataRoot: string): { command: GatewayLaunchCommand; env: NodeJS.ProcessEnv } {
  const sourceFile = path.join(dataRoot, 'config/update-launcher.json')
  const source = readUpdateJson(sourceFile) as KeikoUpdateLauncher | undefined
  if (!source || source.version !== 1) throw unsupported('安装尚未登记更新入口，请先在终端执行一次新版 keiko update 或 gateway install --force。')
  if (source.kind === 'npm') throw unsupported('更新已改为 OSS 分发；当前为旧 npm 安装，请先移除 npm 命令入口并通过 OSS 安装脚本迁移，保留 Gateway 数据目录。')
  if (source.kind !== 'direct') throw unsupported('未知的 CLI 安装方式。')
  const owned = (file: string, write = false) => {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw unsupported('更新来源路径无效。')
    assertUpdatePath(file, fs.statSync(file).isDirectory())
    const stat = fs.statSync(file)
    if (process.platform !== 'win32' && stat.uid !== process.geteuid?.()) {
      throw unsupported('安装不属于当前服务账号，请使用原账号在终端更新。')
    }
    fs.accessSync(file, fs.constants.R_OK | (write ? fs.constants.W_OK : 0))
  }
  owned(sourceFile)
  owned(source.installDir, true)
  const record = readDirectInstallation(source.installDir)
  if (!record) throw unsupported('直接安装归属不可确认。')
  owned(record.binDir, true)
  const root = directArtifactRoot(record)
  const manifest = readNativeArtifact(root)
  const executable = path.join(root, manifest.executable)
  fs.accessSync(executable, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK)
  return { command: { executable, args: [] }, env: { ...process.env } }
}

function unsupported(message: string): Error {
  return updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', message)
}
