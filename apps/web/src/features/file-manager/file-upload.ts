import { GatewayConnectionError } from '@keiko/gateway-client'
import { FILE_MANAGER_UPLOAD_MAX_BYTES, GATEWAY_ERROR_CODES, type FileUploadInput, type FileUploadResult } from '@keiko/protocol/gateway'
import type { FileManagerAdapter } from './adapter.js'

/** Web 单次选择的文件上限，多选文件与文件夹共用。 */
export const MAX_FILES_PER_UPLOAD = 100

export type FileUploadSelectionKind = 'files' | 'folder'

/** 保留浏览器提供的文件名。文件夹模式的路径包含顶层文件夹。 */
export interface SelectedUploadFile {
  file: File
  path: string
}

export interface FileUploadSelection {
  count: number
  files: SelectedUploadFile[]
}

/** 超限时保留实际数量供界面提示，整批不进入上传队列。 */
export function readFileUploadSelection(files: ArrayLike<File>, kind: FileUploadSelectionKind): FileUploadSelection {
  const count = files.length
  return {
    count,
    files: count > MAX_FILES_PER_UPLOAD ? [] : Array.from(files, (file) => ({
      file,
      path: kind === 'folder' ? file.webkitRelativePath : file.name,
    })),
  }
}

/** 预检只检查大小与文件选择器是否提供路径，路径是否合法由 Gateway 判断。 */
export function fileUploadIssue({ file, path }: SelectedUploadFile): string | undefined {
  if (file.size > FILE_MANAGER_UPLOAD_MAX_BYTES) return '文件超过 10 MiB'
  if (!path) return '无法读取文件夹中的路径'
  return undefined
}

/** 未确认表示请求可能已提交，调用方需要刷新目录核对。 */
export type FileUploadOutcome = { item: SelectedUploadFile } & (
  | { status: 'uploaded'; entry: FileUploadResult }
  | { status: 'skipped'; message?: string }
  | { status: 'failed' | 'unconfirmed'; message: string }
)

type Decision = 'skip' | 'overwrite'

interface UploadBatchOptions {
  destination: Pick<FileUploadInput, 'root' | 'directory'>
  upload: NonNullable<FileManagerAdapter['uploadFile']>
  signal: AbortSignal
  onProgress: (status: 'waiting' | 'uploading') => void
  onConflict: (item: SelectedUploadFile, changed: boolean) => Promise<Decision>
  onResult: (result: FileUploadOutcome) => void
}

/** 串行处理同一批文件。取消后保留已得到的结果，阻止后续请求。 */
export async function runFileUploadBatch(selection: FileUploadSelection, options: UploadBatchOptions): Promise<FileUploadOutcome[]> {
  const results: FileUploadOutcome[] = []
  if (selection.count > MAX_FILES_PER_UPLOAD) return results
  for (const item of selection.files) {
    if (options.signal.aborted) break
    try {
      const result = await uploadOneFile(item, options)
      results.push(result)
      options.onResult(result)
    } catch (cause) {
      if (!options.signal.aborted) throw cause
      break
    }
  }
  return results
}

async function uploadOneFile(item: SelectedUploadFile, options: UploadBatchOptions): Promise<FileUploadOutcome> {
  const message = fileUploadIssue(item)
  if (message) return { item, status: 'skipped', message }

  const { signal } = options
  let expectedRevision: string | null = null
  let retryDelay = 1000
  let waiting = false
  const resume = () => {
    if (!waiting) return
    waiting = false
    if (!signal.aborted) options.onProgress('uploading')
  }
  signal.throwIfAborted()
  options.onProgress('uploading')
  while (true) {
    signal.throwIfAborted()
    try {
      const entry = await options.upload({ ...options.destination, path: item.path, expectedRevision }, item.file, signal)
      resume()
      return { item, status: 'uploaded', entry }
    } catch (cause) {
      if (cause instanceof GatewayConnectionError && cause.status === 503 && cause.code === GATEWAY_ERROR_CODES.UPLOAD_BUSY) {
        signal.throwIfAborted()
        if (!waiting) options.onProgress('waiting')
        waiting = true
        await waitToRetry(retryDelay * (0.8 + Math.random() * 0.2), signal)
        retryDelay = Math.min(retryDelay * 2, 10_000)
        continue
      }
      resume()
      const conflict = expectedRevision === null ? GATEWAY_ERROR_CODES.FILE_ALREADY_EXISTS : GATEWAY_ERROR_CODES.RESOURCE_VERSION_CONFLICT
      if (cause instanceof GatewayConnectionError && cause.status === 409 && cause.code === conflict && cause.currentRevision) {
        signal.throwIfAborted()
        const decision = await options.onConflict(item, expectedRevision !== null)
        if (decision === 'skip') return { item, status: 'skipped' }
        expectedRevision = cause.currentRevision
        retryDelay = 1000
        continue
      }
      return uploadFailure(item, cause)
    }
  }
}

function waitToRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, delay)
    const cancel = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

function uploadFailure(item: SelectedUploadFile, cause: unknown): FileUploadOutcome {
  const error = cause instanceof GatewayConnectionError ? cause : undefined
  let message: string
  switch (error?.code) {
    case GATEWAY_ERROR_CODES.UPLOAD_TOO_LARGE:
      message = '文件超过 10 MiB，无法上传。'
      break
    case GATEWAY_ERROR_CODES.FILE_ALREADY_EXISTS:
      message = '同名项目无法覆盖。请选择其他保存位置。'
      break
    case GATEWAY_ERROR_CODES.RESOURCE_VERSION_CONFLICT:
      message = '文件或所在文件夹已变化。请刷新文件列表后再试。'
      break
    case 'INVALID_ARGUMENTS':
      message = '文件名或路径无效。请检查后再试。'
      break
    case 'PATH_ESCAPE':
      message = '请选择实际的文件夹，再上传文件。'
      break
    case 'DIRECTORY_NOT_FOUND':
    case 'FILE_NOT_FOUND':
    case 'PARENT_DIRECTORY_NOT_FOUND':
      message = '保存位置已不存在。请重新选择文件夹。'
      break
    case 'PATH_FORBIDDEN':
    case GATEWAY_ERROR_CODES.PERMISSION_DENIED:
      message = '没有权限上传到这个位置。'
      break
    case GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED:
    case GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID:
    case GATEWAY_ERROR_CODES.GATEWAY_CREDENTIALS_UNAVAILABLE:
      message = '请重新登录后再试。'
      break
    case GATEWAY_ERROR_CODES.GATEWAY_NOT_READY:
    case 'KEIKO_UPDATE_BUSY':
      message = '暂时无法上传。请稍后再试。'
      break
    case 'INVALID_PATH':
      message = '无法将文件保存到这个位置。请检查磁盘空间，或选择其他文件夹。'
      break
    default:
      if (error?.status === 413) {
        message = '文件未能上传。请联系管理员检查上传大小限制。'
      } else if (error?.status === 408 && error.responseCode !== undefined) {
        message = '上传超时。请检查网络后再试。'
      } else if (error?.responseCode !== undefined && error.status !== undefined && error.status < 500) {
        message = '无法上传这个文件。请检查文件和保存位置后再试。'
      } else {
        return { item, status: 'unconfirmed', message: '暂时无法确认这个文件是否上传成功。请刷新文件列表确认。' }
      }
  }
  return { item, status: 'failed', message }
}
