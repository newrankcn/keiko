import type { BackupExportInput } from '@keiko/protocol/gateway'
import { exportBackupStream } from './api.js'

export interface BackupDownloadResult {
  fileName: string
  bytes: number
}

/**
 * 发起在线备份（加密可选）并流式读取响应，实时回调已接收字节数，结束后触发浏览器保存 `.keiko-backup` 文件。
 */
export async function downloadBackup(
  input: BackupExportInput,
  options?: { signal?: AbortSignal; onProgress?: (receivedBytes: number) => void },
): Promise<BackupDownloadResult> {
  const response = await exportBackupStream(input, options?.signal)
  const fileName = parseDownloadFileName(response.headers.get('Content-Disposition')) ?? defaultBackupFileName()
  const chunks: BlobPart[] = []
  let receivedBytes = 0

  if (response.body) {
    const reader = response.body.getReader()
    try {
      while (true) {
        options?.signal?.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          chunks.push(new Uint8Array(value))
          receivedBytes += value.byteLength
          options?.onProgress?.(receivedBytes)
        }
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      throw error
    } finally {
      reader.releaseLock()
    }
  } else {
    const buffer = await response.arrayBuffer()
    receivedBytes = buffer.byteLength
    chunks.push(buffer)
    options?.onProgress?.(receivedBytes)
  }

  const blob = new Blob(chunks, { type: 'application/octet-stream' })
  const objectUrl = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = fileName
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000)
  }

  return { fileName, bytes: receivedBytes }
}

/** 将字节数格式化为易读体积标签。 */
export function formatBackupBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`
}

function parseDownloadFileName(header: string | null): string | null {
  if (!header) return null
  const match = /filename="([^"]+)"/i.exec(header)
  return match?.[1]?.trim() || null
}

function defaultBackupFileName(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-')
  return `keiko-backup-${stamp}.keiko-backup`
}
