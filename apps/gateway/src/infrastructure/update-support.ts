import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { updateError } from './update-error.js'
import { beginTrackedUpdateSpawn } from './web-update-state.js'
import { beginServiceOperationSpawn } from './service-operation-processes.js'
export { updateError } from './update-error.js'

/** 更新子进程协调器；终止时先结束子进程组，等待退出后调用方才能释放更新锁。 */
export class UpdateCommandRunner {
  private child?: ChildProcess
  private killTimer?: ReturnType<typeof setTimeout>
  private deferTermination = false
  private interrupted = false
  private deadlineTimer?: ReturnType<typeof setTimeout>
  private readonly interruption = new AbortController()
  private readonly onSignal = () => {
    this.interrupted = true
    this.interruption.abort(updateError('KEIKO_UPDATE_INTERRUPTED', 'Keiko update was interrupted'))
    if (!this.deferTermination) this.stopChild()
  }

  constructor() {
    process.on('SIGINT', this.onSignal)
    process.on('SIGTERM', this.onSignal)
    if (process.platform !== 'win32') process.on('SIGHUP', this.onSignal)
    const deadline = Number(process.env.KEIKO_WEB_UPDATE_DEADLINE)
    if (Number.isFinite(deadline) && deadline > 0) this.deadlineTimer = setTimeout(this.onSignal, Math.max(0, deadline - Date.now()))
  }

  /** 下载共享中断信号；服务交接自身仍允许完成恢复后退出。 */
  get signal(): AbortSignal { return this.interruption.signal }

  /** 发布入口或保存偏好之前确认没有终止请求，避免中断后继续提交。 */
  assertActive(): void { this.signal.throwIfAborted() }

  /** 命令不用 shell；交接留出恢复期限，interactive 仅供 sudo 认证并保留控制终端。 */
  async run(executable: string, args: readonly string[], log = false, transaction = false, interactive = false): Promise<string> {
    this.assertActive()
    return await new Promise<string>((resolve, reject) => {
      const track = beginTrackedUpdateSpawn()
      const serviceTrack = beginServiceOperationSpawn(process.platform !== 'win32' && !interactive)
      const env = { ...process.env }
      delete env.KEIKO_CLI_PACKAGE_ROOT
      delete env.KEIKO_CLI_NODE_EXECUTABLE
      const child = spawn(executable, [...args], {
        stdio: [interactive ? 'inherit' : 'ignore', 'pipe', 'pipe'], shell: false,
        detached: process.platform !== 'win32' && !interactive, env,
      })
      this.child = child
      this.deferTermination = transaction
      let trackingError: unknown
      try { if (child.pid) { track?.(child.pid); serviceTrack?.(child.pid) } }
      catch (error) { trackingError = error; this.stopChild() }
      let stdout = ''
      let stderr = ''
      let timedOut = false
      // 服务就绪可等待十分钟，失败恢复还可能等待旧版本；留出停止和回滚期限。
      const timer = setTimeout(() => { timedOut = true; this.stopChild() }, transaction ? 1_500_000 : log ? 600_000 : 60_000)
      child.stdout!.on('data', (chunk: Buffer) => {
        stdout = (stdout + chunk.toString()).slice(-2_000_000)
        if (log) process.stderr.write(chunk)
      })
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-16_000)
        if (log || interactive) process.stderr.write(chunk)
      })
      child.once('error', (error) => {
        try { track?.(); serviceTrack?.() } catch { /* 保留未知标记，防止错误放行下一次更新。 */ }
        clearTimeout(timer)
        clearTimeout(this.killTimer)
        this.killTimer = undefined
        this.child = undefined
        this.deferTermination = false
        reject(updateError('KEIKO_UPDATE_COMMAND_FAILED', error.message))
      })
      child.once('close', (code) => {
        try { serviceTrack?.() } catch (error) { trackingError ??= error }
        clearTimeout(timer)
        clearTimeout(this.killTimer)
        this.killTimer = undefined
        this.child = undefined
        this.deferTermination = false
        if (trackingError) reject(trackingError)
        else if (this.interrupted || timedOut) {
          reject(updateError('KEIKO_UPDATE_INTERRUPTED', timedOut ? 'Keiko update command timed out' : 'Keiko update was interrupted'))
        } else if (code !== 0) {
          let failure = updateError('KEIKO_UPDATE_COMMAND_FAILED', stderr.trim() || `Update command exited with code ${code}`)
          // 内部交接可能把结构化错误写入 stdout 或 stderr；保留原始错误码。
          for (const output of [stdout, stderr]) {
            try {
              const payload = JSON.parse(output.trim()) as { error?: { code?: string; message?: string; summary?: string } }
              const message = payload.error?.message ?? payload.error?.summary
              if (typeof payload.error?.code === 'string' && typeof message === 'string') {
                failure = updateError(payload.error.code, message)
                break
              }
            } catch { /* 文本诊断保留原始错误，不冒充结构化错误。 */ }
          }
          reject(failure)
        } else resolve(stdout.trim())
      })
    })
  }

  /** 清除临时信号处理器；调用前所有 run 必须已经完成。 */
  dispose(): void {
    clearTimeout(this.deadlineTimer)
    process.removeListener('SIGINT', this.onSignal)
    process.removeListener('SIGTERM', this.onSignal)
    process.removeListener('SIGHUP', this.onSignal)
  }

  private stopChild(): void {
    const child = this.child
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', shell: false })
      killer.once('error', () => child.kill('SIGKILL'))
    } else {
      try { process.kill(-child.pid, 'SIGTERM') }
      catch { child.kill('SIGTERM') }
      if (!this.killTimer) this.killTimer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        try { process.kill(-child.pid!, 'SIGKILL') }
        catch { child.kill('SIGKILL') }
      }, 5_000)
    }
  }
}

/** 仓库可安全保存和显示；拒绝内嵌凭据、查询参数、片段和控制字符，认证由下载层按真实 URL 匹配。 */
export function normalizeUpdateRegistry(value: string): string {
  try {
    if (/[\u0000-\u0020\u007f]/.test(value)) throw new Error('Invalid registry characters')
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
      url.username || url.password || url.search || url.hash) throw new Error('Invalid registry URL')
    return `${url.href.replace(/\/+$/, '')}/`
  } catch {
    throw updateError('KEIKO_UPDATE_REGISTRY_INVALID', '更新仓库必须是有效的 HTTP(S) 地址，不能包含账号、密码、查询参数或片段。')
  }
}

/** 同一直接安装目录的更新锁；mkdir 原子排他，异常退出的残留锁需明确清理。 */
export function acquireUpdateLock(prefix: string): () => void {
  const directory = path.join(prefix, '.keiko-update.lock')
  try { fs.mkdirSync(directory, { mode: 0o700 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw updateError('KEIKO_UPDATE_BUSY', `An update lock already exists at ${directory}; if a previous update was terminated, confirm it has exited before removing this directory`)
    }
    throw error
  }
  try { fs.writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 }) }
  catch (error) { fs.rmdirSync(directory); throw error }
  return () => {
    const owner = JSON.parse(fs.readFileSync(path.join(directory, 'owner.json'), 'utf8')) as { pid?: number }
    if (owner.pid !== process.pid) throw updateError('KEIKO_UPDATE_BUSY', 'Update lock ownership changed')
    fs.unlinkSync(path.join(directory, 'owner.json'))
    fs.rmdirSync(directory)
  }
}
