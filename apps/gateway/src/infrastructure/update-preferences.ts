import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { KeikoUpdatePreferences } from '@keiko/protocol/gateway'
import { isKeikoDistributionSourceId } from '@keiko/protocol/gateway'
import { normalizeUpdateRegistry, updateError } from './update-support.js'
import { normalizeDirectChannel } from './registry-download.js'

/** 读取独立更新偏好；缺失返回 undefined，调用方可回退安装记录或 stable，不创建文件。 */
export function readUpdatePreferences(file: string): KeikoUpdatePreferences | undefined {
  try {
    assertRealPath(file)
    return validatePreferences(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw updateError('KEIKO_UPDATE_PREFERENCES_INVALID', '无法读取更新偏好，请检查 config/update.json 的格式、路径和文件权限。')
  }
}

/** 短时排他读改写，CLI 与页面共用；回调内读取最新字段，避免长时间更新结束后覆盖新的通道。 */
export function changeUpdatePreferences(
  file: string,
  change: (current: KeikoUpdatePreferences | undefined) => KeikoUpdatePreferences,
): KeikoUpdatePreferences {
  const lock = `${file}.lock`
  const temporary = `${file}.tmp.${crypto.randomUUID()}`
  let locked = false
  try {
    assertRealPath(file)
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    try { fs.mkdirSync(lock, { mode: 0o700 }); locked = true }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw updateError('KEIKO_UPDATE_PREFERENCES_BUSY', '更新偏好正在保存，请稍后重试；若进程曾异常退出，请确认没有保存操作后清理 config/update.json.lock。')
      }
      throw error
    }
    const next = validatePreferences(change(readUpdatePreferences(file)))
    fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, file)
    return next
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code?.startsWith('KEIKO_') || code === 'RESOURCE_VERSION_CONFLICT') throw error
    throw updateError('KEIKO_UPDATE_PREFERENCES_WRITE_FAILED', '更新偏好保存失败，请检查 config 目录和文件的写入权限。')
  } finally {
    if (locked) {
      try { fs.rmSync(temporary, { force: true }) }
      finally { fs.rmdirSync(lock) }
    }
  }
}

function validatePreferences(value: unknown): KeikoUpdatePreferences {
  const input = value as KeikoUpdatePreferences | null
  if (!input || Array.isArray(input) || input.version !== 1 || typeof input.channel !== 'string' ||
    typeof input.registry !== 'string' ||
    input.source !== undefined && !isKeikoDistributionSourceId(input.source) ||
    input.sourceType !== undefined && !['oss-distribution', 'legacy-oss', 'npm'].includes(input.sourceType)) {
    throw updateError('KEIKO_UPDATE_PREFERENCES_INVALID', '更新偏好格式无效。')
  }
  return {
    version: 1,
    channel: normalizeDirectChannel(input.channel),
    registry: normalizeUpdateRegistry(input.registry),
    ...(input.source ? { source: input.source } : {}),
    ...(input.sourceType ? { sourceType: input.sourceType } : {}),
  }
}

/** 偏好必须位于普通真实目录，拒绝符号链接和特殊文件；缺失的父目录由写入操作创建。 */
function assertRealPath(file: string): void {
  for (let current = file; ; current = path.dirname(current)) {
    try {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink() || (current === file ? !stat.isFile() : !stat.isDirectory())) {
        throw updateError('KEIKO_UPDATE_PREFERENCES_INVALID', '更新偏好必须使用真实目录中的普通文件。')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (path.dirname(current) === current) return
  }
}
