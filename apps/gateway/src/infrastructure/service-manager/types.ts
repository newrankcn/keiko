import type { GatewayLaunchCommand, GatewayState } from '@keiko/protocol/gateway'

export type { GatewayLaunchCommand } from '@keiko/protocol/gateway'

/** 支持的服务管理器平台。 */
export type GatewayServicePlatform = 'darwin' | 'linux' | 'win32'

/** Linux systemd 服务作用域；root 默认使用系统级服务，其他用户使用用户级服务。 */
export type GatewayLinuxServiceScope = 'user' | 'system'

/** Linux 系统级 Gateway 的运行身份；安装进程可为 root，但服务应显式降权。 */
export interface GatewaySystemdServiceUser {
  username: string
  uid: number
  gid: number
  homeDir: string
}

/** 服务管理器对安装、进程和应用层状态的统一投影。 */
export type GatewayServiceState =
  | 'not_installed'
  | 'installed_stopped'
  | 'running_not_ready'
  | 'running'

/** 平台命令执行结果；命令失败不会把 stderr 当作异常堆栈传播。 */
export interface GatewayServiceCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

/** 可注入的命令执行器，生产环境使用 execFile，测试使用确定性替身。 */
export type GatewayServiceCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<GatewayServiceCommandResult>

/** 可注入的 Gateway 健康/状态探针响应。 */
export interface GatewayProbeResponse {
  ok: boolean
  json(): Promise<unknown>
}

/** 可注入的 Gateway 健康/状态探针。 */
export type GatewayProbe = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<GatewayProbeResponse>

/** GatewayServiceManager 构造参数。 */
export interface GatewayServiceManagerOptions {
  /** Gateway 数据根目录；服务定义不得依赖安装命令退出后的当前目录。 */
  dataRoot: string
  /** 构建后的 Gateway 进程入口绝对路径。 */
  entrypoint?: string
  /** Node.js 可执行文件，默认使用当前进程的 Node。 */
  nodeExecutable?: string
  /** 独立程序的启动命令；提供时优先于 Node + entrypoint。 */
  launchCommand?: GatewayLaunchCommand
  /** 完整服务包随附的 Windows GUI 托管器绝对路径；不要求 SEA 或桌面应用。 */
  windowsServiceLauncher?: string
  /** 安装时核验的 rg 绝对路径，服务不依赖登录终端的工具配置。 */
  ripgrepPath?: string
  /** 完整原生产物根目录；仅 install 复制到托管目录，其他生命周期命令不依赖 npm 路径。 */
  nativeArtifactRoot?: string
  /** Gateway 绑定地址，支持本机回环或 0.0.0.0；显式 gateway.bind 在服务启动时优先。 */
  host?: string
  /** 持久服务端口，不允许使用 0；默认开发 16370 / 生产 16369。 */
  port?: number
  /** 注入服务进程的运行环境。 */
  environment?: 'production' | 'development'
  /** 服务配置 profile；只允许稳定的文件名字符。 */
  profile?: string
  /** 供跨平台测试使用；默认读取 process.platform。 */
  platform?: GatewayServicePlatform
  /** 供测试覆盖用户服务目录；生产环境默认读取当前用户 home。 */
  homeDir?: string
  /** Linux systemd 作用域；默认根据当前进程 UID 自动选择。 */
  linuxServiceScope?: GatewayLinuxServiceScope
  /** 系统级 systemd 服务的运行身份；安装系统服务时必填。 */
  systemdServiceUser?: GatewaySystemdServiceUser
  /** 供系统级 systemd 测试覆盖 unit 目录；生产环境固定为 /etc/systemd/system。 */
  systemdUnitDir?: string
  /** Gateway 状态查询用 Token；不会写入服务定义。 */
  gatewayToken?: string
  /** Gateway Token 文件路径；服务定义只保存此路径，不保存 Token 明文。 */
  gatewayTokenFile?: string
  commandRunner?: GatewayServiceCommandRunner
  probe?: GatewayProbe
}

/** GatewayServiceManager 返回的服务与应用层状态。 */
export interface GatewayServiceStatus {
  platform: GatewayServicePlatform
  /** 跨平台逻辑名称：keiko-gateway，配置 profile 时追加 -<profile>；不是系统服务标识。 */
  serviceName: string
  definitionPath: string
  installed: boolean
  serviceRunning: boolean
  state: GatewayServiceState
  gatewayState?: GatewayState
  detail?: string
}
