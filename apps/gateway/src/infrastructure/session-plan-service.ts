import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  isSessionPlanId, PLAN_LIMITS, sessionPlanHref,
  type PlanOperationGuard, type Session, type SessionPlanDocument, type SessionPlanMutationResult,
  type SessionPlanPort, type SessionPlanSummary, type WriteSessionPlanInput,
} from '@keiko/protocol'
import type { StorageFacade } from './database/storage-facade.js'
import { resolveSessionStorageDirectory, type StoragePaths } from './storage-path.js'
import {
  documentError, ensureDocumentDirectory, hashDocument, readDocumentFile, replaceDocumentFile,
} from './agent-document-files.js'

/** 文件格式由宿主维护；共享摘要字段沿用 Protocol 契约。 */
interface PlanMetadata extends Pick<SessionPlanSummary, 'id' | 'title' | 'createdAt' | 'updatedAt'> {
  version: 1
  createdByOperationId: string
  lastOperationId: string
}
interface StoredPlan {
  metadata: PlanMetadata
  document: SessionPlanDocument
  raw: string
}
const FILE_BYTES = PLAN_LIMITS.contentBytes + 8192
const FILE_NAME = /^[\p{L}\p{N}][\p{L}\p{N}-]{0,31}-[a-z0-9]{6}\.md$/u

/** 会话内 Markdown 计划存储；所有文件 I/O 串行且参与会话删除占用检查。 */
export class SessionPlanService implements SessionPlanPort {
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly active = new Map<string, number>()
  private stopping = false

  constructor(private readonly paths: StoragePaths, private readonly store: StorageFacade) {}

  /** 包含排队中的读取与保存，防止删除后在途操作重新创建目录。 */
  isSessionActive(sessionId: string): boolean { return (this.active.get(sessionId) ?? 0) > 0 }

  /** 返回当前摘要；未保存计划时不创建目录，超过输出预算时不截断。 */
  list(sessionId: string, guard?: PlanOperationGuard): Promise<SessionPlanSummary[]> {
    return this.exclusive(sessionId, guard, (session) => {
      const plans = this.load(session).map((plan) => summary(plan.document))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      assertOutput(plans, guard)
      return plans
    })
  }

  /** 按当前会话稳定 ID 完整读取，调用方据 revision 更新；不接受路径。 */
  get(sessionId: string, planId: string, guard?: PlanOperationGuard): Promise<SessionPlanDocument> {
    assertPlanId(planId)
    return this.exclusive(sessionId, guard, (session) => {
      const document = this.find(session, planId).document
      assertOutput(document, guard)
      return document
    })
  }

  /** 下载原始 Markdown，包括宿主维护的 JSON 形式 YAML frontmatter。 */
  download(sessionId: string, planId: string): Promise<{ fileName: string; content: string }> {
    assertPlanId(planId)
    return this.exclusive(sessionId, undefined, (session) => {
      const plan = this.find(session, planId)
      return { fileName: plan.document.fileName, content: plan.raw }
    })
  }

  /** 同一调用重复进入时校验已提交正文；更新必须匹配最新 revision，不自动覆盖外部编辑。 */
  write(sessionId: string, input: WriteSessionPlanInput, operationId: string, guard: PlanOperationGuard): Promise<SessionPlanMutationResult> {
    const title = validateInput(input)
    if (!operationId || operationId.length > 1024) throw documentError('INVALID_ARGUMENTS', '计划保存缺少合法操作身份')
    const operationKey = hashDocument(operationId)
    return this.exclusive(sessionId, guard, (session) => {
      const plans = this.load(session)
      const previous = input.planId === null
        ? plans.find((plan) => plan.metadata.createdByOperationId === operationKey)
        : plans.find((plan) => plan.document.id === input.planId)
      if (input.planId !== null && !previous) throw documentError('PLAN_NOT_FOUND', '计划不属于当前会话或已不存在')
      if (previous?.metadata.lastOperationId === operationKey) {
        if (previous.document.content !== input.content || previous.document.title !== title) {
          throw documentError('TOOL_CALL_CONFLICT', '同一计划保存调用不能提交不同内容')
        }
        return { plan: summary(previous.document), result: 'unchanged' }
      }
      if (previous && (input.planId === null || input.expectedRevision !== previous.document.revision)) {
        throw documentError('PLAN_VERSION_CONFLICT', '计划已变化，请重新读取后再保存')
      }
      if (previous && previous.document.content === input.content && previous.document.title === title) {
        return { plan: summary(previous.document), result: 'unchanged' }
      }
      if (!previous && plans.length >= PLAN_LIMITS.documents) throw documentError('PLAN_LIMIT_EXCEEDED', '每个会话最多保存 50 份计划')
      const now = new Date().toISOString()
      const metadata: PlanMetadata = {
        version: 1, id: previous?.document.id ?? `plan_${crypto.randomUUID()}`, title,
        createdAt: previous?.document.createdAt ?? now, updatedAt: now,
        createdByOperationId: previous?.metadata.createdByOperationId ?? operationKey,
        lastOperationId: operationKey,
      }
      const root = this.directory(session, true)!
      const fileName = previous?.document.fileName ?? createFileName(root, title)
      const raw = `---\n${JSON.stringify(metadata)}\n---\n\n${input.content}`
      replaceDocumentFile(root, fileName, raw, previous?.document.revision ?? null)
      return {
        plan: { id: metadata.id, title, fileName, revision: hashDocument(raw),
          createdAt: metadata.createdAt, updatedAt: now, href: sessionPlanHref(session.id, metadata.id) },
        result: previous ? 'updated' : 'created',
      }
    })
  }

  /** HTTP 与 Runtime 收口后等待全部已接收操作，数据库不得先关闭。 */
  async stop(): Promise<void> {
    this.stopping = true
    await Promise.allSettled([...this.queues.values()])
  }

  private find(session: Session, planId: string): StoredPlan {
    const plan = this.load(session).find((candidate) => candidate.document.id === planId)
    if (!plan) throw documentError('PLAN_NOT_FOUND', '计划不属于当前会话或已不存在')
    return plan
  }

  private load(session: Session): StoredPlan[] {
    const root = this.directory(session, false)
    if (!root) return []
    const names = fs.readdirSync(root).filter((name) => name.endsWith('.md'))
    if (names.length > PLAN_LIMITS.documents) throw documentError('PLAN_LIMIT_EXCEEDED', '会话计划数量超过上限')
    const ids = new Set<string>()
    const namesSeen = new Set<string>()
    return names.map((fileName) => {
      if (!FILE_NAME.test(fileName) || namesSeen.has(fileName.toLowerCase())) throw documentError('PLAN_INVALID', '计划文件名无效或大小写冲突')
      namesSeen.add(fileName.toLowerCase())
      const file = readDocumentFile(path.join(root, fileName), FILE_BYTES)
      const match = /^---\n([^\n]+)\n---\n\n/u.exec(file.content)
      if (!match) throw documentError('PLAN_INVALID', '计划元数据缺失')
      let metadata: PlanMetadata
      try { metadata = JSON.parse(match[1]) as PlanMetadata } catch { throw documentError('PLAN_INVALID', '计划元数据损坏') }
      if (!metadata || metadata.version !== 1 || !isSessionPlanId(metadata.id) ||
          typeof metadata.title !== 'string' || !metadata.title.trim() || /[\u0000-\u001f\u007f]/u.test(metadata.title) ||
          [...metadata.title].length > PLAN_LIMITS.titleLength || Buffer.from(metadata.title, 'utf8').toString('utf8') !== metadata.title ||
          typeof metadata.createdAt !== 'string' || !Number.isFinite(Date.parse(metadata.createdAt)) ||
          typeof metadata.updatedAt !== 'string' || !Number.isFinite(Date.parse(metadata.updatedAt)) ||
          typeof metadata.createdByOperationId !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.createdByOperationId) ||
          typeof metadata.lastOperationId !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.lastOperationId) || ids.has(metadata.id)) {
        throw documentError('PLAN_INVALID', '计划元数据无效或 ID 重复')
      }
      ids.add(metadata.id)
      const content = file.content.slice(match[0].length)
      if (!content.trim() || content.includes('\0')) throw documentError('PLAN_INVALID', '计划正文无效')
      if (Buffer.byteLength(content, 'utf8') > PLAN_LIMITS.contentBytes) throw documentError('PLAN_LIMIT_EXCEEDED', '计划正文超过 64 KiB')
      return { metadata, raw: file.content, document: {
        id: metadata.id, title: metadata.title, fileName, content, revision: file.revision,
        createdAt: metadata.createdAt, updatedAt: metadata.updatedAt, href: sessionPlanHref(session.id, metadata.id),
      } }
    })
  }

  /** 只解析宿主确认的会话路径；读操作不创建空目录，保存时才惰性创建。 */
  private directory(session: Session, create: boolean): string | null {
    const sessionRoot = resolveSessionStorageDirectory(this.paths, session.agentId, session.id)
    const root = path.join(sessionRoot, 'plans')
    for (const directory of [sessionRoot, root]) {
      if (create) ensureDocumentDirectory(directory)
      else {
        try {
          const stat = fs.lstatSync(directory)
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw documentError('PLAN_INVALID', '计划目录必须是真实目录')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw error
        }
      }
    }
    return root
  }

  private async exclusive<T>(sessionId: string, guard: PlanOperationGuard | undefined, action: (session: Session) => T): Promise<T> {
    if (this.stopping) throw documentError('GATEWAY_NOT_READY', '计划服务正在关闭')
    this.active.set(sessionId, (this.active.get(sessionId) ?? 0) + 1)
    const prior = this.queues.get(sessionId) ?? Promise.resolve()
    const pending = prior.catch(() => undefined).then(async () => {
      await validateGuard(guard)
      const session = await this.store.getSession(sessionId)
      if (!session) throw documentError('SESSION_NOT_FOUND', '会话不存在')
      await validateGuard(guard)
      // 最后一次异步校验后同步完成文件提交，取消和删除不能插入提交临界段。
      return action(session)
    })
    this.queues.set(sessionId, pending)
    try { return await pending } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'MEMORY_VERSION_CONFLICT') throw documentError('PLAN_VERSION_CONFLICT', '计划已变化，请重新读取后再保存')
      if (code === 'CONTEXT_DOCUMENT_INVALID') throw documentError('PLAN_INVALID', '计划文件或目录无效')
      if (code && !/^E[A-Z]+$/.test(code)) throw error
      throw documentError('PLAN_UNAVAILABLE', '无法读取或保存会话计划')
    } finally {
      const count = this.active.get(sessionId)! - 1
      if (count) this.active.set(sessionId, count)
      else this.active.delete(sessionId)
      if (this.queues.get(sessionId) === pending) this.queues.delete(sessionId)
    }
  }
}

function summary({ content: _content, ...value }: SessionPlanDocument): SessionPlanSummary { return value }
function assertPlanId(id: unknown): asserts id is string {
  if (!isSessionPlanId(id)) throw documentError('INVALID_ARGUMENTS', '计划 ID 无效')
}
function validateInput(input: WriteSessionPlanInput): string {
  if (!input || typeof input.title !== 'string' || typeof input.content !== 'string' ||
      input.planId !== null && !isSessionPlanId(input.planId) ||
      input.planId === null && input.expectedRevision !== null ||
      input.planId !== null && (typeof input.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedRevision))) {
    throw documentError('INVALID_ARGUMENTS', '创建计划使用 null ID/revision，更新必须提供完整 ID 和 revision')
  }
  const title = input.title.replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim()
  if (!title || [...title].length > PLAN_LIMITS.titleLength || Buffer.from(title, 'utf8').toString('utf8') !== title || !input.content.trim() ||
      input.content.includes('\0') || Buffer.from(input.content, 'utf8').toString('utf8') !== input.content) {
    throw documentError('INVALID_ARGUMENTS', '计划需要有效的标题和非空 UTF-8 Markdown 正文')
  }
  if (Buffer.byteLength(input.content, 'utf8') > PLAN_LIMITS.contentBytes) throw documentError('PLAN_LIMIT_EXCEEDED', '计划正文不能超过 64 KiB')
  return title
}
function createFileName(root: string, title: string): string {
  const topic = [...title.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '-')]
    .slice(0, PLAN_LIMITS.topicLength).join('').replace(/^-+|-+$/g, '') || 'untitled'
  const existing = new Set(fs.readdirSync(root).map((name) => name.toLowerCase()))
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('')
    const fileName = `${topic}-${suffix}.md`
    if (!existing.has(fileName.toLowerCase())) return fileName
  }
  throw documentError('PLAN_UNAVAILABLE', '无法生成唯一计划文件名')
}
function assertOutput(value: unknown, guard?: PlanOperationGuard): void {
  if (guard && Buffer.byteLength(JSON.stringify(value), 'utf8') > guard.maxOutputBytes) {
    throw documentError('PLAN_OUTPUT_LIMIT', '计划内容超过工具输出上限，未返回截断正文；请提高工具输出上限后重新读取')
  }
}
async function validateGuard(guard?: PlanOperationGuard): Promise<void> {
  if (!guard) return
  const check = () => {
    if (guard.signal.aborted) throw documentError('TOOL_CANCELLED', '计划操作已取消')
    if (Date.now() >= Date.parse(guard.deadline)) throw documentError('TOOL_TIMEOUT', '计划操作超时')
  }
  check()
  await guard.validate()
  check()
}
