import type {
  AgentProfileDocument, AgentProfileKind, AgentProfileMutationResult, AgentProfilePort,
  ProfileOperationGuard, UpdateAgentProfileInput,
} from '@keiko/protocol'
import { MEMORY_LIMITS, normalizeAgentId } from '@keiko/protocol'
import type { AgentProfileStore} from './agent-profile-store.js';
import { assertProfileBudget } from './agent-profile-store.js'
import {
  assertDocumentRevision, documentError, hashDocument,
  replaceDocumentFile, resolveAgentDocumentDirectory,
} from './agent-document-files.js'

const PROFILE_NAMES = { identity: 'IDENTITY.md', soul: 'SOUL.md', user: 'USER.md' } as const

/** 三类档案的受控编辑；同 Agent 的提交串行，读取沿用固定来源校验。 */
export class AgentProfileService implements AgentProfilePort {
  private readonly queues = new Map<string, Promise<unknown>>()

  /** 包括排队中的档案管理操作，删除前必须实际退出。 */
  hasPendingOperations(agentId: string): boolean { return this.queues.has(normalizeAgentId(agentId)) }

  constructor(
    private readonly agentsPath: string,
    private readonly profiles: AgentProfileStore,
  ) {}

  /** 返回当前完整正文；超出工具输出预算时明确拒绝，不返回可误用于覆盖的截断版本。 */
  get(agentId: string, kind: AgentProfileKind, guard: ProfileOperationGuard): Promise<AgentProfileDocument> {
    return this.exclusive(agentId, guard, async (_root, id) => {
      const result = this.read(id, kind)
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > guard.maxOutputBytes) {
        throw documentError('PROFILE_OUTPUT_LIMIT', '档案全文超过本轮工具输出上限，无法安全编辑')
      }
      return result
    })
  }

  /** 基于当前完整版本原子替换单份档案，不允许改变其他 Agent、AGENTS 或工作区规则。 */
  update(agentId: string, input: UpdateAgentProfileInput, guard: ProfileOperationGuard): Promise<AgentProfileMutationResult> {
    return this.exclusive(agentId, guard, async (root, id) => {
      const name = profileName(input.kind)
      if (!/^[a-f0-9]{64}$/.test(input.expectedRevision) || typeof input.content !== 'string' ||
          Buffer.from(input.content, 'utf8').toString('utf8') !== input.content) {
        throw documentError('INVALID_ARGUMENTS', '档案需要有效的 UTF-8 正文和完整 revision')
      }
      if (Buffer.byteLength(input.content, 'utf8') > MEMORY_LIMITS.profileFileBytes) {
        throw documentError('CONTEXT_DOCUMENT_INVALID', '单份档案不能超过 64 KiB')
      }
      await validateGuard(guard)
      const documents = this.profiles.ensureAndLoad(id)
      const current = documents.find((document) => document.kind === input.kind)!
      assertDocumentRevision(root, current.path, input.expectedRevision)
      if (current.content === input.content) return { kind: input.kind, revision: current.revision, result: 'unchanged' }
      const next = documents.map((document) => document.kind === input.kind ? { ...document, content: input.content } : document)
      assertProfileBudget(next)
      const bytes = next.reduce((sum, document) => sum + Buffer.byteLength(document.content, 'utf8'), guard.workspaceInstructionsBytes)
      if (bytes > MEMORY_LIMITS.profileTotalBytes) throw documentError('CONTEXT_DOCUMENT_INVALID', 'Agent 档案和工作区规则合计超过 128 KiB')
      // 使用实际大小写名称；提交前再次校验版本，外部编辑不能静默覆盖。
      replaceDocumentFile(root, name, input.content, input.expectedRevision)
      return { kind: input.kind, revision: hashDocument(input.content), result: 'updated' }
    })
  }

  private read(agentId: string, kind: AgentProfileKind): AgentProfileDocument {
    profileName(kind)
    const document = this.profiles.ensureAndLoad(agentId).find((item) => item.kind === kind)!
    return { kind, content: document.content, revision: document.revision }
  }

  /** 排队后先复核门禁再触碰目录；失败不阻塞同 Agent 的后续读写。 */
  private async exclusive<T>(
    agentId: string, guard: ProfileOperationGuard, action: (root: string, id: string) => Promise<T>,
  ): Promise<T> {
    const id = normalizeAgentId(agentId)
    const prior = this.queues.get(id) ?? Promise.resolve()
    const pending = prior.catch(() => undefined).then(async () => {
      await validateGuard(guard)
      return action(resolveAgentDocumentDirectory(this.agentsPath, id), id)
    })
    this.queues.set(id, pending)
    try { return await pending } catch (error) {
      const code = (error as { code?: string }).code
      if (code && !/^E[A-Z]+$/.test(code)) throw error
      throw documentError('PROFILE_UNAVAILABLE', '无法读取或提交 Agent 档案')
    } finally {
      if (this.queues.get(id) === pending) this.queues.delete(id)
    }
  }
}

function profileName(kind: AgentProfileKind): string {
  if (!Object.hasOwn(PROFILE_NAMES, kind)) throw documentError('INVALID_ARGUMENTS', '不支持的档案职责')
  return PROFILE_NAMES[kind]
}

async function validateGuard(guard: ProfileOperationGuard): Promise<void> {
  assertActive(guard)
  await guard.validate()
  assertActive(guard)
}

function assertActive(guard: ProfileOperationGuard): void {
  if (guard.signal.aborted) throw documentError('TOOL_CANCELLED', '档案操作已取消')
  if (Date.now() >= Date.parse(guard.deadline)) throw documentError('TOOL_TIMEOUT', '档案操作超时')
}
