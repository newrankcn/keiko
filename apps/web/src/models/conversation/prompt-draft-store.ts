import type { CommandSpan } from '@keiko/protocol/domain'
import { createStore } from 'zustand/vanilla'
import { prepareDraftReferences, type DraftReference } from './content-reference-draft.js'
import type { ReplySelection } from './channel-replies.js'
import type { DraftImage } from './chat-images.js'
import type { LocalConversationMessage } from './conversation-submission.js'
import { createUuid } from '../../ui/uuid.js'

/** 描述只用于本地悬停，提交时仅传原文位置。 */
export interface PromptTag extends CommandSpan { description?: string }

/** 正文、标签和附件共用一个草稿修订。 */
interface PromptDraft {
  tags: readonly PromptTag[]
  input: string
  images: DraftImage[]
  references: readonly DraftReference[]
  reply?: ReplySelection
  revision: number
}

/** 无草稿时共用稳定空值，避免 Store 选择器生成新引用。 */
export const EMPTY_PROMPT_DRAFT: PromptDraft = { input: '', tags: [], images: [], references: [], revision: 0 }

/** 新会话按项目分组；未归组入口独立保存，同一项目的智能体共享草稿。 */
export function getNewSessionDraftKey(projectId: string | null): string {
  return projectId === null ? 'draft:ungrouped' : `draft:project:${projectId}`
}

/** 当前页面内存中的草稿与乐观消息，断开连接时一并清理。 */
interface PromptDraftStore {
  drafts: Record<string, PromptDraft>
  localMessages: Record<string, readonly LocalConversationMessage[]>
  updateDraft: (key: string, update: (draft: PromptDraft) => Pick<PromptDraft, 'input' | 'images' | 'references' | 'tags'>) => void
  /** 同步选择可先于正文，刷新目标时保留正文修订号。 */
  setReply: (key: string, reply: ReplySelection) => void
  /** 按光标插入，未定位时追加到文末。原文与批注相同则不重复添加。 */
  addReference: (key: string, content: string, comment?: string, planTitle?: string, offset?: number) => boolean
  moveDraft: (from: string, to: string) => void
  completeDraft: (key: string, submitted: PromptDraft) => void
  addLocalMessage: (key: string, message: LocalConversationMessage) => void
  /** 只更新仍存在的消息；迟到的回执不得重新创建已删除的会话数据。 */
  updateLocalMessage: (key: string, id: string, update: (message: LocalConversationMessage) => LocalConversationMessage | null, destination?: string) => void
  discardDraft: (key: string) => void
  clearDrafts: () => void
}

let nextRevision = 0

/** 草稿只释放页面预览；已上传的文件统一随 Session 保留。 */
function releaseImages(images: readonly DraftImage[]): void {
  for (const image of images) URL.revokeObjectURL(image.previewUrl)
}

/** 管理草稿编辑、创建会话时的转移，以及发送与删除后的资源清理。 */
export const promptDraftStore = createStore<PromptDraftStore>()((set, get) => ({
  drafts: {},
  localMessages: {},

  updateDraft: (key, update) => {
    const current = get().drafts[key] ?? EMPTY_PROMPT_DRAFT
    const next = update(current)
    if (next.input === current.input && next.tags === current.tags && next.images === current.images && next.references === current.references) return
    releaseImages(current.images.filter((image) => !next.images.some((item) => item.id === image.id)))
    const drafts = { ...get().drafts }
    if (next.input || next.images.length || next.references.length || current.reply) {
      drafts[key] = { ...current, ...next, revision: ++nextRevision }
    } else delete drafts[key]
    set({ drafts })
  },

  setReply: (key, reply) => {
    const current = get().drafts[key] ?? EMPTY_PROMPT_DRAFT
    if (!current.reply && !reply.manual && !reply.selected) return
    if (current.reply && current.reply.manual === reply.manual && current.reply.selected === reply.selected) return
    set({ drafts: { ...get().drafts, [key]: { ...current, reply } } })
  },

  addReference: (key, content, comment, planTitle, cursor) => {
    const current = get().drafts[key] ?? EMPTY_PROMPT_DRAFT
    const newComment = comment?.trim() ? comment : undefined
    if (current.references.some((reference) => reference.content === content &&
        (reference.comment?.trim() ? reference.comment : undefined) === newComment)) return false
    const offset = cursor ?? current.input.length
    // 仅在向旧草稿插入新条目时，才将旧前缀显式定位在正文开头。同位置按添加顺序排列。
    const references = current.references.map((item) => item.offset === undefined ? { ...item, offset: 0 } : item)
    const right = references.findIndex((item) => (item.offset ?? 0) > offset)
    references.splice(right < 0 ? references.length : right, 0, { id: `ref_${createUuid()}`, content, comment: newComment, planTitle, offset })
    // 只验证提交副本，不替换仍在编辑的空白批注或已提交快照中的条目身份。
    prepareDraftReferences(references, current.input, current.tags)
    get().updateDraft(key, (draft) => ({ ...draft, references }))
    return true
  },

  // 首条消息取得会话 ID 后，转移发送期间另起的新草稿。
  moveDraft: (from, to) => {
    const draft = get().drafts[from]
    if (from === to || !draft) return
    releaseImages(get().drafts[to]?.images ?? [])
    const drafts = { ...get().drafts, [to]: draft }
    delete drafts[from]
    set({ drafts })
  },

  // 只消费本次转移的内容，不清除提交期间新编辑的草稿或同步目标。
  completeDraft: (key, submitted) => {
    const current = get().drafts[key]
    if (!current) return
    const sentIds = new Set(submitted.images.map((image) => image.id))
    const images = current.images.filter((image) => !sentIds.has(image.id))
    releaseImages(current.images.filter((image) => sentIds.has(image.id)))
    // 同 ID 的新批注是未提交内容；仅移动坐标或将旧前缀定位到零点不算新增引用。
    const references = current.references.filter((item) => !submitted.references.some((sent) =>
      sent.id === item.id && sent.content === item.content && sent.comment === item.comment))
    const input = current.revision === submitted.revision ? '' : current.input
    const reply = current.reply === submitted.reply ? undefined : current.reply
    const drafts = { ...get().drafts }
    if (input || images.length || references.length || reply) drafts[key] = { input, tags: input ? current.tags : EMPTY_PROMPT_DRAFT.tags, images, references, reply, revision: ++nextRevision }
    else delete drafts[key]
    set({ drafts })
  },

  addLocalMessage: (key, message) => set((state) => ({
    localMessages: { ...state.localMessages, [key]: [...(state.localMessages[key] ?? []), message] },
  })),

  updateLocalMessage: (key, id, update, destination = key) => set((state) => {
    const entries = state.localMessages[key]
    const previous = entries?.find((message) => message.id === id)
    if (!entries || !previous) return state
    const next = update(previous)
    if (previous === next && key === destination) return state
    const remaining = entries.flatMap((message) => message !== previous ? [message] : next && key === destination ? [next] : [])
    const localMessages = { ...state.localMessages }
    if (remaining.length) localMessages[key] = remaining
    else delete localMessages[key]
    if (next && key !== destination) localMessages[destination] = [...(localMessages[destination] ?? []), next]
    return { localMessages }
  }),

  discardDraft: (key) => {
    const { drafts: previous, localMessages: messages } = get()
    if (!previous[key] && !messages[key]) return
    releaseImages(previous[key]?.images ?? [])
    const drafts = { ...previous }
    const localMessages = { ...messages }
    delete drafts[key]
    delete localMessages[key]
    set({ drafts, localMessages })
  },

  clearDrafts: () => {
    for (const draft of Object.values(get().drafts)) releaseImages(draft.images)
    set({ drafts: {}, localMessages: {} })
  },
}))
