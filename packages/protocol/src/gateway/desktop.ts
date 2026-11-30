import type { KeikoDistributionTarget, KeikoSelectedDistribution, KeikoDistributionFile } from './distribution.js'
import type { GatewayStatusResponse } from './index.js'
import type { KeikoUpdateProcess } from './update.js'

/** 随桌面交付的宿主运行环境；系统框架不额外安装，Windows 自包含 .NET 固定精确版本。 */
export type KeikoDesktopHostRuntime = { kind: 'system'; minimumSystemVersion: string } | { kind: 'dotnet'; version: string }

/** 桌面启动的非敏感归属事实；随机启动标识及进程指纹共同绑定本次宿主/guardian。 */
export interface KeikoDesktopOwner {
  version: 1
  launchId: string
  appVersion: string
  host: KeikoUpdateProcess
  guardian: KeikoUpdateProcess
}

/** guardian 核验整棵进程树退出后写入的非敏感交接证据；不能仅凭 Gateway 根进程退出替换应用。 */
export interface KeikoDesktopExitRecord {
  version: 1
  owner: KeikoDesktopOwner
  graceful: boolean
  exitCode: number | null
  finishedAt: string
}

/** Windows 宿主及自包含运行环境的固定文件清单；服务树由自己的完整性描述负责，避免循环摘要。 */
export interface KeikoDesktopFilesManifest {
  schemaVersion: 1
  appVersion: string
  hostSourceSha256: string
  files: KeikoDistributionFile[]
}

/** 从真实安装及当前托管实例取得的更新归属，不接收页面提供的程序位置。 */
export interface KeikoDesktopInstallation {
  version: 1
  applicationRoot: string
  currentApplication: string
  /** 原应用身份摘要。历史记录未注明算法时沿用原文件树摘要。 */
  applicationSha256: string
  applicationFingerprint?: 'metadata-v1'
  dataRoot: string
  bundle: KeikoDesktopBundleManifest
  owner: KeikoDesktopOwner
  gateway: KeikoUpdateProcess
}

/** 桌面更新跨进程恢复事实；新候选可能开库后不自动降级，所有替换/启动动作先保存阶段意图。 */
export interface KeikoDesktopUpdateTransaction {
  version: 1
  id: string
  directory: string
  installation: KeikoDesktopInstallation
  candidate: KeikoSelectedDistribution
  coordinator: KeikoUpdateProcess
  startedAt: string
  stage: 'preparing' | 'prepared' | 'waiting_exit' | 'switching' | 'starting' | 'committing' | 'succeeded'
  candidateDirectory?: string
  /** macOS 与原 APP 同卷的候选和旧程序目录；Windows 候选由固定安装根及 appVersion 推导。 */
  stagedApplication?: string
  previousApplication?: string
  candidateMayHaveOpenedData: boolean
  launchRequested: boolean
  error?: { code: string; message: string }
}

/** 独立协调器请求当前 Gateway 通知宿主退出；仅包含已接受操作与启动身份，不携带 URL 或命令。 */
export interface KeikoDesktopUpdateExitRequest {
  version: 1
  operationId: string
  launchId: string
  manifestSha256: string
  coordinator: KeikoUpdateProcess
}

/** 桌面资源根的固定声明；新发行的 appVersion 与随附 serviceVersion 一致，历史安装仍保留各自真实版本。 */
export interface KeikoDesktopBundleManifest {
  schemaVersion: 1
  kind: 'desktop'
  appVersion: string
  serviceVersion: string
  hostSourceSha256: string
  hostRuntime: KeikoDesktopHostRuntime
  target: Exclude<KeikoDistributionTarget, 'linux-x64' | 'linux-arm64'>
  controlProtocol: { minimum: 1; maximum: 1 }
  serviceDirectory: 'service'
  /** 桌面发行源及默认渠道独立于服务 KEIKO_REGISTRY 和服务偏好。 */
  source: string
  channel: string
}

/** GUI 私有启动配置；路径由宿主校验规范化，代理白名单外不继承任意启动代码。 */
export interface KeikoDesktopConfiguration {
  version: 1
  dataRoot?: string
  executableSearchPaths?: string[]
  environment?: Partial<Record<'HTTP_PROXY' | 'HTTPS_PROXY' | 'NO_PROXY' | 'http_proxy' | 'https_proxy' | 'no_proxy', string>>
}

/** 原生宿主通过随附 CLI 私有管道取得的启动上下文；environment 可含代理凭据，禁止落盘或输出到诊断。 */
export interface KeikoDesktopLaunchContext {
  version: 1
  bundle: KeikoDesktopBundleManifest
  dataRoot: string
  stateDirectory: string
  leaseName: string
  /** 同一宿主重试及 guardian 交接时核对有效启动环境；不在运行中偷偷应用配置变更。 */
  contextSha256: string
  node: string
  cli: string
  cwd: string
  environment: Record<string, string>
  /** 仅在同时传入真实宿主/guardian PID 并核对后提供。 */
  owner?: KeikoDesktopOwner
  /** 已通过本地凭据认证的外部实例；连接它不取得生命周期所有权。 */
  existing?: { gateway: GatewayStatusResponse; process: KeikoUpdateProcess; url: string }
}

/** 私有 CLI 的外部凭据回执；仅供本机剪贴板操作，并与原连接的启动时间及进程指纹一起核验。 */
export interface KeikoDesktopExternalCredential {
  token: string
  instanceId: string
  pid: number
  startedAt: string
  processFingerprint: string
}

/** 本机桌面以 Bearer 创建的浏览器授权码；只在当前进程内保留 60 秒，绑定来源且仅可兑换一次。 */
export interface GatewayBrowserAuthorization {
  code: string
  expiresAt: string
  instanceId: string
}

/** 浏览器通过同源 POST 兑换 URL fragment 中的授权码，不需要预先持有 Gateway Token。 */
export interface RedeemGatewayBrowserAuthorizationInput {
  code: string
}

/** 单次兑换的凭据；浏览器仍通过 Bearer 请求头访问业务接口，凭据只保留在当前标签页。 */
export interface GatewayBrowserCredential {
  token: string
  instanceId: string
}

/** 私有 helper 生成的控制台地址及启动身份；URL fragment 仅携带一次性授权码。 */
export interface KeikoDesktopConsoleConnection {
  url: string
  instanceId: string
  pid: number
  startedAt: string
  processFingerprint: string
}

/** guardian 收口事件与 Gateway 消息区分，根进程退出不能替代整棵所属进程树退出。 */
export type KeikoDesktopGuardianEvent = KeikoDesktopEvent
  | { version: 1; type: 'tree-exited'; graceful: boolean; exitCode: number | null; launchId?: string }
  | { version: 1; type: 'lease-busy'; message: string }

/** guardian 向 Gateway 的继承管道命令；无公开 HTTP 停机端点，不携带任意执行命令。 */
export type KeikoDesktopCommand =
  | { version: 1; type: 'start'; owner: KeikoDesktopOwner; dataRoot: string }
  | { version: 1; type: 'stop'; launchId: string; requestId: string }
  | { version: 1; type: 'credential'; launchId: string; requestId: string }

/** Gateway 仅在私有管道输出消息；credential 必须直接复制到本机剪贴板，不写日志或状态文件。 */
export type KeikoDesktopEvent =
  | { version: 1; type: 'ready'; launchId: string; gateway: GatewayStatusResponse; process: KeikoUpdateProcess; url: string }
  | { version: 1; type: 'stopped'; launchId: string; requestId?: string; exitCode: number }
  | { version: 1; type: 'credential'; launchId: string; requestId: string; token: string }
  | { version: 1; type: 'update-exit'; launchId: string; operationId: string }
  | { version: 1; type: 'failure'; launchId?: string; requestId?: string; stage: 'handshake' | 'starting' | 'stopping' | 'credential'; code: string; message: string }

/** 运行时归属格式校验不证明进程存活；接收方须再核对真实 PID、启动指纹和管道端点。 */
export function isKeikoDesktopOwner(value: unknown): value is KeikoDesktopOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const owner = value as KeikoDesktopOwner
  const processIdentity = (item: KeikoUpdateProcess | undefined) => item && Number.isSafeInteger(item.pid) && item.pid > 0 &&
    typeof item.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(item.fingerprint)
  return owner.version === 1 && typeof owner.launchId === 'string' && /^[a-f0-9]{64}$/.test(owner.launchId) &&
    typeof owner.appVersion === 'string' && owner.appVersion.length <= 256 && Boolean(processIdentity(owner.host) && processIdentity(owner.guardian))
}
