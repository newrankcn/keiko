import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { KeikoStorageError, STORAGE_ERROR_CODES } from '@keiko/protocol'
import type { StorageInstanceLock } from './instance-lock.js'

/**
 * 在数据目录锁内读取持久实例身份；仅文件缺失时生成 16 字符的随机 ID。
 * 身份随数据目录迁移保留，损坏、符号链接或读写失败均报错，不自动替换已有身份。
 */
export function loadOrCreateGatewayInstanceId(configPath: string, lock: StorageInstanceLock): string {
  if (!lock.acquired) throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_LOCKED, 'Gateway 身份初始化需要持有数据目录实例锁。')
  const filePath = path.join(configPath, 'gateway-identity.json')
  try {
    if (!fs.lstatSync(filePath).isFile()) throw new Error('身份文件必须是普通文件')
    const value: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('身份文件格式无效')
    const identity = value as Record<string, unknown>
    if (identity.version !== 1 || typeof identity.instanceId !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(identity.instanceId) ||
        Object.keys(identity).some((key) => key !== 'version' && key !== 'instanceId')) throw new Error('身份文件版本或实例 ID 无效')
    return identity.instanceId
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
        `无法读取 Gateway 身份文件 ${filePath}；请检查文件格式与访问权限，原文件未被替换。`)
    }
  }

  const instanceId = crypto.randomBytes(12).toString('base64url')
  const temporaryPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify({ version: 1, instanceId }, null, 2)}\n`, {
      encoding: 'utf8', mode: 0o600, flag: 'wx',
    })
    const descriptor = fs.openSync(temporaryPath, 'r+')
    try { fs.fsyncSync(descriptor) } finally { fs.closeSync(descriptor) }
    fs.renameSync(temporaryPath, filePath)
    if (process.platform !== 'win32') {
      const directory = fs.openSync(configPath, 'r')
      try { fs.fsyncSync(directory) } finally { fs.closeSync(directory) }
    }
    return instanceId
  } catch {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_OPEN_FAILED, `无法保存 Gateway 身份文件：${filePath}`)
  } finally {
    fs.rmSync(temporaryPath, { force: true })
  }
}
