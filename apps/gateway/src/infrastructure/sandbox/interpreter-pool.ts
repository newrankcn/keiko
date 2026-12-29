import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { SANDBOX_OUTPUT_LIMITS } from '@keiko/protocol'
import type {
  SandboxExecutorPort,
  SandboxPythonExecuteInput,
  SandboxPythonExecuteOutput,
  SandboxResetNotice,
  SandboxResetReason,
  StagedSandboxFileRef,
} from '@keiko/protocol'
import { buildLinuxX64SeccompBpf } from './seccomp-bpf.js'
import {
  buildLinuxReadOnlySystemMounts,
  type SandboxCapabilityService,
} from './capability-service.js'
import { SANDBOX_PYTHON_WORKER_SOURCE } from './python-worker-script.js'
import type { SandboxFileStore } from './sandbox-file-store.js'

interface WorkerDeliveredOutput {
  fileName: string
  mimeType: string
  byteSize: number
  sha256: string
  base64: string
}

interface WorkerResponseFrame {
  type: 'ready' | 'result'
  gen?: string
  toolCallId?: string
  status?: 'succeeded' | 'failed'
  stdout?: string
  stderr?: string
  isTruncated?: boolean
  outputs?: WorkerDeliveredOutput[]
  outputLimitExceeded?: boolean
}

interface ResidentInterpreter {
  readonly key: string
  readonly agentId: string
  readonly sessionId: string
  readonly generation: string
  readonly process: ChildProcess
  readonly ctrlIn: NodeJS.WritableStream
  readonly ctrlOut: NodeJS.ReadableStream
  childPid?: number
  readonly createdAt: number
  lastUsedAt: number
  busy: boolean
  paused: boolean
  closed: boolean
  pendingLineResolver?: (frame: WorkerResponseFrame) => void
  pendingLineRejecter?: (error: Error) => void
  lineBuffer: string
  readonly closePromise: Promise<void>
}

const SWEEP_INTERVAL_MS = 30_000
const STARTUP_TIMEOUT_MS = 10_000
const RESET_MESSAGES: Readonly<Record<SandboxResetReason, string>> = {
  idle_reclaimed: '计算环境因空闲超时已回收重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
  lifetime_expired: '计算环境因达到最长驻留时长已重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
  timed_out: '上次脚本执行超时，计算环境已重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
  cancelled: '上次任务已取消，计算环境已重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
  oom_or_crashed: '计算环境因资源超限或异常退出已重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
  gateway_restarted: '服务重启后计算环境已重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
  mode_switched: '智能体执行模式切换后计算环境已重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
  capacity_evicted: '计算环境因并发池容量调度已回收重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
}

/**
 * Linux 无 cgroup 本地 Python 解释器池：
 * - 按 `(agentId, sessionId)` 懒启动并复用独立 bwrap + cBPF seccomp + rlimit 进程；
 * - 每次调用返回前通过 --info-fd 拿到的容器子进程组发送 SIGSTOP 冻结后台计算，下次调用前 SIGCONT 恢复；
 * - 超时、取消、异常、超期与停机向 PID 命名空间 PID 1 发 SIGKILL 触发内核原子回收全组进程。
 */
export class LinuxSandboxInterpreterPool implements SandboxExecutorPort {
  private readonly interpreters = new Map<string, ResidentInterpreter>()
  private readonly resetNotices = new Map<string, SandboxResetReason>()
  private readonly activeSessions = new Set<string>()
  private readonly executionWaiters: Array<() => void> = []
  private activeExecutions = 0
  private stopping = false
  private sweepTimer?: ReturnType<typeof setInterval>
  private workerScriptPath?: string
  private emptyCwdPath?: string

  constructor(
    private readonly runtimeRoot: string,
    private readonly capabilities: SandboxCapabilityService,
    private readonly fileStore: SandboxFileStore,
  ) {
    this.sweepTimer = setInterval(() => {
      void this.sweepExpired()
    }, SWEEP_INTERVAL_MS)
    this.sweepTimer.unref()
  }

  /** 返回供 Pi AgentSession 使用的无业务数据只读空目录（禁止回退 process.cwd()）。 */
  ensureEmptyWorkingDirectory(): string {
    if (this.emptyCwdPath && fs.existsSync(this.emptyCwdPath)) return this.emptyCwdPath
    const dir = path.join(this.runtimeRoot, 'sandbox', 'empty-cwd')
    fs.mkdirSync(dir, { recursive: true, mode: 0o500 })
    this.emptyCwdPath = dir
    return dir
  }

  isSessionActive(sessionId: string): boolean {
    return this.activeSessions.has(sessionId)
  }

  async executePython(input: SandboxPythonExecuteInput): Promise<SandboxPythonExecuteOutput> {
    if (this.stopping) {
      throw Object.assign(new Error('沙盒执行器正在停机'), { code: 'GATEWAY_NOT_READY' })
    }
    this.capabilities.assertAvailable()
    const limits = this.capabilities.getEffectiveLimits()
    const effectiveTimeoutMs = Math.max(1000, Math.min(input.timeoutMs, limits.scriptTimeoutMs))

    await this.acquireExecutionSlot(input.signal)
    const startedAt = Date.now()
    const sessionKey = `${input.agentId}:${input.sessionId}`
    this.activeSessions.add(input.sessionId)

    try {
      const pendingResetReason = this.resetNotices.get(input.sessionId)
      let resetNotice: SandboxResetNotice | undefined = pendingResetReason
        ? { reset: true, reason: pendingResetReason, message: RESET_MESSAGES[pendingResetReason] }
        : undefined
      if (pendingResetReason) this.resetNotices.delete(input.sessionId)

      let entry = this.interpreters.get(sessionKey)
      if (entry && (entry.closed || Date.now() - entry.createdAt >= limits.maxLifetimeMs)) {
        const expireReason: SandboxResetReason = entry.closed ? 'oom_or_crashed' : 'lifetime_expired'
        await this.destroyEntry(entry, expireReason, false)
        resetNotice ??= { reset: true, reason: expireReason, message: RESET_MESSAGES[expireReason] }
        entry = undefined
      }

      if (entry?.busy) {
        throw Object.assign(new Error('当前会话已有正在执行的沙盒脚本'), { code: 'WORKSPACE_BUSY' })
      }

      if (entry?.paused) {
        if (!this.signalProcessGroup(entry, 'SIGCONT')) {
          // 空闲期间进程若因宿主机 OOM 或外部终止失效，当轮自动销毁并拉起新解释器，避免白失败一轮。
          await this.destroyEntry(entry, 'oom_or_crashed', false)
          resetNotice = { reset: true, reason: 'oom_or_crashed', message: RESET_MESSAGES.oom_or_crashed }
          entry = undefined
        } else {
          entry.paused = false
        }
      }

      if (!entry) {
        await this.ensurePoolCapacity(limits.maxResidentInterpreters)
        entry = await this.spawnInterpreter(input.agentId, input.sessionId)
        this.interpreters.set(sessionKey, entry)
      }

      entry.busy = true

      try {
        const frame = await this.runScriptFrame(entry, {
          gen: entry.generation,
          toolCallId: input.toolCallId,
          code: input.code,
          maxOutputBytes: input.maxOutputBytes,
          ...(input.outputFiles?.length ? { outputFiles: [...input.outputFiles] } : {}),
        }, effectiveTimeoutMs, input.signal)

        // 响应帧严格核对代次与 toolCallId，防协议错位或不可信输出注入
        if (frame.type !== 'result' || frame.gen !== entry.generation || frame.toolCallId !== input.toolCallId) {
          await this.destroyEntry(entry, 'oom_or_crashed', true)
          throw Object.assign(new Error('沙盒返回帧身份不匹配，已终止计算进程'), { code: 'TOOL_EXECUTION_FAILED' })
        }

        entry.lastUsedAt = Date.now()

        // 每次返回前冻结容器子进程组，防止空闲、模型思考和等待审批期间后台消耗资源
        if (!this.signalProcessGroup(entry, 'SIGSTOP')) {
          await this.destroyEntry(entry, 'oom_or_crashed', true)
        } else {
          entry.paused = true
        }

        // 宿主独立核验本次响应的整体预算；不能把只交付了前几件当作成功。
        const outputs = frame.outputs ?? []
        if (frame.outputLimitExceeded || outputs.length > SANDBOX_OUTPUT_LIMITS.maxCount ||
            outputs.some((file) => file.byteSize > SANDBOX_OUTPUT_LIMITS.maxFileBytes) ||
            outputs.reduce((total, file) => total + file.byteSize, 0) > SANDBOX_OUTPUT_LIMITS.maxTotalBytes) {
          throw Object.assign(new Error('本次沙盒产物未保存：最多 20 件，单件 50 MiB，合计 100 MiB'), { code: 'SANDBOX_QUOTA_EXCEEDED' })
        }
        const stagedFiles: StagedSandboxFileRef[] = []
        try {
          // 仅将 /outputs/ 返回的有界报告与图表字节流校验并落盘暂存；脚本源码保留在工具调用参数中内联展示。
          for (const delivered of outputs) {
            const bytes = Buffer.from(delivered.base64, 'base64')
            const actualSha = crypto.createHash('sha256').update(bytes).digest('hex')
            if (bytes.byteLength !== delivered.byteSize || actualSha !== delivered.sha256) {
              throw Object.assign(new Error(`沙盒产物 ${delivered.fileName} 完整性校验失败`), {
                code: 'SANDBOX_FILE_DELIVERY_FAILED',
              })
            }
            const stagedOutput = await this.fileStore.stageSandboxOutputFile({
              agentId: input.agentId,
              sessionId: input.sessionId,
              runId: input.runId,
              toolCallId: input.toolCallId,
              category: 'report',
              fileName: delivered.fileName,
              mimeType: delivered.mimeType,
              bytes,
            })
            stagedFiles.push(stagedOutput)
          }
        } catch (error) {
          if (stagedFiles.length > 0) {
            await this.fileStore.discardStagedFiles(
              { id: input.sessionId, agentId: input.agentId },
              stagedFiles.map((item) => item.fileId),
            ).catch(() => undefined)
          }
          throw error
        }

        return {
          status: frame.status === 'succeeded' ? 'succeeded' : 'failed',
          stdout: frame.stdout ?? '',
          stderr: frame.stderr ?? '',
          ...(frame.status !== 'succeeded' ? { errorCode: 'TOOL_EXECUTION_FAILED' } : {}),
          isTruncated: Boolean(frame.isTruncated),
          durationMs: Date.now() - startedAt,
          stagedFiles,
          ...(resetNotice ? { resetNotice } : {}),
        }
      } catch (error) {
        const code = (error as { code?: string } | null)?.code
        if (code === 'TOOL_TIMEOUT') {
          await this.destroyEntry(entry, 'timed_out', true)
          return {
            status: 'failed',
            stdout: '',
            stderr: `脚本执行超过 ${Math.ceil(effectiveTimeoutMs / 1000)} 秒上限，已强制终止并重置计算环境。`,
            errorCode: 'TOOL_TIMEOUT',
            isTruncated: false,
            durationMs: Date.now() - startedAt,
            stagedFiles: [],
            ...(resetNotice ? { resetNotice } : {}),
          }
        }
        if (code === 'TOOL_CANCELLED') {
          await this.destroyEntry(entry, 'cancelled', true)
          return {
            status: 'failed',
            stdout: '',
            stderr: '脚本执行已取消，计算环境已重置。',
            errorCode: 'TOOL_CANCELLED',
            isTruncated: false,
            durationMs: Date.now() - startedAt,
            stagedFiles: [],
            ...(resetNotice ? { resetNotice } : {}),
          }
        }
        if (!entry.closed && code !== 'SANDBOX_FILE_DELIVERY_FAILED' && code !== 'ATTACHMENT_STORAGE_FULL' && code !== 'SANDBOX_QUOTA_EXCEEDED') {
          await this.destroyEntry(entry, 'oom_or_crashed', true)
        }
        throw error
      } finally {
        entry.busy = false
      }
    } finally {
      this.activeSessions.delete(input.sessionId)
      this.releaseExecutionSlot()
    }
  }

  async reclaimAgentIdle(agentId: string): Promise<void> {
    const targets = [...this.interpreters.values()].filter((entry) => entry.agentId === agentId && !entry.busy)
    await Promise.all(targets.map((entry) => this.destroyEntry(entry, 'mode_switched', true)))
  }

  async destroySession(sessionId: string, reason: SandboxResetReason): Promise<void> {
    const targets = [...this.interpreters.values()].filter((entry) => entry.sessionId === sessionId)
    await Promise.all(targets.map((entry) => this.destroyEntry(entry, reason, true)))
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = undefined
    }
    const entries = [...this.interpreters.values()]
    await Promise.all(entries.map((entry) => this.destroyEntry(entry, 'gateway_restarted', false)))
  }

  private async sweepExpired(): Promise<void> {
    if (this.stopping) return
    const now = Date.now()
    const limits = this.capabilities.getEffectiveLimits()
    for (const entry of [...this.interpreters.values()]) {
      if (entry.busy) continue
      if (now - entry.createdAt >= limits.maxLifetimeMs) {
        await this.destroyEntry(entry, 'lifetime_expired', true)
      } else if (now - entry.lastUsedAt >= limits.idleTtlMs) {
        await this.destroyEntry(entry, 'idle_reclaimed', true)
      }
    }
  }

  private async ensurePoolCapacity(maxResident: number): Promise<void> {
    while (this.interpreters.size >= maxResident) {
      const idleCandidates = [...this.interpreters.values()]
        .filter((entry) => !entry.busy)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      const victim = idleCandidates[0]
      if (!victim) {
        throw Object.assign(new Error('沙盒计算并发已满，所有常驻解释器均在执行中，请稍后重试'), {
          code: 'SANDBOX_CAPACITY_EXCEEDED',
        })
      }
      await this.destroyEntry(victim, 'capacity_evicted', true)
    }
  }

  private ensureWorkerScriptFile(): string {
    if (this.workerScriptPath && fs.existsSync(this.workerScriptPath)) return this.workerScriptPath
    const sandboxDir = path.join(this.runtimeRoot, 'sandbox')
    fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 })
    const scriptPath = path.join(sandboxDir, 'worker.py')
    const expectedHash = crypto.createHash('sha256').update(SANDBOX_PYTHON_WORKER_SOURCE).digest('hex')
    let needsWrite = true
    if (fs.existsSync(scriptPath)) {
      try {
        const existing = fs.readFileSync(scriptPath, 'utf8')
        if (crypto.createHash('sha256').update(existing).digest('hex') === expectedHash) {
          needsWrite = false
        }
      } catch {
        needsWrite = true
      }
    }
    if (needsWrite) {
      try { fs.chmodSync(scriptPath, 0o600) } catch { /* ignore */ }
      fs.writeFileSync(scriptPath, SANDBOX_PYTHON_WORKER_SOURCE, { mode: 0o444 })
      fs.chmodSync(scriptPath, 0o444)
    }
    this.workerScriptPath = scriptPath
    return scriptPath
  }

  private async spawnInterpreter(agentId: string, sessionId: string): Promise<ResidentInterpreter> {
    const limits = this.capabilities.getEffectiveLimits()
    const bwrapPath = this.capabilities.getBwrapPath()
    const pythonPath = this.capabilities.getPythonPath()
    const workerScript = this.ensureWorkerScriptFile()
    const sessionFilesDir = this.fileStore.ensureCommittedFilesDirectory({ id: sessionId, agentId })
    const seccompBpf = buildLinuxX64SeccompBpf()
    const systemMounts = buildLinuxReadOnlySystemMounts(pythonPath)
    const generation = crypto.randomUUID()

    const args = [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      '--setenv', 'PATH', '/usr/bin:/bin',
      '--setenv', 'HOME', '/work',
      '--setenv', 'TMPDIR', '/tmp',
      '--setenv', 'OMP_NUM_THREADS', '1',
      '--setenv', 'OPENBLAS_NUM_THREADS', '1',
      '--setenv', 'MKL_NUM_THREADS', '1',
      '--setenv', 'NUMEXPR_NUM_THREADS', '1',
      '--setenv', 'MALLOC_ARENA_MAX', '2',
      '--setenv', 'MPLBACKEND', 'Agg',
      '--setenv', 'PYTHONNOUSERSITE', '1',
      '--setenv', 'PYTHONDONTWRITEBYTECODE', '1',
      '--setenv', 'KEIKO_RLIMIT_AS', String(limits.addressSpaceBytes),
      '--setenv', 'KEIKO_RLIMIT_FSIZE', String(SANDBOX_OUTPUT_LIMITS.maxFileBytes),
      '--setenv', 'KEIKO_RLIMIT_NOFILE', '256',
      ...systemMounts,
      '--ro-bind', workerScript, '/keiko/worker.py',
      '--ro-bind', sessionFilesDir, '/inputs',
      '--dev', '/dev',
      '--proc', '/proc',
      '--size', String(limits.workTmpfsBytes),
      '--tmpfs', '/work',
      '--size', String(limits.outputsTmpfsBytes),
      '--tmpfs', '/outputs',
      '--size', String(limits.tmpTmpfsBytes),
      '--tmpfs', '/tmp',
      '--chdir', '/work',
      '--info-fd', '5',
      '--seccomp', '6',
      '--',
      pythonPath,
      '-I',
      '/keiko/worker.py',
    ]

    const child = spawn(bwrapPath, args, {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
    })

    const stdio = child.stdio as readonly unknown[]
    const ctrlIn = stdio[3] as NodeJS.WritableStream
    const ctrlOut = stdio[4] as NodeJS.ReadableStream
    const infoStream = stdio[5] as NodeJS.ReadableStream
    const seccompStream = stdio[6] as NodeJS.WritableStream

    seccompStream.on('error', () => { /* bwrap 提前退出时忽略 EPIPE */ })
    seccompStream.end(seccompBpf)

    let resolveClose!: () => void
    const closePromise = new Promise<void>((resolve) => { resolveClose = resolve })

    const entry: ResidentInterpreter = {
      key: `${agentId}:${sessionId}`,
      agentId,
      sessionId,
      generation,
      process: child,
      ctrlIn,
      ctrlOut,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      busy: false,
      paused: false,
      closed: false,
      lineBuffer: '',
      closePromise,
    }

    let infoBuffer = ''
    infoStream.setEncoding('utf8')
    infoStream.on('data', (chunk: string) => {
      infoBuffer += chunk
      try {
        const parsed = JSON.parse(infoBuffer) as { 'child-pid'?: unknown }
        if (typeof parsed['child-pid'] === 'number' && parsed['child-pid'] > 0) {
          entry.childPid = parsed['child-pid']
        }
      } catch {
        // 等待完整 JSON
      }
    })

    ctrlOut.setEncoding('utf8')
    ctrlOut.on('data', (chunk: string) => {
      entry.lineBuffer += chunk
      let newlineIndex = entry.lineBuffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const rawLine = entry.lineBuffer.slice(0, newlineIndex).trim()
        entry.lineBuffer = entry.lineBuffer.slice(newlineIndex + 1)
        newlineIndex = entry.lineBuffer.indexOf('\n')
        if (!rawLine) continue
        try {
          const parsed = JSON.parse(rawLine) as WorkerResponseFrame
          const resolver = entry.pendingLineResolver
          if (resolver) {
            entry.pendingLineResolver = undefined
            entry.pendingLineRejecter = undefined
            resolver(parsed)
          }
        } catch {
          const rejecter = entry.pendingLineRejecter
          if (rejecter) {
            entry.pendingLineResolver = undefined
            entry.pendingLineRejecter = undefined
            rejecter(Object.assign(new Error('沙盒控制通道返回非法帧'), { code: 'TOOL_EXECUTION_FAILED' }))
          }
        }
      }
    })

    // 持续排空 stderr 避免阻塞子进程
    child.stderr?.on('data', () => undefined)

    child.once('close', () => {
      entry.closed = true
      if (this.interpreters.get(entry.key) === entry) {
        this.interpreters.delete(entry.key)
      }
      const rejecter = entry.pendingLineRejecter
      if (rejecter) {
        entry.pendingLineResolver = undefined
        entry.pendingLineRejecter = undefined
        rejecter(Object.assign(new Error('沙盒解释器进程意外退出'), { code: 'TOOL_EXECUTION_FAILED' }))
      }
      resolveClose()
    })

    // 等待 worker 发出 ready 帧
    try {
      const ready = await this.waitForNextFrame(entry, STARTUP_TIMEOUT_MS)
      if (ready.type !== 'ready') {
        throw Object.assign(new Error('沙盒解释器启动协议握手失败'), { code: 'TOOL_EXECUTION_FAILED' })
      }
    } catch (error) {
      await this.destroyEntry(entry, 'oom_or_crashed', false)
      throw error
    }
    return entry
  }

  private runScriptFrame(
    entry: ResidentInterpreter,
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<WorkerResponseFrame> {
    if (signal.aborted) {
      return Promise.reject(Object.assign(new Error('脚本执行已取消'), { code: 'TOOL_CANCELLED' }))
    }
    const responsePromise = this.waitForNextFrame(entry, timeoutMs, signal)
    entry.ctrlIn.write(`${JSON.stringify(payload)}\n`)
    return responsePromise
  }

  private waitForNextFrame(
    entry: ResidentInterpreter,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkerResponseFrame> {
    return new Promise<WorkerResponseFrame>((resolve, reject) => {
      if (entry.closed) {
        reject(Object.assign(new Error('沙盒解释器已退出'), { code: 'TOOL_EXECUTION_FAILED' }))
        return
      }
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (entry.pendingLineResolver === onResolve) entry.pendingLineResolver = undefined
        if (entry.pendingLineRejecter === onReject) entry.pendingLineRejecter = undefined
      }
      const onResolve = (frame: WorkerResponseFrame) => {
        cleanup()
        resolve(frame)
      }
      const onReject = (error: Error) => {
        cleanup()
        reject(error)
      }
      const onAbort = () => {
        const timedOut = signal?.reason === 'tool-timeout'
        onReject(Object.assign(
          new Error(timedOut ? '脚本执行超时' : '脚本执行已取消'),
          { code: timedOut ? 'TOOL_TIMEOUT' : 'TOOL_CANCELLED' },
        ))
      }
      const timer = setTimeout(() => {
        onReject(Object.assign(new Error('脚本执行超时'), { code: 'TOOL_TIMEOUT' }))
      }, timeoutMs)
      timer.unref()
      signal?.addEventListener('abort', onAbort, { once: true })
      entry.pendingLineResolver = onResolve
      entry.pendingLineRejecter = onReject
    })
  }

  private signalProcessGroup(entry: ResidentInterpreter, signal: 'SIGSTOP' | 'SIGCONT'): boolean {
    const pid = entry.childPid ?? entry.process.pid
    if (!pid || entry.closed) return false
    try {
      process.kill(-pid, signal)
      return true
    } catch {
      try {
        process.kill(pid, signal)
        return true
      } catch {
        return false
      }
    }
  }

  private async destroyEntry(
    entry: ResidentInterpreter,
    reason: SandboxResetReason,
    recordNotice: boolean,
  ): Promise<void> {
    if (this.interpreters.get(entry.key) === entry) {
      this.interpreters.delete(entry.key)
    }
    if (recordNotice) {
      this.resetNotices.set(entry.sessionId, reason)
    }
    if (!entry.closed) {
      // 先向容器 PID 1（childPid）发 SIGKILL 触发内核原子回收整个 PID 命名空间，再兜底杀 bwrap 进程
      if (entry.childPid) {
        try { process.kill(entry.childPid, 'SIGKILL') } catch { /* ignore */ }
      }
      try { entry.process.kill('SIGKILL') } catch { /* ignore */ }
      try { entry.ctrlIn.end() } catch { /* ignore */ }
    }
    await entry.closePromise
  }

  private acquireExecutionSlot(signal: AbortSignal): Promise<void> {
    const maxConcurrent = this.capabilities.getEffectiveLimits().maxConcurrentExecutions
    if (this.activeExecutions < maxConcurrent) {
      this.activeExecutions += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(Object.assign(new Error('脚本执行已取消'), { code: 'TOOL_CANCELLED' }))
        return
      }
      const onGrant = () => {
        signal.removeEventListener('abort', onAbort)
        this.activeExecutions += 1
        resolve()
      }
      const onAbort = () => {
        const index = this.executionWaiters.indexOf(onGrant)
        if (index >= 0) this.executionWaiters.splice(index, 1)
        const timedOut = signal.reason === 'tool-timeout'
        reject(Object.assign(
          new Error(timedOut ? '等待沙盒执行槽超时' : '脚本执行已取消'),
          { code: timedOut ? 'TOOL_TIMEOUT' : 'TOOL_CANCELLED' },
        ))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.executionWaiters.push(onGrant)
    })
  }

  private releaseExecutionSlot(): void {
    this.activeExecutions = Math.max(0, this.activeExecutions - 1)
    const next = this.executionWaiters.shift()
    if (next) next()
  }
}
