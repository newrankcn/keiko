import type { KeikoSelectedDistribution } from './distribution.js'
import type { KeikoUpdateProcess, GatewayInstalledConfiguration } from './update.js'

/** 同一协调器也可能顺序取得多次锁；claimId 区分每次持有，旧记录可缺失但不能冒充新一次持有。 */
export interface KeikoServiceOperationOwner extends KeikoUpdateProcess {
  claimId?: string
}

/** 安装锁下单个子命令的启动事实；process=null 表示 spawn 结果未知，不能自动释放安装锁。 */
export interface KeikoServiceOperationChild {
  version: 1
  coordinator: KeikoServiceOperationOwner
  process: KeikoUpdateProcess | null
  /** Unix 独立资源命令的进程组；根进程已退出也须确认组为空才能清理资源或接管锁。 */
  processGroupId?: number
}

/** 新完整包的独立程序安装记录；不接受旧 SEA 标记，不把程序目录置于业务数据根内。 */
export interface KeikoServiceInstallation {
  schemaVersion: 1
  managedBy: 'keiko-service-install-v1'
  sourceType: 'oss-distribution'
  installDir: string
  binDir: string
  current: KeikoSelectedDistribution
  installedAt: string
  /** 显式注册过服务时保存实际数据根；只有 CLI 时省略，更新不能擅自注册服务。 */
  dataRoot?: string
  runtimeVerified: boolean
}

/** 安装/更新跨文件与系统服务的恢复记录；各外部动作前先落盘意图，不承诺跨组件原子提交。 */
export interface KeikoServiceInstallTransaction {
  schemaVersion: 1
  id: string
  installDir: string
  startedAt: string
  stage: 'preparing' | 'prepared' | 'stopping' | 'switching' | 'starting' | 'committing' | 'succeeded' | 'failed'
  candidate: KeikoSelectedDistribution
  previous?: KeikoServiceInstallation
  next: KeikoServiceInstallation
  service?: GatewayInstalledConfiguration & { scope?: 'user' | 'system'; enabled: boolean }
  /** 首次显式安装可请求注册；常规更新不能为原本未注册的安装创建服务。 */
  registerService: boolean
  requestedDataRoot?: string
  requestedScope?: 'user' | 'system'
  coordinator: KeikoUpdateProcess
  /** 已尝试运行候选后禁止未经数据兼容检查自动回退旧程序。 */
  candidateMayHaveOpenedData: boolean
  error?: { code: string; message: string }
}

/** 完整卸载的私有恢复记录；程序清单固定后只删除仍匹配的文件，业务数据不进入删除清单。 */
export interface KeikoServiceUninstallOperation {
  schemaVersion: 1
  id: string
  directory: string
  installation: KeikoServiceInstallation
  caller: KeikoUpdateProcess
  coordinator?: KeikoUpdateProcess
  startedAt: string
  stage: 'prepared' | 'unregistering' | 'waiting' | 'removing' | 'succeeded' | 'failed'
  scope?: 'user' | 'system'
  /** 新记录用已发布版本的路径和大小。保留中断中的历史 SHA-256 记录，不能放宽其原删除条件。 */
  files: ({ path: string; sha256: string; size?: never } | { path: string; size: number; sha256?: never })[]
  directories: string[]
  error?: { code: string; message: string }
}

/** 程序根中的卸载门禁；详细记录和独立运行环境位于程序根及业务数据根之外。 */
export interface KeikoServiceUninstallMarker {
  schemaVersion: 1
  id: string
  directory: string
}
