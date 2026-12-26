import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { promisify } from 'node:util'
import type { GatewayLaunchCommand, KeikoUpdateTaskContext } from '@keiko/protocol/gateway'
import { updateError } from './update-support.js'
import { assertGatewayCommandPermission, runGatewayCommand } from './gateway-command.js'
import { readUpdateJson, writeUpdateJson } from './web-update-state.js'

const execute = promisify(execFile)
const ps = (value: string) => "'" + value.replace(/'/g, "''") + "'"
const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** 固定 UUID 隔离一次性系统任务；重启复用进程隔离，不读写更新事务。 */
export class WebUpdateTask {
  readonly name: string
  readonly directory: string
  readonly logFile: string

  constructor(private readonly dataRoot: string, readonly operationId: string, private readonly purpose: 'update' | 'restart' = 'update') {
    if (!/^[a-f0-9-]{36}$/.test(operationId)) throw updateError('KEIKO_UPDATE_STATE_INVALID', '无效的系统任务 ID。')
    this.name = `keiko-${purpose}-${operationId}`
    this.directory = path.join(dataRoot, 'runtime', `${purpose}-runner`, operationId)
    this.logFile = path.join(this.directory, `${purpose}.log`)
  }

  /** 预检任务设施；systemTask 只选择 Linux 系统管理器，不将更新进程改为 root。 */
  static async assertAvailable(systemTask = false): Promise<void> {
    if (systemTask && process.platform !== 'linux') throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '系统级独立任务只支持 Linux。')
    if (process.platform === 'linux') {
      const { stdout } = await execute('systemctl', systemTask ? ['show', '--property=Version', '--value'] : ['--user', 'show-environment'], { timeout: 15_000, maxBuffer: 512 * 1024 })
      if (systemTask && !stdout.trim()) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '无法确认独立系统任务设施。')
    } else if (process.platform === 'darwin') await execute('launchctl', ['print-disabled', 'gui/' + process.getuid!()], { timeout: 15_000, maxBuffer: 512 * 1024 })
    else if (process.platform === 'win32') await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; if((Get-Service Schedule).Status -ne 'Running'){throw 'Task Scheduler is unavailable'}",
    ], { timeout: 15_000, windowsHide: true })
    else throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '当前平台不支持页面更新。')
  }

  /** 无用户 bus 的 Linux 服务器使用一次性系统任务；是否有提权授权仍须在启动任务时核验。 */
  static async needsSystemTask(): Promise<boolean> {
    try { await WebUpdateTask.assertAvailable(); return false }
    catch (error) {
      if (process.platform !== 'linux') throw error
      await WebUpdateTask.assertAvailable(true)
      return true
    }
  }

  /** 由系统服务管理器启动，确保 Gateway 停止不会终止同一控制组/Job 内的更新。 */
  async start(command: GatewayLaunchCommand, windowsLauncher?: string, systemTask = false): Promise<void> {
    const args = [...command.args, '__web-update-run', this.dataRoot, this.operationId]
    if (process.platform === 'win32' && !windowsLauncher) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '独立更新缺少 Windows Job 启动器。')
    this.saveContext(systemTask)
    if (systemTask) await this.launchSystemTask({ executable: command.executable, args }, true)
    else await this.launch({ executable: command.executable, args }, windowsLauncher)
  }

  /** 完整卸载使用系统一次性任务运行外部包装器；包装器等 Node 退出后清理临时运行环境。 */
  async startUninstall(command: GatewayLaunchCommand, systemTask = false): Promise<void> {
    this.saveContext(systemTask)
    if (systemTask) await this.launchSystemTask(command, false)
    else await this.launch(command)
  }

  /** 无用户 bus 时只核对本次固定系统任务的已有授权，不提示输入口令。 */
  async assertRestartPermission(command: GatewayLaunchCommand, systemTask: boolean): Promise<void> {
    if (systemTask) await assertGatewayCommandPermission('/usr/bin/systemd-run', this.systemTaskArguments(command),
      '无法启动独立重启任务。请在服务所在设备执行 keiko gateway restart。')
  }

  /** 在独立控制组或计划任务中执行重启，不继承待停止服务的进程归属。 */
  async startRestart(command: GatewayLaunchCommand, windowsLauncher: string | undefined, systemTask: boolean): Promise<void> {
    this.saveContext(systemTask)
    if (systemTask) await this.launchSystemTask(command, true)
    else await this.launch(command, windowsLauncher)
  }

  private async launchSystemTask(command: GatewayLaunchCommand, nonInteractive: boolean): Promise<void> {
    if (process.platform !== 'linux') throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '系统级独立任务只支持 Linux。')
    await runGatewayCommand('/usr/bin/systemd-run', this.systemTaskArguments(command), process.geteuid?.() !== 0, undefined, nonInteractive)
  }

  private systemTaskArguments(command: GatewayLaunchCommand): string[] {
    return ['--unit', this.name, '--collect', '--property=Type=exec',
      '--property=Restart=no', `--property=RuntimeMaxSec=${this.purpose === 'restart' ? 15 : 66}min`, '--property=KillMode=control-group',
      '--uid=' + process.getuid!(), '--gid=' + process.getgid!(), '--property=WorkingDirectory=' + os.homedir(),
      '--property=StandardOutput=append:' + this.logFile, '--property=StandardError=append:' + this.logFile,
      '--setenv=HOME=' + os.homedir(), '--setenv=USER=' + os.userInfo().username, '--setenv=LOGNAME=' + os.userInfo().username,
      '--', command.executable, ...command.args]
  }

  private saveContext(systemTask: boolean): void {
    const context: KeikoUpdateTaskContext = { version: 1, scope: systemTask ? 'system' : 'user',
      ...(systemTask ? { uid: process.getuid?.() } : {}) }
    if (systemTask && (process.platform !== 'linux' || !Number.isSafeInteger(context.uid) || context.uid! < 0)) {
      throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '独立系统任务须以原安装账号执行。')
    }
    writeUpdateJson(path.join(this.directory, 'task-context.json'), context)
  }

  private systemTask(): boolean {
    const context = readUpdateJson(path.join(this.directory, 'task-context.json')) as KeikoUpdateTaskContext | undefined
    // 旧用户级任务没有此记录，继续按原用户级作用域查询。
    if (context === undefined) return false
    if (!context || context.version !== 1 || !['user', 'system'].includes(context.scope) ||
        context.scope === 'system' && (process.platform !== 'linux' || !Number.isSafeInteger(context.uid) || context.uid! < 0 || context.uid !== process.getuid?.()) ||
        context.scope === 'user' && context.uid !== undefined) throw updateError('KEIKO_UPDATE_STATE_INVALID', '独立更新任务作用域或账号不一致。')
    return context.scope === 'system'
  }

  private async launch(command: GatewayLaunchCommand, windowsLauncher?: string): Promise<void> {
    const { executable, args } = command
    const log = this.logFile
    const minutes = this.purpose === 'restart' ? 15 : 66
    if (process.platform === 'linux') {
      await this.run('systemd-run', ['--user', '--unit', this.name, '--collect', '--property=Type=exec',
        '--property=Restart=no', `--property=RuntimeMaxSec=${minutes}min`, '--property=KillMode=control-group',
        '--property=StandardOutput=append:' + log, '--property=StandardError=append:' + log, '--', executable, ...args])
    } else if (process.platform === 'darwin') {
      const plist = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
        '<key>Label</key><string>' + this.name + '</string><key>ProgramArguments</key><array>' +
        [executable, ...args].map((item) => '<string>' + xml(item) + '</string>').join('') +
        '</array><key>RunAtLoad</key><true/><key>KeepAlive</key><false/>' +
        '<key>StandardOutPath</key><string>' + xml(log) + '</string>' +
        '<key>StandardErrorPath</key><string>' + xml(log) + '</string></dict></plist>'
      fs.writeFileSync(path.join(this.directory, 'task.plist'), plist, { flag: 'wx', mode: 0o600 })
      await this.run('launchctl', ['bootstrap', 'gui/' + process.getuid!(), path.join(this.directory, 'task.plist')])
    } else if (process.platform === 'win32') {
      const argumentsText = (windowsLauncher ? [log, executable, ...args] : args).map(windowsArgument).join(' ')
      await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
        '$a=New-ScheduledTaskAction -Execute ' + ps(windowsLauncher ?? executable) + ' -Argument ' + ps(argumentsText) + '; ' +
        '$p=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited; ' +
        `$s=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes ${minutes}) -MultipleInstances IgnoreNew` +
        (this.purpose === 'restart' ? ' -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries; ' : '; ') +
        '$t=New-ScheduledTask -Action $a -Principal $p -Settings $s; ' +
        'Register-ScheduledTask -TaskName ' + ps(this.name) + ' -InputObject $t | Out-Null; ' +
        'Start-ScheduledTask -TaskName ' + ps(this.name),
      ])
    } else throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '当前平台无法创建独立更新任务。')
  }

  /** 进程尚未完成登记时核对系统任务；查询异常不当作任务已退出。 */
  async isActive(systemTask = this.systemTask()): Promise<boolean> {
    if (process.platform === 'linux') {
      const scope = systemTask ? [] : ['--user']
      if (this.purpose === 'restart') {
        // --collect 会注销已退出的瞬态服务；list-units 可区分不存在和查询失败。
        const output = await this.run('systemctl', [...scope, 'list-units', `${this.name}.service`, '--all', '--plain', '--no-legend', '--no-pager'])
        return output.split(/\r?\n/).some((line) => {
          const [unit, , active] = line.trim().split(/\s+/)
          return unit === `${this.name}.service` && active !== 'inactive' && active !== 'failed'
        })
      }
      const output = await this.run('systemctl', [...scope, 'show', this.name, '--property=ActiveState', '--value'])
      return ['active', 'activating', 'deactivating', 'reloading'].includes(output.trim())
    }
    if (process.platform === 'darwin') {
      try {
        const output = await this.run('launchctl', ['print', 'gui/' + process.getuid!() + '/' + this.name])
        return /\bpid = \d+/.test(output) || /\bstate = (?:running|spawn scheduled)/.test(output)
      } catch (error) {
        if (/Could not find service|not found|No such process/i.test((error as Error).message)) return false
        throw error
      }
    }
    const output = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $t=Get-ScheduledTask -TaskName " + ps(this.name) +
      " -ErrorAction SilentlyContinue; if($t){$t.State.ToString()}",
    ])
    return ['Running', 'Queued'].includes(output.trim())
  }

  /** Windows Job 启动器在 worker 退出后仍核验后代；其非零结果不能被 worker 提前写下的成功覆盖。 */
  async completedExitCode(): Promise<number | undefined> {
    if (process.platform !== 'win32') return undefined
    const output = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $t=Get-ScheduledTask -TaskName " + ps(this.name) +
      ' -ErrorAction SilentlyContinue; if($t){(Get-ScheduledTaskInfo -TaskName ' + ps(this.name) + ').LastTaskResult}'])
    if (!output.trim()) return undefined
    const code = Number(output.trim())
    if (!Number.isSafeInteger(code) || code < 0) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新系统任务退出结果无效。')
    return code
  }

  /** 仅在确认全部更新进程已退出后移除任务定义；日志保留用于人工恢复。 */
  async cleanup(preserveArtifact = false): Promise<void> {
    if (process.platform === 'darwin') {
      try {
        const target = 'gui/' + process.getuid!() + '/' + this.name
        await this.run('launchctl', ['print', target])
        await this.run('launchctl', ['bootout', target])
      }
      catch (error) { if (!/Could not find service|not found|No such process/i.test((error as Error).message)) throw error }
    } else if (process.platform === 'win32') {
      await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; Get-ScheduledTask -TaskName " + ps(this.name) +
        ' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false',
      ])
    }
    fs.rmSync(path.join(this.directory, 'context.json'), { force: true })
    fs.rmSync(path.join(this.directory, 'task.plist'), { force: true })
    if (!preserveArtifact) fs.rmSync(path.join(this.directory, 'artifact'), { force: true, recursive: true })
  }

  private async run(command: string, args: string[]): Promise<string> {
    const { stdout } = await execute(command, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 512 * 1024 })
    return stdout
  }
}

/** Win32 argv 引用规则；仅生成经过校验的固定任务参数，不经过 shell。 */
function windowsArgument(value: string): string {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"'
}

