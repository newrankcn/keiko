import crypto from 'node:crypto'
import type { AgentContextSnapshot } from '@keiko/protocol'
import { MEMORY_LIMITS } from '@keiko/protocol'

/** 验证本次装配的正文结构与摘要，不在验证时再次访问源文件。 */
export function assertContextDocuments(snapshot: AgentContextSnapshot | undefined): void {
  if (snapshot === undefined) return
  const invalid = () => Object.assign(new Error('Run context document snapshot is invalid'), { code: 'RUN_DEPENDENCY_CHANGED' })
  if (!snapshot || snapshot.version !== 1 || typeof snapshot.memoryEnabled !== 'boolean' ||
      !Array.isArray(snapshot.documents) || !Array.isArray(snapshot.diagnostics)) throw invalid()
  if (snapshot.memoryTimeNotes !== undefined && (!Array.isArray(snapshot.memoryTimeNotes) || snapshot.memoryTimeNotes.some((note) => typeof note !== 'string'))) throw invalid()
  const kinds = new Set<string>()
  let profileBytes = 0
  let residentBytes = 0
  const profileKinds = ['identity', 'soul', 'user', 'agent-instructions', 'workspace-instructions']
  const memoryKinds = ['memory', 'people-index', 'groups-index']
  for (const document of snapshot.documents) {
    if (!document || ![...profileKinds, ...memoryKinds].includes(document.kind) || kinds.has(document.kind) ||
        typeof document.content !== 'string' || typeof document.path !== 'string' ||
        !['agent', 'workspace'].includes(document.source) ||
        (document.kind === 'workspace-instructions') !== (document.source === 'workspace') ||
        crypto.createHash('sha256').update(document.content, 'utf8').digest('hex') !== document.revision) throw invalid()
    kinds.add(document.kind)
    const bytes = Buffer.byteLength(document.content, 'utf8')
    if (profileKinds.includes(document.kind)) {
      if (bytes > MEMORY_LIMITS.profileFileBytes) throw invalid()
      profileBytes += bytes
    } else {
      if (!snapshot.memoryEnabled || bytes > (document.kind === 'memory' ? MEMORY_LIMITS.summaryBytes : MEMORY_LIMITS.indexBytes)) throw invalid()
      residentBytes += bytes
    }
  }
  if (profileBytes > MEMORY_LIMITS.profileTotalBytes || residentBytes > MEMORY_LIMITS.residentBytes) throw invalid()
}
