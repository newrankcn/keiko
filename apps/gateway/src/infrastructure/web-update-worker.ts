import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { KeikoDesktopInstallation, KeikoUpdateResult } from '@keiko/protocol/gateway'
import { resolveWebUpdateLauncher } from './web-update-launcher.js'
import { beginTrackedUpdateSpawn, changeUpdateOperation, isUpdateProcessAlive, readUpdateJson, readUpdateOperation, reportUpdateStage, updateProcessIdentity } from './web-update-state.js'
import { WebUpdateTask } from './web-update-task.js'
import { updateError } from './update-error.js'
import { applyServiceDistributionOperation } from './service-distribution-worker.js'
import { applyDesktopDistributionOperation } from './desktop-update-worker.js'
import { currentUpdateWorkerArtifact, verifyUpdateWorkerArtifact } from './update-worker-artifact.js'

/** 新完整包只转交显式 Keiko HTTP 凭据及代理配置，不包含 npm 配置或 Gateway Token。 */
export const DISTRIBUTION_ENVIRONMENT_KEYS = [
  'KEIKO_REGISTRY_AUTH',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
] as const

/** 历史 SEA 更新继续兼容用户 npm 认证配置，不用于新完整包。 */
export const UPDATE_ENVIRONMENT_KEYS = [...DISTRIBUTION_ENVIRONMENT_KEYS,
  'NPM_CONFIG_USERCONFIG', 'npm_config_userconfig', 'NPM_TOKEN', 'NODE_AUTH_TOKEN',
] as const

/** 一次性执行器：结果落盘后释放所有计时器和句柄；硬超时只记录中断，不伪造恢复成功。 */
export async function runWebUpdateWorker(dataRoot: string, operationId: string, resumeDesktop = false): Promise<number> {
  if (!path.isAbsolute(dataRoot)) throw updateError('INVALID_ARGUMENTS', '更新数据目录必须为绝对路径。')
  const task = new WebUpdateTask(dataRoot, operationId)
  const original = readUpdateOperation(dataRoot)
  if (!original || original.id !== operationId || (resumeDesktop ? original.candidate?.manifest.kind !== 'desktop' || original.state === 'succeeded'
    : original.state !== 'running')) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已结束或不存在。')
  if (original.candidate) {
    const worker = currentUpdateWorkerArtifact()
    if (!worker || path.resolve(worker.root) !== path.join(task.directory, 'artifact')) {
      throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '完整包更新必须由原操作的独立运行环境执行。')
    }
    const desktop = original.candidate.manifest.kind === 'desktop'
      ? readUpdateJson(path.join(task.directory, 'desktop-installation.json')) as KeikoDesktopInstallation | undefined : undefined
    await verifyUpdateWorkerArtifact(worker, original.previousGatewayVersion, { appVersion: desktop?.bundle.appVersion, recheck: resumeDesktop })
  }
  if (resumeDesktop) {
    if (original.pendingSpawns.length || original.processes.some(isUpdateProcessAlive) || await task.isActive()) {
      throw updateError('KEIKO_UPDATE_BUSY', '原更新任务或子进程仍在运行，或启动事实未知，保留原记录。')
    }
    // 原系统任务已确认结束；恢复在独立副本执行，保留代码与候选，只移除旧任务定义/退出结果。
    await task.cleanup(true)
  }
  const contextFile = path.join(task.directory, 'context.json')
  const context = readUpdateJson(contextFile) as Record<string, unknown> | undefined
  if (!context && !resumeDesktop) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新临时上下文不存在。')
  if (context) fs.rmSync(contextFile)
  for (const key of original.candidate ? DISTRIBUTION_ENVIRONMENT_KEYS : UPDATE_ENVIRONMENT_KEYS) {
    if (typeof context?.[key] === 'string') process.env[key] = context[key]
  }
  process.env.KEIKO_WEB_UPDATE_ROOT = dataRoot
  process.env.KEIKO_WEB_UPDATE_ID = operationId
  process.env.KEIKO_WEB_UPDATE_DEADLINE = String((resumeDesktop ? Date.now() : Date.parse(original.startedAt)) + 60 * 60_000)
  const identity = updateProcessIdentity(process.pid)
  if (!identity) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新执行器身份不可确认。')
  changeUpdateOperation(dataRoot, (current) => {
    if (!current || current.id !== operationId || (!resumeDesktop && current.processes.length)) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新执行器已被接管。')
    if (resumeDesktop && (current.state !== original.state || JSON.stringify(current.processes) !== JSON.stringify(original.processes) ||
        current.pendingSpawns.length || current.processes.some(isUpdateProcessAlive))) throw updateError('KEIKO_UPDATE_BUSY', '原更新事实已变化或其他恢复器已启动。')
    return { ...current, state: 'running', finishedAt: undefined, error: undefined, processes: [identity] }
  })
  let exitCode = 1
  let wasInterrupted = false
  try {
    console.error('Keiko update started:', JSON.stringify({ operationId, targetVersion: original.targetVersion, resumeDesktop }))
    reportUpdateStage('preparing')
    if (original.candidate) {
      const result = original.candidate.manifest.kind === 'desktop'
        ? await applyDesktopDistributionOperation(dataRoot, task.directory, original)
        : await applyServiceDistributionOperation(dataRoot, task.directory, original)
      changeUpdateOperation(dataRoot, (current) => {
        if (!current || current.id !== operationId) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
        return { ...current, state: 'succeeded', finishedAt: new Date().toISOString(), result, error: undefined }
      })
      return 0
    }
    const launcher = resolveWebUpdateLauncher(dataRoot)
    const payload = await new Promise<{ code: number | null; stdout: string; interrupted: boolean }>((resolve, reject) => {
      const finishTracking = beginTrackedUpdateSpawn()
      const child = spawn(launcher.command.executable, [...launcher.command.args, 'update',
        '--target-version', original.targetVersion,
        '--channel', original.channel, '--registry', original.registry, '--data-root', dataRoot, '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
        detached: process.platform !== 'win32', env: launcher.env,
      })
      let stdout = ''
      let interrupted = false
      let trackingError: unknown
      const logFile = path.join(task.directory, 'update.log')
      let logBuffer = ''
      let logBytes = 0
      const writeLog = (value: string) => {
        if (logBytes >= 10 * 1024 * 1024) return
        const safe = redact(value)
        try { fs.appendFileSync(logFile, safe, { mode: 0o600 }); logBytes += Buffer.byteLength(safe) } catch { /* 结果文件仍是事实源。 */ }
      }
      const log = (chunk: Buffer) => {
        logBuffer += chunk.toString()
        const newline = logBuffer.lastIndexOf('\n')
        if (newline >= 0) { writeLog(logBuffer.slice(0, newline + 1)); logBuffer = logBuffer.slice(newline + 1) }
        if (logBuffer.length > 64 * 1024) { writeLog('[过长日志行已省略]\n'); logBuffer = '' }
      }
      child.stdout!.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-2_000_000) })
      child.stderr!.on('data', log)
      const requestStop = () => {
        interrupted = true
        // Windows 由 CLI 自身的共享截止时间协作收口，避免 SIGTERM 被实现为直接强杀。
        if (process.platform !== 'win32' && child.pid) { try { process.kill(-child.pid, 'SIGTERM') } catch { /* close 负责收口。 */ } }
      }
      const soft = setTimeout(requestStop, Math.max(0, Number(process.env.KEIKO_WEB_UPDATE_DEADLINE) - Date.now()))
      const hard = setTimeout(() => {
        interrupted = true
        const current = readUpdateOperation(dataRoot)
        const cleanupDeadline = Date.now() + 10_000
        for (const entry of [...(current?.processes ?? [])].reverse()) {
          // Windows 专用任务启动器在 worker 退出后关闭 Job，统一结束后代，不能逐 PID 查询延长硬期限。
          if (process.platform === 'win32' || Date.now() >= cleanupDeadline) break
          if (entry.pid === process.pid) continue
          try {
            if (!isUpdateProcessAlive(entry)) continue
            try { process.kill(-entry.pid, 'SIGKILL') } catch { process.kill(entry.pid, 'SIGKILL') }
          } catch { /* 保留进程身份，Gateway 对未知状态继续关闭准入。 */ }
        }
        // 根命令可能已退出但遗留管道；关闭读取端，使执行器仍能有界退出。
        child.stdout?.destroy()
        child.stderr?.destroy()
        dispose()
        resolve({ code: null, stdout, interrupted: true })
      }, Math.max(0, Number(process.env.KEIKO_WEB_UPDATE_DEADLINE) + 5 * 60_000 - Date.now()))
      process.once('SIGINT', requestStop)
      process.once('SIGTERM', requestStop)
      const dispose = () => {
        if (logBuffer) { writeLog(logBuffer); logBuffer = '' }
        clearTimeout(soft); clearTimeout(hard)
        process.removeListener('SIGINT', requestStop); process.removeListener('SIGTERM', requestStop)
      }
      child.once('error', (error) => {
        dispose()
        try { finishTracking?.() } catch { /* 未知标记保留，禁止重复执行。 */ }
        reject(error)
      })
      child.once('close', (code) => {
        dispose()
        if (trackingError) reject(trackingError)
        else resolve({ code, stdout, interrupted })
      })
      try { if (child.pid) finishTracking?.(child.pid) }
      catch (error) { trackingError = error; requestStop(); if (process.platform === 'win32') child.kill() }
    })
    wasInterrupted = payload.interrupted
    let output: { ok?: boolean; error?: { code?: string; message?: string } } & Partial<KeikoUpdateResult>
    try { output = JSON.parse(payload.stdout.trim()) as typeof output }
    catch { throw updateError('KEIKO_UPDATE_COMMAND_FAILED', '更新入口未返回有效结果，请查看 runtime/update-runner/' + operationId + '/update.log。') }
    const validResult = typeof output.channel === 'string' && typeof output.previousVersion === 'string' &&
      typeof output.gateway === 'object' && output.gateway !== null
    const succeeded = !payload.interrupted && payload.code === 0 && output.ok === true && validResult && typeof output.targetVersion === 'string' &&
      output.targetVersion === original.targetVersion
    changeUpdateOperation(dataRoot, (current) => {
      if (!current || current.id !== operationId) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
      const { ok: _ok, error: _error, ...result } = output
      return { ...current, state: payload.interrupted ? 'interrupted' : succeeded ? 'succeeded' : 'failed',
        finishedAt: new Date().toISOString(), ...(validResult ? { result: result as KeikoUpdateResult } : {}),
        ...(!succeeded ? { error: { code: payload.interrupted ? 'KEIKO_UPDATE_INTERRUPTED' : output.error?.code ?? 'KEIKO_UPDATE_COMMAND_FAILED',
          message: redact(output.error?.message ?? '更新未完成，请查看更新日志并确认实际运行版本。') } } : {}) }
    })
    exitCode = succeeded ? 0 : 1
  } catch (error) {
    wasInterrupted ||= (error as { code?: string })?.code === 'KEIKO_UPDATE_INTERRUPTED' || (error as Error)?.name === 'AbortError'
    const failure = { code: wasInterrupted ? 'KEIKO_UPDATE_INTERRUPTED' : (error as { code?: string })?.code ?? 'KEIKO_UPDATE_COMMAND_FAILED',
      message: redact(error instanceof Error ? error.message : String(error)) }
    console.error('Keiko update failed:', JSON.stringify({ operationId, ...failure }))
    changeUpdateOperation(dataRoot, (current) => {
      if (!current || current.id !== operationId) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
      return { ...current, state: wasInterrupted ? 'interrupted' : 'failed', finishedAt: new Date().toISOString(), error: failure }
    })
  }
  return exitCode
}

/** 页面及日志不输出环境凭据或带账号的 URL；保留错误码及可用于修复的诊断。 */
function redact(message: string): string {
  let value = message.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/((?:_authToken|_password|authorization)\s*[=:]\s*)[^\s]+/gi, '$1[redacted]')
  for (const key of ['KEIKO_REGISTRY_AUTH', 'NPM_TOKEN', 'NODE_AUTH_TOKEN']) {
    const secret = process.env[key]
    if (secret) {
      value = value.split(secret).join('[redacted]')
      const token = secret.replace(/^(?:Bearer|Basic)\s+/i, '')
      if (token) value = value.split(token).join('[redacted]')
    }
  }
  return value.slice(-16_000)
}

