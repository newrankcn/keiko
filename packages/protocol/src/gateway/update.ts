import type { GatewayLaunchCommand } from './native.js'
import type { KeikoRelease } from './release.js'
import type { KeikoDistributionSourceId, KeikoDistributionTarget, KeikoSelectedDistribution } from './distribution.js'

/** 直接安装 CLI 的归属记录；产物保持不可变，凭据不得写入本记录。 */
export interface KeikoDirectInstallation {
  schemaVersion: 1
  managedBy: 'keiko-direct-install-v1'
  installDir: string
  binDir: string
  platform: 'darwin' | 'linux' | 'win32'
  arch: 'x64' | 'arm64'
  current: { version: string; digest: string }
  channel: string
  registry: string
}

/** 页面可选择的更新通道；OSS 读取同名渠道指针，历史 CLI 仍兼容 npm dist-tag 语义。 */
export type KeikoUpdateChannel = 'stable' | 'beta' | 'alpha'

/** 系统设置快照；通道为 string 以支持 CLI 保存的自定义 tag。 */
export interface SystemSettings {
  channel: string
  currentVersion: string
  /** 实际检查源，不含凭据。 */
  registry: string
  /** 命中的官方预置发行源标识；使用自定义第三方镜像或普通 npm 安装时省略。 */
  source?: KeikoDistributionSourceId
  /** 更新归属独立于版本；普通 npm 不从 OSS 自动接管，旧 SEA 继续明确标识。 */
  sourceType?: 'oss-distribution' | 'legacy-oss' | 'npm'
  product?: 'service' | 'desktop'
  target?: KeikoDistributionTarget
  /** 随附服务的真实版本供内部核验；桌面页面统一展示 currentVersion 应用版本。 */
  currentServiceVersion?: string
  /** 系统更新偏好文件的乐观锁修订令牌（不透明字符串，回传至 If-Match）。 */
  revision?: string
}

/** 页面允许保存的更新偏好；至少提供通道或官方预置发行源其中一项。 */
export interface UpdateSystemSettingsInput {
  channel?: KeikoUpdateChannel
  /** 仅允许在官方预置发行源（github / newrankcn）之间切换；自定义镜像须通过 CLI 或环境变量配置。 */
  source?: KeikoDistributionSourceId
}

/** 一次只读更新检查；完整包附带固定候选，旧 SEA 只查新版信息，普通 npm 不查询远端。 */
export interface KeikoUpdateCheckResult extends SystemSettings {
  latestVersion: string
  status: 'update_available' | 'up_to_date' | 'current_ahead' | 'manual_update'
  checkedAt: string
  /** 目标版本的实际发布时间；registry 未提供合法时间时省略，不以构建时间代替。 */
  publishedAt?: string
  /** 未提供或格式无效的说明省略；不影响版本比较与更新。 */
  releaseNotes?: KeikoRelease
  candidate?: KeikoSelectedDistribution
  reason?: string
}

/** 页面确认的目标与来源快照；变化时要求重新检查，不静默改装其他版本。 */
export interface ApplyKeikoUpdateInput {
  targetVersion: string
  channel: string
  registry: string
  /** 新完整包必须提交已查看的完整身份；服务端仍从可信源重查，不执行页面指定的路径。 */
  candidate?: KeikoSelectedDistribution
}

/** 更新偏好；页面即时保存通道与预置源，CLI 完整更新后保存，registry 记录当次实际源。 */
export interface KeikoUpdatePreferences {
  version: 1
  channel: string
  /** 当次源快照；旧值继续可读，但不覆盖环境或默认 OSS 源。 */
  registry: string
  /** 显式选择的官方预置发行源；省略时兼容旧偏好文件并回退安装记录或默认源。 */
  source?: KeikoDistributionSourceId
  sourceType?: SystemSettings['sourceType']
}

/** 已安装服务的非敏感配置快照；凭据只记录路径，摘要用于阻止更新期间的配置覆盖。 */
export interface GatewayInstalledConfiguration {
  /** 普通 npm 服务登记的 rg 绝对路径；完整包使用随附且核验过的路径。 */
  ripgrepPath?: string
  dataRoot: string
  environment: 'production' | 'development'
  host: string
  port: number
  gatewayTokenFile: string
  launchCommand: GatewayLaunchCommand
  version: string
  /** 源码服务省略摘要；同版本但资源不同仍需切换到已校验的新产物。 */
  nativeDigest?: string
  running: boolean
  runningVersion?: string
  runningExecutable?: string
  /** Linux 系统服务的运行账号；省略时为用户级服务。 */
  runAsUser?: string
  /** 服务定义及待应用原生版本的摘要；固定入口升级时仍可校验交接期间配置未变化。 */
  definitionHash: string
}

/** 一键更新结果；失败时同样返回已知状态，CLI 与 Gateway 不构成跨组件事务。 */
export interface KeikoUpdateResult {
  channel: string
  /** 本次查询和安装共用的仓库；解析仓库前发生错误时省略。 */
  registry?: string
  previousVersion: string
  targetVersion?: string
  cliVersion: string | null
  cliUpdated: boolean
  gateway: {
    installed: boolean | null
    version: string | null
    running: boolean | null
    /** 运行中的版本可能与待启动定义不同；无法确认时为 null。 */
    runningVersion: string | null
    updated: boolean
    state?: string
    /** 正在运行的 Gateway 本机访问地址；通配监听转换为回环地址，不推测公网映射。 */
    url?: string
  }
}

/** 由安装入口登记的更新来源；历史 npm 记录仅用于识别迁移需求，不再执行 npm 更新。 */
export type KeikoUpdateLauncher = { version: 1 } & (
  | { kind: 'direct'; installDir: string }
  | { kind: 'npm'; packageRoot: string; node: string; prefix: string }
)

/** 进程指纹绑定稳定启动事实，防止复用 PID 被误认成更新进程；实际可执行路径由归属核验另查。 */
export interface KeikoUpdateProcess {
  pid: number
  fingerprint: string
  /** 第 2 版使用稳定启动事实；旧记录缺失时不能把算法差异当作原进程退出。 */
  fingerprintVersion?: 2
}

/** 独立系统任务的实际作用域；原账号和查询作用域固定落盘，Gateway 重启后不能按当前环境猜测。 */
export interface KeikoUpdateTaskContext {
  version: 1
  scope: 'user' | 'system'
  /** Linux 系统任务仍以原安装账号执行；其他平台及用户任务不保存 UID。 */
  uid?: number
}

/** 更新阶段按执行顺序排列；仅表示已进入的步骤，不推算下载量或整体完成百分比。 */
export const KEIKO_UPDATE_STAGES = ['preparing', 'checking', 'installing', 'staging', 'restarting', 'verifying'] as const
export type KeikoUpdateStage = typeof KEIKO_UPDATE_STAGES[number]

/** 阶段开始时间由执行器记录；下一阶段或操作结束时间确定本阶段耗时，未执行的阶段不记录。 */
export interface KeikoUpdateProgress {
  stage: KeikoUpdateStage
  startedAt: string
}

/** 最近一次页面更新；执行结果与进程是否真正退出分开记录，不承诺跨组件回滚。 */
export interface KeikoUpdateOperation {
  version: 1
  id: string
  idempotencyKey: string
  channel: string
  registry: string
  previousGatewayVersion: string
  /** 页面确认后固定的完整安装版本。 */
  targetVersion: string
  /** 接受后贯穿独立执行器与事务恢复；不再按渠道重新选择版本。 */
  candidate?: KeikoSelectedDistribution
  startedAt: string
  finishedAt?: string
  state: 'running' | 'succeeded' | 'failed' | 'interrupted'
  processes: KeikoUpdateProcess[]
  /** spawn 与进程登记之间崩溃时保留未知事实，禁止误判安全退出。 */
  pendingSpawns: string[]
  /** 按实际执行顺序保存，跨服务重启保留。 */
  progress: KeikoUpdateProgress[]
  result?: KeikoUpdateResult
  error?: { code: string; message: string }
}

/** 在线更新前活跃会话与后台任务只读摘要；供页面提示软排空影响及阻断状态。 */
export interface KeikoUpdateActiveWorkSummary {
  /** 可在更新重启后自动恢复的活跃会话数（running / pending / waiting_approval / waiting_input / interrupted）。 */
  resumableRuns: number
  /** 当前等待用户审批或提问回答的会话数。 */
  waitingRuns: number
  /** 当前正在物理执行中的有副作用工具或 Code Mode 脚本数（软排空将尽量等待其完成）。 */
  sideEffectingTools: number
  /** 队列中尚未执行的待发输入条数（本地与渠道）。 */
  queuedInputs: number
  /** 正在执行删除等阻断更新的后台管理 Job 数（大于 0 时禁止更新）。 */
  blockingJobs: number
}

/** 页面更新能力与最近结果；active 包括已写终态但进程尚未退出的收尾阶段。 */
export interface KeikoUpdateStatus {
  supported: boolean
  reason?: string
  active: boolean
  operation: KeikoUpdateOperation | null
  /** 当前实例进行中的会话与阻断任务摘要；读取异常时省略，不阻断状态查询。 */
  activeWork?: KeikoUpdateActiveWorkSummary
}
