import fs from 'node:fs'
import { UpdateCommandRunner, updateError } from './update-support.js'
import { executeResourceCommand } from './resource-command.js'

/** 查找系统 sudo；只用于明确的服务管理和命令入口操作，不提升下载或用户目录写入的权限。 */
export function gatewaySudo(): string {
  const executable = ['/usr/bin/sudo', '/bin/sudo'].find((file) => fs.existsSync(file))
  if (!executable) throw updateError('GATEWAY_SERVICE_PERMISSION_REQUIRED', '需要管理员权限，但未找到 sudo；请管理员完成此操作。')
  return executable
}

/** 执行完整 CLI 子命令；终端提权保留认证交互，页面执行器强制 sudo -n，不收集口令或等待输入。 */
export async function runGatewayCommand(
  executable: string,
  args: readonly string[],
  privileged = false,
  runner?: UpdateCommandRunner,
  nonInteractive = Boolean(process.env.KEIKO_WEB_UPDATE_ID),
): Promise<string> {
  const commandRunner = runner ?? new UpdateCommandRunner()
  try {
    if (privileged) console.error('Keiko: 需要管理员权限来管理 Gateway 系统服务或命令入口。')
    return await commandRunner.run(privileged ? gatewaySudo() : executable,
      privileged ? [...(nonInteractive ? ['-n'] : []), '--', executable, ...args] : args, false, true, privileged && !nonInteractive)
  } finally {
    if (!runner) commandRunner.dispose()
  }
}

/** 页面在停机前核对固定服务命令的 sudo 策略；授权随后仍可能失效，执行失败继续按事务保留恢复事实。 */
export async function assertGatewayCommandPermission(executable: string, args: readonly string[],
  message = '页面更新缺少所需非交互 sudo 授权；请由原安装账号在终端执行 keiko update。'): Promise<void> {
  if (process.geteuid?.() === 0) return
  try { await executeResourceCommand(gatewaySudo(), ['-n', '-l', '--', executable, ...args], { timeout: 15_000 }) }
  catch (cause) {
    throw Object.assign(updateError('GATEWAY_SERVICE_PERMISSION_REQUIRED', message), { cause })
  }
}
