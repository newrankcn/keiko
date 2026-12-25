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

/** streamRipgrep 可选行为控制。 */
export interface StreamRipgrepOptions {
  /** 单条输出记录超过 1 MiB 时的跳过回调；提供后以 O(1) 内存丢弃超长行而不中断后续搜索，未提供时维持严格报错。 */
  onOversizedRecord?: () => void
}

/** 流式消费 rg 行记录；取消、解析失败及输出限额均终止子进程，等待退出后才结束工具调用。 */
export async function streamRipgrep(
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  onLine: (line: string) => boolean | void,
  delimiter: '\n' | '\0' = '\n',
  options?: StreamRipgrepOptions,
): Promise<void> {
  signal?.throwIfAborted()
  const executable = getRipgrepPath()
  const onOversizedRecord = options?.onOversizedRecord
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['--no-config', ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let pending = ''
    let droppingOversized = false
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
      if (Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES) {
        if (onOversizedRecord) {
          onOversizedRecord()
          return
        }
        throw new Error('ripgrep output record exceeds 1 MiB')
      }
      if (onLine(line) === false) stop()
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return
      try {
        let data = chunk
        if (droppingOversized) {
          const end = data.indexOf(delimiter)
          if (end === -1) return
          droppingOversized = false
          data = data.slice(end + 1)
          if (!data) return
        }
        pending += data
        let newline = pending.indexOf(delimiter)
        while (newline !== -1 && !stopped) {
          const line = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          consume(line)
          newline = pending.indexOf(delimiter)
        }
        if (!stopped && Buffer.byteLength(pending, 'utf8') > MAX_RECORD_BYTES) {
          if (onOversizedRecord) {
            droppingOversized = true
            pending = ''
            onOversizedRecord()
          } else {
            throw new Error('ripgrep output record exceeds 1 MiB')
          }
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
        if (!stopped && !droppingOversized && pending) consume(pending)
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
