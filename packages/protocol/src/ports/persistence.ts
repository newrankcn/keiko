/**
 * 持久化与存储基础设施稳定错误码
 */
export const STORAGE_ERROR_CODES = {
  STORAGE_HOME_INVALID: 'STORAGE_HOME_INVALID',
  STORAGE_PERMISSION_DENIED: 'STORAGE_PERMISSION_DENIED',
  STORAGE_LOCKED: 'STORAGE_LOCKED',
  STORAGE_OPEN_FAILED: 'STORAGE_OPEN_FAILED',
  STORAGE_VERSION_UNSUPPORTED: 'STORAGE_VERSION_UNSUPPORTED',
  STORAGE_IDENTITY_MISMATCH: 'STORAGE_IDENTITY_MISMATCH',
  STORAGE_CONSISTENCY_ERROR: 'STORAGE_CONSISTENCY_ERROR',
  STORAGE_ID_CONFLICT: 'STORAGE_ID_CONFLICT',
  SETTINGS_INVALID: 'SETTINGS_INVALID',
} as const

export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[keyof typeof STORAGE_ERROR_CODES]

/**
 * 持久化层标准领域异常
 */
export class KeikoStorageError extends Error {
  readonly code: StorageErrorCode

  constructor(code: StorageErrorCode, message: string) {
    super(message)
    this.name = 'KeikoStorageError'
    this.code = code
  }
}
