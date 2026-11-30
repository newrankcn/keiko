import { spawn } from 'node:child_process'
import path from 'node:path'

const MAX_RECORD_BYTES = 1_048_576
const MAX_ERROR_BYTES = 8192

/** 宿主显式指定的 rg 必须为绝对路径；源码运行缺省使用 PATH，不下载工具或回退显式路径。 */
function getRipgrepPath(): string {
  const configured = process.env.KEIKO_RG_PATH
  if (configured === undefined) return 'rg'
  if (!path.isAbsolute(configured)) throw new Error('KEIKO_RG_PATH must be an absolute path')
  return configured
}

/** 流式消费 rg 行记录；取消、解析失败及输出限额均终止子进程，等待退出后才结束工具调用。 */
export async function streamRipgrep(
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  onLine: (line: string) => boolean | void,
  delimiter: '\n' | '\0' = '\n',
): Promise<void> {
  signal?.throwIfAborted()
  const executable = getRipgrepPath()
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['--no-config', ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let pending = ''
    let stderr = ''
    let stopped = false
    let failure: unknown
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (stopped) return
      stopped = true
      child.kill()
      killTimer = setTimeout(() => { child.kill('SIGKILL') }, 1000)
      killTimer.unref()
    }
    const abort = () => { stop() }
    const consume = (line: string) => {
      if (Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES) throw new Error('ripgrep output record exceeds 1 MiB')
      if (onLine(line) === false) stop()
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return
      try {
        pending += chunk
        let newline = pending.indexOf(delimiter)
        while (newline !== -1 && !stopped) {
          const line = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          consume(line)
          newline = pending.indexOf(delimiter)
        }
        if (!stopped && Buffer.byteLength(pending, 'utf8') > MAX_RECORD_BYTES) {
          throw new Error('ripgrep output record exceeds 1 MiB')
        }
      } catch (error) {
        failure = error
        stop()
      }
    })
    child.stderr.on('data', (chunk: string) => {
      if (Buffer.byteLength(stderr, 'utf8') < MAX_ERROR_BYTES) {
        stderr = Buffer.from(stderr + chunk, 'utf8').subarray(0, MAX_ERROR_BYTES).toString('utf8')
      }
    })
    child.on('error', (error) => { failure = error })
    child.stdout.on('error', (error) => { failure = error; stop() })
    child.stderr.on('error', (error) => { failure = error; stop() })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort)
      if (killTimer) clearTimeout(killTimer)
      try {
        signal?.throwIfAborted()
        if (failure) throw failure
        if (!stopped && pending) consume(pending)
        if (!stopped && code !== 0 && code !== 1) throw new Error(stderr.trim() || `ripgrep exited with code ${code}`)
        resolve()
      } catch (error) { reject(error) }
      // 最后一条记录也可能触发输出上限；进程此时已经退出，不保留终止计时器。
      if (killTimer) clearTimeout(killTimer)
    })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}
