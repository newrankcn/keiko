import path from 'node:path'
import { isKeikoDesktopOwner } from '@keiko/protocol/gateway'
import type { KeikoDesktopExitRecord, KeikoDesktopOwner } from '@keiko/protocol/gateway'
import { canonicalDesktopPath, verifyDesktopNativeOwner } from './desktop-context.js'
import { GatewayRuntimeMetadataStore, isGatewayProcessAlive } from './gateway-runtime/index.js'
import { isUpdateProcessAlive, writeUpdateJson } from './web-update-state.js'

/**
 * 只接受真实 guardian 子 helper 的退出交接；原生端先确认进程组/Job 为空，再调用本入口。
 * 此处不打开业务库，补核原实例不再存活，并把完整启动身份与退出事实原子写入私有运行目录。
 */
export function recordDesktopTreeExit(dataRoot: string, owner: KeikoDesktopOwner, graceful: boolean, exitCode: number | null): void {
  if (!isKeikoDesktopOwner(owner) || owner.guardian.pid !== process.ppid || !isUpdateProcessAlive(owner.guardian) ||
      typeof graceful !== 'boolean' || exitCode !== null && (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 0xffffffff)) {
    throw new Error('桌面退出交接的 guardian 身份或结果无效。')
  }
  verifyDesktopNativeOwner(owner)
  dataRoot = canonicalDesktopPath(dataRoot)
  const runtime = new GatewayRuntimeMetadataStore(path.join(dataRoot, 'runtime')).read()
  if (runtime?.desktopOwner?.launchId === owner.launchId && isGatewayProcessAlive(runtime)) throw new Error('原 Gateway 尚未确认退出，不能记录进程树收口。')
  const record: KeikoDesktopExitRecord = { version: 1, owner, graceful, exitCode, finishedAt: new Date().toISOString() }
  writeUpdateJson(path.join(dataRoot, 'runtime/desktop-exit.json'), record)
}
