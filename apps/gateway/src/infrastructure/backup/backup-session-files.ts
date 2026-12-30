import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { BackupFileManifestEntry } from '@keiko/protocol/gateway'
import { SESSION_FILE_DIRECTORY, SANDBOX_INPUT_PROJECTION, snapshotSessionFiles } from '../database/sqlite-session-files.js'
import { resolveSessionStorageDirectory, type StoragePaths } from '../storage-path.js'
import { verifySessionFile } from '../sandbox/session-file-reader.js'
import { assertSafeBackupArchivePath } from './backup-tar.js'

const MANAGED_ROOT = /^payload\/agents\/[^/]+\/sessions\/[^/]+\/session-files(?:\/|$)/u

/** 私有原件由快照清单单独加入；沙盒投影可重建，不能按目录遍历备份。 */
export function skipDerivedSessionFiles(name: string, archivePath: string): boolean {
  return MANAGED_ROOT.test(archivePath) ||
    ((name === '.message-files' || name === SANDBOX_INPUT_PROJECTION) &&
      /^payload\/agents\/[^/]+\/sessions\/[^/]+\/sandbox\/[^/]+$/u.test(archivePath))
}

function archiveFile(agentId: string, sessionId: string, key: string): string {
  return assertSafeBackupArchivePath(`payload/agents/${agentId}/sessions/${sessionId}/${SESSION_FILE_DIRECTORY}/${key}`)
}

interface PinnedSessionFile {
  archivePath: string
  tempPath: string
  sha256: string
  byteSize: number
}

/** 只固定 SQLite 快照确认的原件；删除竞争或摘要不一致使备份失败，而非输出断链归档。 */
export async function pinSessionFileBackup(paths: StoragePaths, agentId: string, snapshot: string, tempDirectory: string,
  signal?: AbortSignal): Promise<PinnedSessionFile[]> {
  const db = new Database(snapshot, { readonly: true, fileMustExist: true })
  const files = (() => { try { return snapshotSessionFiles(db) } finally { db.close() } })()
  const pinned: PinnedSessionFile[] = []
  for (const { sessionId, key, file } of files) {
    signal?.throwIfAborted()
    const archivePath = archiveFile(agentId, sessionId, key)
    const directory = path.join(resolveSessionStorageDirectory(paths, agentId, sessionId), SESSION_FILE_DIRECTORY)
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('会话文件原件目录无效')
    const original = path.join(directory, key)
    if (!fs.lstatSync(original).isFile()) throw new Error('会话文件原件不可用')
    const tempPath = path.join(tempDirectory, archivePath)
    await fs.promises.mkdir(path.dirname(tempPath), { recursive: true, mode: 0o700 })
    try { await fs.promises.link(original, tempPath) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await fs.promises.copyFile(original, tempPath, fs.constants.COPYFILE_EXCL)
    }
    await verifySessionFile(tempPath, file, signal)
    pinned.push({ archivePath, tempPath, sha256: file.sha256, byteSize: file.byteSize })
  }
  return pinned
}

/** 归档已按 manifest 验证实际字节；再核对同一 SQLite 快照里的来源、大小与摘要。 */
export function verifySessionFileBackup(db: Database.Database, agentId: string, entries: Map<string, BackupFileManifestEntry>): void {
  for (const { sessionId, key, file } of snapshotSessionFiles(db)) {
    const archivePath = archiveFile(agentId, sessionId, key)
    const data = entries.get(archivePath)
    if (data?.sha256 !== file.sha256 || data.bytes !== file.byteSize) throw new Error('备份的会话文件缺失或与已提交引用不一致')
    entries.delete(archivePath)
  }
}

export function managedFileBackupEntries(files: readonly BackupFileManifestEntry[]): Map<string, BackupFileManifestEntry> {
  return new Map(files.filter((file) => MANAGED_ROOT.test(file.path)).map((file) => [file.path, file]))
}
