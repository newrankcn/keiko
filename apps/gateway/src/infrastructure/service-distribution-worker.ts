import path from 'node:path'
import type { KeikoServiceInstallation, KeikoUpdateOperation, KeikoUpdateResult } from '@keiko/protocol/gateway'
import { assertSelectedDistribution } from './distribution-client.js'
import { applyServiceDistribution } from './service-install-transaction.js'
import { assertServiceInstallation, readServiceInstallation } from './service-installation.js'
import { readUpdateJson, reportUpdateStage } from './web-update-state.js'
import { updateError } from './update-error.js'
import { discoverGatewayService } from './service-manager/discovery.js'

/**
 * 在独立系统任务内执行新完整服务更新；复制的运行时与代码不随 Gateway 停止或版本切换消失。
 * 安装位置来自服务端保存的私有快照，候选来自已接受操作；不重新解析渠道、不接受页面指定程序路径。
 */
export async function applyServiceDistributionOperation(dataRoot: string, directory: string,
  operation: KeikoUpdateOperation): Promise<KeikoUpdateResult> {
  const candidate = operation.candidate
  if (!candidate) throw updateError('KEIKO_UPDATE_STATE_INVALID', '完整服务更新缺少固定候选。')
  assertSelectedDistribution(candidate)
  const saved = readUpdateJson(path.join(directory, 'installation.json')) as KeikoServiceInstallation
  assertServiceInstallation(saved)
  const current = readServiceInstallation(saved.installDir)
  if (!current || current.current.manifestSha256 !== saved.current.manifestSha256 || current.binDir !== saved.binDir ||
      current.dataRoot !== dataRoot || saved.dataRoot !== dataRoot || current.current.manifest.serviceVersion !== operation.previousGatewayVersion ||
      candidate.manifest.kind !== 'service' || candidate.manifest.serviceVersion !== operation.targetVersion ||
      candidate.source !== operation.registry || candidate.channel !== operation.channel) {
    throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '已登记安装或候选身份已变化；保留原程序，请重新核对。')
  }
  const controller = new AbortController()
  const abort = () => controller.abort(updateError('KEIKO_UPDATE_INTERRUPTED', '更新已中断；固定候选及恢复记录保留。'))
  const deadline = Date.parse(operation.startedAt) + 60 * 60_000
  const timer = setTimeout(abort, Math.max(0, deadline - Date.now()))
  process.on('SIGINT', abort)
  process.on('SIGTERM', abort)
  try {
    reportUpdateStage('checking')
    const service = discoverGatewayService(dataRoot, { explicitDataRoot: true })
    const record = await applyServiceDistribution(candidate, { installDir: current.installDir, binDir: current.binDir,
      dataRoot, ...(service.scope ? { scope: service.scope } : {}), signal: controller.signal })
    return { channel: candidate.channel, registry: candidate.source, previousVersion: operation.previousGatewayVersion,
      targetVersion: candidate.manifest.serviceVersion, cliVersion: record.current.manifest.serviceVersion,
      cliUpdated: current.current.manifestSha256 !== record.current.manifestSha256,
      gateway: { installed: Boolean(record.dataRoot), version: record.dataRoot ? record.current.manifest.serviceVersion : null,
        running: record.runtimeVerified, runningVersion: record.runtimeVerified ? record.current.manifest.serviceVersion : null,
        updated: Boolean(record.dataRoot) } }
  } finally {
    clearTimeout(timer)
    process.removeListener('SIGINT', abort)
    process.removeListener('SIGTERM', abort)
  }
}
