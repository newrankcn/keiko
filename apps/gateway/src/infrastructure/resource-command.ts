import { spawn } from 'node:child_process'
import { beginTrackedUpdateSpawn } from './web-update-state.js'
import { assertServiceOperationGroupExited, beginServiceOperationSpawn } from './service-operation-processes.js'

const unsettledGroups = new Set<number>()

/** 清理候选/工具目录前复核未收口资源命令；未知组保留资源和锁，不因直接子进程 close 而放行。 */
export function assertResourceCommandsSettled(): void {
  for (const group of unsettledGroups) {
    assertServiceOperationGroupExited(group)
    unsettledGroups.delete(group)
  }
}

/**
 * 资源预检/解压的限时子进程：取消后等待 close 及进程组退出，才能清理工作目录及锁。
 * Unix 使用独立进程组回收 tar 的解压子进程；Windows 限直接调用的系统工具，失败保留原始原因。
 */
export async function executeResourceCommand(executable: string, args: readonly string[],
  options: { signal?: AbortSignal; timeout?: number; maxBuffer?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  options.signal?.throwIfAborted()
  assertResourceCommandsSettled()
  return new Promise((resolve, reject) => {
    const track = beginTrackedUpdateSpawn()
    const serviceTrack = beginServiceOperationSpawn(process.platform !== 'win32')
    const child = spawn(executable, [...args], { shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    const output: Buffer[] = []
    const errors: Buffer[] = []
    let size = 0
    let failure: unknown
    let escalation: ReturnType<typeof setTimeout> | undefined
    const closeExitedPipes = () => {
      if (child.exitCode === null && child.signalCode === null) return
      // 根已退出时不向可能复用的组号补发终止信号；断开输出后由 close 路径保留未知组及资源。
      child.stdout!.destroy()
      child.stderr!.destroy()
    }
    const terminate = (signal: NodeJS.Signals) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= error }
    }
    const stop = (error: unknown) => {
      failure ??= error
      terminate('SIGTERM')
      closeExitedPipes()
      escalation ??= setTimeout(() => { terminate('SIGKILL'); closeExitedPipes() }, 1000)
    }
    const abort = () => stop(options.signal?.reason ?? new Error('Resource command cancelled'))
    const timer = setTimeout(() => stop(new Error('Resource command timed out')), options.timeout ?? 30_000)
    const collect = (buffers: Buffer[], chunk: Buffer) => {
      size += chunk.length
      if (size > (options.maxBuffer ?? 65_536)) stop(new Error('Resource command output limit exceeded'))
      else buffers.push(chunk)
    }
    child.stdout!.on('data', (chunk: Buffer) => collect(output, chunk))
    child.stderr!.on('data', (chunk: Buffer) => collect(errors, chunk))
    child.once('exit', () => { if (failure) closeExitedPipes() })
    child.once('error', (error) => {
      failure ??= error
      if (!child.pid) {
        try { track?.(); serviceTrack?.() } catch (trackingError) { failure = trackingError }
      }
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(escalation)
      options.signal?.removeEventListener('abort', abort)
      try {
        if (child.pid && process.platform !== 'win32') unsettledGroups.add(child.pid)
        assertResourceCommandsSettled()
        serviceTrack?.()
      } catch (trackingError) { failure = trackingError }
      const stdout = Buffer.concat(output).toString('utf8')
      const stderr = Buffer.concat(errors).toString('utf8')
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`Resource command exited with ${signal ?? code}: ${stderr.slice(-2000)}`))
      else resolve({ stdout, stderr })
    })
    options.signal?.addEventListener('abort', abort, { once: true })
    try { if (child.pid) { track?.(child.pid); serviceTrack?.(child.pid) } }
    catch (error) { stop(error) }
    if (options.signal?.aborted) abort()
  })
}
