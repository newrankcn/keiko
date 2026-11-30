import fs from 'node:fs'
import path from 'node:path'
import type { ContextDocument, ResourceAccessSnapshot } from '@keiko/protocol'
import type { AgentInstructionsDocument, UpdateAgentInstructionsInput } from '@keiko/protocol/gateway'
import { MEMORY_LIMITS } from '@keiko/protocol'
import {
  assertDocumentRevision, documentError, findDocumentChild, hashDocument, newDocumentPath,
  readDocumentFile, replaceDocumentFile, resolveAgentDocumentDirectory,
} from './agent-document-files.js'

const PROFILE_FILES = [
  { name: 'IDENTITY.md', kind: 'identity' },
  { name: 'SOUL.md', kind: 'soul' },
  { name: 'USER.md', kind: 'user' },
  { name: 'AGENTS.md', kind: 'agent-instructions' },
] as const

/** 固定来源的 Agent 档案；新 Run 重新读取，恢复始终使用已固化正文。 */
export class AgentProfileStore {
  constructor(private readonly agentsPath: string) {}

  /** 补齐四类配置并读取原文；不创建或重建 MEMORY，按大小写不敏感的唯一名称定位文件。 */
  ensureAndLoad(agentId: string): ContextDocument[] {
    try {
      const directory = resolveAgentDocumentDirectory(this.agentsPath, agentId)
      const documents = PROFILE_FILES.map(({ name, kind }): ContextDocument => {
        let target = findDocumentChild(directory, name)
        if (!target) {
          target = newDocumentPath(directory, name)
          try {
            const fd = fs.openSync(target, 'wx', 0o600)
            fs.closeSync(fd)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
        }
        const file = readDocumentFile(target, MEMORY_LIMITS.profileFileBytes)
        return { kind, source: 'agent', path: path.basename(target), content: file.content, revision: file.revision }
      })
      assertProfileBudget(documents)
      return documents
    } catch (error) {
      throwProfileError(error)
    }
  }

  /** 管理入口读取 Agent 默认工作约定；工作区规则不在此入口的访问范围。 */
  getInstructions(agentId: string): AgentInstructionsDocument {
    const document = this.ensureAndLoad(agentId).find((item) => item.kind === 'agent-instructions')!
    return { content: document.content, revision: document.revision }
  }

  /** 同步核验最新档案预算和版本后原子替换；提交期间不交出执行权，失败不自动重放。 */
  updateInstructions(agentId: string, input: UpdateAgentInstructionsInput): AgentInstructionsDocument {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some((field) => field !== 'content' && field !== 'expectedRevision') ||
        typeof input.content !== 'string' || typeof input.expectedRevision !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.expectedRevision) ||
        Buffer.from(input.content, 'utf8').toString('utf8') !== input.content) {
      throw documentError('INVALID_ARGUMENTS', '工作约定需要有效的 UTF-8 正文和完整 revision')
    }
    if (Buffer.byteLength(input.content, 'utf8') > MEMORY_LIMITS.profileFileBytes) {
      throw documentError('CONTEXT_DOCUMENT_INVALID', '单份工作约定不能超过 64 KiB')
    }
    try {
      const root = resolveAgentDocumentDirectory(this.agentsPath, agentId)
      // 先核对实际文件，避免补齐档案时重建已删除的空 AGENTS 后误判版本一致。
      assertDocumentRevision(root, 'AGENTS.md', input.expectedRevision)
      const documents = this.ensureAndLoad(agentId)
      const current = documents.find((document) => document.kind === 'agent-instructions')!
      assertDocumentRevision(root, current.path, input.expectedRevision)
      if (current.content === input.content) return { content: current.content, revision: current.revision }
      assertProfileBudget(documents.map((document) => document === current ? { ...document, content: input.content } : document))
      replaceDocumentFile(root, current.path, input.content, input.expectedRevision)
      return { content: input.content, revision: hashDocument(input.content) }
    } catch (error) {
      throwProfileError(error)
    }
  }

  /** 只读取实际目录的 AGENTS；策略不允许时留下原因，不扫描祖先或修改仓库权限。 */
  loadWorkspace(
    agentId: string,
    directory: string | null,
    access: ResourceAccessSnapshot,
    mode: 'auto' | 'full',
  ): { document?: ContextDocument; diagnostic?: string } {
    if (!directory) return {}
    try {
      if (!canReadWorkspaceDocument(path.join(directory, 'AGENTS.md'), access, mode)) {
        return { diagnostic: 'workspace-instructions:read-policy-not-allowed' }
      }
      const target = findDocumentChild(directory, 'AGENTS.md')
      if (!target) return {}
      const agentDirectory = resolveAgentDocumentDirectory(this.agentsPath, agentId)
      const agentRules = findDocumentChild(agentDirectory, 'AGENTS.md')
      if (agentRules && fs.realpathSync(agentRules) === fs.realpathSync(target)) return {}
      const file = readDocumentFile(target, MEMORY_LIMITS.profileFileBytes, false)
      return { document: {
        kind: 'workspace-instructions', source: 'workspace', path: path.basename(target),
        content: file.content, revision: file.revision,
      } }
    } catch (error) {
      throwProfileError(error)
    }
  }
}

/** 配置与工作区规则共享预算，记忆文件的容量独立校验。 */
export function assertProfileBudget(documents: readonly ContextDocument[]): void {
  const bytes = documents.reduce((sum, document) => sum + Buffer.byteLength(document.content, 'utf8'), 0)
  if (bytes > MEMORY_LIMITS.profileTotalBytes) {
    throw documentError('CONTEXT_DOCUMENT_INVALID', 'Agent 档案和工作区规则合计超过 128 KiB')
  }
}

function canReadWorkspaceDocument(target: string, access: ResourceAccessSnapshot, mode: 'auto' | 'full'): boolean {
  if (!access.enabledTools.includes('read') || access.toolPolicy.read === 'deny') return false
  if (mode === 'full') return true
  if (access.toolPolicy.read === 'ask') return false
  // 先判断目录策略，再发现文档；未获读取权限时不因文件缺失或符号链接阻塞任务。
  const real = path.join(fs.realpathSync(path.dirname(target)), path.basename(target))
  const within = (root: string) => isWithin(root, real)
  const exceptions = access.excludedRootExceptions ?? []
  if ((access.excludedRoots ?? []).some(within) && !exceptions.some(within)) return false
  return access.autoAllowedRoots.some(within)
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function throwProfileError(error: unknown): never {
  if (typeof (error as { code?: string }).code === 'string' &&
      ['CONTEXT_DOCUMENT_INVALID', 'INVALID_ARGUMENTS', 'MEMORY_VERSION_CONFLICT', 'TOOL_OUTCOME_UNKNOWN'].includes((error as { code: string }).code)) throw error
  throw documentError('CONTEXT_DOCUMENT_UNAVAILABLE', '无法读取 Agent 档案或工作区规则')
}
