/** 宿主交给系统服务的命令；参数逐项传递，不包含 shell 表达式或凭据明文。 */
export interface GatewayLaunchCommand {
  executable: string
  args: readonly string[]
}

/** 原生分发清单；所有资源路径均相对产物根目录，摘要覆盖排序后的文件清单。 */
export interface KeikoNativeManifest {
  schemaVersion: 1
  managedBy: 'keiko-native-artifact-v1'
  version: string
  nodeVersion: string
  platform: 'darwin' | 'linux' | 'win32'
  arch: 'x64' | 'arm64'
  digest: string
  executable: string
  appRoot: string
  macosApp?: string
  macosRegisterExecutable?: string
  /** Windows 必填的 GUI 启动器相对路径；用于隐藏控制台并管理进程树。 */
  windowsServiceExecutable?: string
  files: readonly KeikoNativeFile[]
}

/** 托管文件的内容和安装权限；禁止符号链接与逃出产物根目录的路径。 */
export interface KeikoNativeFile {
  path: string
  sha256: string
  mode: number
}
