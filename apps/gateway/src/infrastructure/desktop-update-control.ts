import path from 'node:path'
import type { KeikoDesktopOwner, KeikoDesktopUpdateExitRequest } from '@keiko/protocol/gateway'
import { desktopUpdateTransaction } from './desktop-update-state.js'
import { isUpdateProcessAlive, readUpdateJson, readUpdateOperation } from './web-update-state.js'
import { updateError } from './update-error.js'

/**
 * 独立协调器经私有运行记录请求宿主退出；只认已接受且已准备完成的同一候选/进程身份。
 * 不提供公开 HTTP 停机端点，不接收程序路径、下载 URL 或任意执行命令。
 */
export function desktopUpdateExitRequest(dataRoot: string, owner: KeikoDesktopOwner): KeikoDesktopUpdateExitRequest | undefined {
  const request = readUpdateJson(path.join(dataRoot, 'runtime/desktop-update-exit.json')) as KeikoDesktopUpdateExitRequest | undefined
  if (!request) return undefined
  if (request.version !== 1 || !/^[a-f0-9-]{36}$/.test(request.operationId) || !/^[a-f0-9]{64}$/.test(request.manifestSha256) ||
      !request.coordinator || !Number.isSafeInteger(request.coordinator.pid) || !/^[a-f0-9]{64}$/.test(request.coordinator.fingerprint)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面更新退出请求无效。')
  }
  if (request.launchId !== owner.launchId) return undefined
  const operation = readUpdateOperation(dataRoot)
  const transaction = desktopUpdateTransaction(dataRoot)
  if (!operation || operation.id !== request.operationId || operation.state !== 'running' || !transaction ||
      transaction.id !== operation.id || transaction.stage !== 'waiting_exit' ||
      transaction.installation.owner.launchId !== owner.launchId || operation.candidate?.manifest.kind !== 'desktop' ||
      operation.candidate.manifestSha256 !== request.manifestSha256 ||
      transaction.candidate.manifestSha256 !== request.manifestSha256 ||
      transaction.coordinator.pid !== request.coordinator.pid || transaction.coordinator.fingerprint !== request.coordinator.fingerprint ||
      !operation.processes.some((identity) => identity.pid === request.coordinator.pid && identity.fingerprint === request.coordinator.fingerprint)) return undefined
  if (!isUpdateProcessAlive(request.coordinator)) return undefined
  return request
}
