import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { CHAT_ATTACHMENT_LIMITS, CHAT_DOCUMENT_READ_LIMITS } from '@keiko/protocol/domain'
import type { ChatDocumentFormat, ChatDocumentReadOptions, ChatDocumentReadResult } from '@keiko/protocol/domain'
import { resolveGatewayDistPath } from './app-root.js'

const MAX_ACTIVE = 2
const MAX_WAITING = 8
const WORKER_TIMEOUT_MS = 10_000
const MAX_RESPONSE = CHAT_DOCUMENT_READ_LIMITS.maxOutputBytes + 1024
const PERMISSIONS = process.allowedNodeEnvironmentFlags.has('--permission') && process.allowedNodeEnvironmentFlags.has('--allow-fs-read')
const SAFE_ERRORS = new Set(['ATTACHMENT_INVALID', 'ATTACHMENT_LIMIT_EXCEEDED', 'ATTACHMENT_READ_UNAVAILABLE', 'TOOL_ARGUMENT_INVALID', 'TOOL_OUTPUT_TOO_LARGE'])

/** 私有定长头：不透传附件 ID、文件名、宿主路径或执行环境。 */
export type DocumentWorkerRequest =
  | { op: 'inspect'; format: ChatDocumentFormat }
  | { op: 'read'; format: ChatDocumentFormat; options: ChatDocumentReadOptions; budget: number }

function failure(message: string, code = 'ATTACHMENT_READ_UNAVAILABLE'): Error {
  return Object.assign(new Error(message), { code })
}

/** 独立进程执行固定 WASM 解析，不是模型代码执行器；进程退出前不交回资源槽位。 */
export class AttachmentDocumentReader {
  private readonly worker: string | undefined
  private readonly waiting: Array<() => void> = []
  private active = 0

  constructor() {
    if (!PERMISSIONS) return
    try {
      const worker = realpathSync(resolveGatewayDistPath('attachment-document-worker.mjs'))
      // Node 权限路径中的通配符会扩大读取范围；这样的安装路径不启用解析。
      if (!worker.includes('*') && statSync(worker).isFile()) this.worker = worker
    } catch { /* 未编译的宿主保留文本和图片，不声明文档读取。 */ }
  }

  get available(): boolean { return Boolean(this.worker) }

  /** 上传阶段仅核对文档结构，不抽取页、表或单元格正文。 */
  async inspect(format: ChatDocumentFormat, bytes: Buffer, signal?: AbortSignal): Promise<void> {
    await this.execute({ op: 'inspect', format }, bytes, signal)
  }

  /** 只接受 Gateway 已验证身份和授权的字节，输出受同一工具预算限制。 */
  async read(format: ChatDocumentFormat, bytes: Buffer, options: ChatDocumentReadOptions, budget: number, signal: AbortSignal): Promise<ChatDocumentReadResult> {
    if (!Number.isSafeInteger(budget) || budget < 64) throw failure('文档工具输出预算不足', 'TOOL_OUTPUT_TOO_LARGE')
    const result = await this.execute({ op: 'read', format, options, budget: Math.min(budget, CHAT_DOCUMENT_READ_LIMITS.maxOutputBytes) }, bytes, signal)
    if (!result || result.format !== format) throw failure('文档解析器返回无效结果')
    return result
  }

  private async execute(request: DocumentWorkerRequest, bytes: Buffer, parent?: AbortSignal): Promise<ChatDocumentReadResult | null> {
    if (!this.worker) throw failure('当前 Gateway 不支持 PDF 或 Excel 读取')
    if (bytes.length > CHAT_ATTACHMENT_LIMITS.maxFileBytes) throw failure('单个附件不能超过 10 MiB', 'ATTACHMENT_TOO_LARGE')
    const timeout = AbortSignal.timeout(WORKER_TIMEOUT_MS)
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
    let release: (() => void) | undefined
    try {
      release = await this.acquire(signal)
      signal.throwIfAborted()
      return await dispatch(this.worker, request, bytes, signal)
    } catch (error) {
      if (parent?.aborted) throw parent.reason
      if (timeout.aborted) throw failure('文档解析超时，请拆分文件或缩小读取范围', 'ATTACHMENT_LIMIT_EXCEEDED')
      throw error
    } finally { release?.() }
  }

  private async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.active < MAX_ACTIVE) this.active++
    else {
      if (this.waiting.length >= MAX_WAITING) throw failure('文档解析任务较多，请稍后重试', 'ATTACHMENT_LIMIT_EXCEEDED')
      await new Promise<void>((resolve, reject) => {
        const start = () => { signal.removeEventListener('abort', abort); resolve() }
        const abort = () => { this.waiting.splice(this.waiting.indexOf(start), 1); reject(signal.reason) }
        this.waiting.push(start)
        signal.addEventListener('abort', abort, { once: true })
      })
    }
    return () => {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }
}

/** 最小环境、单文件读取许可、无 Shell；Node 堆与 WASM 内存分别限额。WASM 导入由子进程自身再收窄。 */
function dispatch(worker: string, request: DocumentWorkerRequest, bytes: Buffer, signal: AbortSignal): Promise<ChatDocumentReadResult | null> {
  const config = Buffer.from(JSON.stringify(request))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(config.length)
  return new Promise((resolve, reject) => {
    const args = ['--permission', '--allow-fs-read=' + worker, '--disallow-code-generation-from-strings',
      '--max-old-space-size=96', '--wasm-max-mem-pages=4096', worker]
    const child = spawn(process.execPath, args, { cwd: path.dirname(worker), env: {}, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    let issue: unknown
    let total = 0
    const buffers: Buffer[] = []
    const stop = (error: unknown) => { issue ??= error; child.kill('SIGKILL') }
    const abort = () => stop(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    child.on('error', () => { issue ??= failure('无法启动文档解析进程') })
    child.stdin.on('error', () => { /* EPIPE 由退出码统一映射，避免把进程路径暴露给模型。 */ })
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_RESPONSE) stop(failure('文档解析结果超出预算', 'TOOL_OUTPUT_TOO_LARGE'))
      else buffers.push(chunk)
    })
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort)
      if (issue !== undefined) { reject(issue); return }
      if (code !== 0) { reject(failure('文档无法解析或超过资源限制', 'ATTACHMENT_INVALID')); return }
      try {
        const reply = JSON.parse(Buffer.concat(buffers, total).toString('utf8')) as { result?: ChatDocumentReadResult | null; error?: { message: string; code: string } }
        if (reply.error && SAFE_ERRORS.has(reply.error.code) && typeof reply.error.message === 'string') {
          reject(failure(reply.error.message, reply.error.code)); return
        }
        if (request.op === 'inspect' && reply.result === null) resolve(null)
        else if (request.op === 'read' && reply.result && Buffer.byteLength(JSON.stringify(reply.result)) <= request.budget) resolve(reply.result)
        else reject(failure('文档解析器返回无效结果'))
      } catch { reject(failure('文档解析器返回无效结果')) }
    })
    if (signal.aborted) abort()
    else { child.stdin.write(header); child.stdin.write(config); child.stdin.end(bytes) }
  })
}
