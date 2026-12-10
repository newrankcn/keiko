import {
  BACKUP_LIMITS,
  BACKUP_SCOPES,
  GATEWAY_ERROR_CODES,
  type BackupManifest,
  type BackupScope,
} from '@keiko/protocol/gateway'
import { assertSafeBackupArchivePath } from './backup-tar.js'

/** 按协议顺序返回已选范围，拒绝空集、重复项与未知项。 */
export function parseBackupScopes(value: unknown, code: string = 'INVALID_ARGUMENTS'): BackupScope[] {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length) {
    throw Object.assign(new Error('备份范围必须至少选择一项，且不能重复'), { code })
  }
  const scopes = BACKUP_SCOPES.filter((scope) => value.includes(scope))
  if (scopes.length !== value.length) {
    throw Object.assign(new Error('备份包含不支持的范围'), { code })
  }
  return scopes
}

/** 校验清单版本、路径和哈希记录。按项备份禁止携带 SQLite 快照。 */
export function parseBackupManifest(raw: Buffer): BackupManifest {
  let doc: Partial<BackupManifest> | null
  try {
    doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as Partial<BackupManifest> | null
  } catch {
    throw invalidBackupArchive('备份清单 manifest.json 格式无效')
  }
  if (!doc || doc.format !== 'keiko-backup') throw invalidBackupArchive('不是有效的 Keiko 备份清单')
  if (doc.formatVersion !== 1 && doc.formatVersion !== 2) {
    throw Object.assign(new Error('当前程序不支持此备份清单版本'), { code: GATEWAY_ERROR_CODES.BACKUP_VERSION_INCOMPATIBLE })
  }
  if (typeof doc.keikoVersion !== 'string' || typeof doc.createdAt !== 'string' ||
      typeof doc.sourcePlatform !== 'string' || typeof doc.sourceArch !== 'string' ||
      typeof doc.includesGlobalSkills !== 'boolean' || !doc.counts ||
      ![doc.counts.files, doc.counts.bytes, doc.counts.agents, doc.counts.extensions].every(isNonnegativeInteger) ||
      typeof doc.counts.hasVault !== 'boolean' || typeof doc.counts.hasTelemetry !== 'boolean' ||
      !Array.isArray(doc.warnings) || doc.warnings.some((warning) => !warning || typeof warning.code !== 'string' ||
        typeof warning.message !== 'string' || (warning.path !== undefined && typeof warning.path !== 'string')) ||
      !Array.isArray(doc.files) || !Array.isArray(doc.databases) ||
      doc.files.length > BACKUP_LIMITS.maxFiles) {
    throw invalidBackupArchive('备份清单结构不完整')
  }
  const files = new Set<string>()
  for (const entry of doc.files) {
    if (!entry || typeof entry.path !== 'string' || assertSafeBackupArchivePath(entry.path) !== entry.path ||
        entry.path === 'manifest.json' || files.has(entry.path) || !isNonnegativeInteger(entry.bytes) ||
        !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777 ||
        typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw invalidBackupArchive('备份清单包含非法或重复的文件记录')
    }
    files.add(entry.path)
  }
  if (doc.formatVersion === 2) {
    doc.scopes = parseBackupScopes(doc.scopes, GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID)
    if (doc.databases.length) throw invalidBackupArchive('按项备份不能包含数据库快照')
  } else {
    if (doc.scopes !== undefined) throw invalidBackupArchive('全量备份清单不能包含按项范围')
    for (const entry of doc.databases) {
      if (!entry || !files.has(entry.path) || !['global', 'agent', 'telemetry'].includes(entry.role)) {
        throw invalidBackupArchive('备份清单包含非法数据库文件记录')
      }
    }
  }
  return doc as BackupManifest
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** 返回标准归档错误，调用方仅提供结构、范围或路径诊断。 */
export function invalidBackupArchive(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID })
}
