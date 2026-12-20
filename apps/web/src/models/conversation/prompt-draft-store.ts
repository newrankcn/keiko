import { parseContentReferences, type ContentReference } from '@keiko/protocol/domain'
import { createStore } from 'zustand/vanilla'
import type { ReplySelection } from './channel-replies.js'
import type { DraftImage, ImageProgress } from './chat-images.js'
import { createUuid } from '../../ui/uuid.js'

/** 尚未发送的输入；修订号只跟随用户编辑变化，上传进度不会覆盖编辑身份。 */
interface PromptDraft {
  input: string
  images: DraftImage[]
  references: readonly ContentReference[]
  reply?: ReplySelection
  revision: number
}

/** 无草稿时共用稳定空值，避免 Store 选择器生成新引用。 */
export const EMPTY_PROMPT_DRAFT: PromptDraft = { input: '', images: [], references: [], revision: 0 }

/** 新会话按项目分组；未归组入口独立保存，同一项目的智能体共享草稿。 */
export function getNewSessionDraftKey(projectId: string | null): string {
  return projectId === null ? 'draft:ungrouped' : `draft:project:${projectId}`
}

/** 仅存在当前页面内存中的草稿集合；每个会话或新建入口最多保存一份。 */
interface PromptDraftStore {
  drafts: Record<string, PromptDraft>
  updateDraft: (key: string, update: (draft: PromptDraft) => Pick<PromptDraft, 'input' | 'images' | 'references'>) => void
  /** 同步选择可先于正文，刷新目标时保留正文修订号。 */
  setReply: (key: string, reply: ReplySelection) => void
  /** 添加通过共享校验的引用；相同原文复用已有条目，返回 false。 */
  addReference: (key: string, content: string) => boolean
  patchImage: (key: string, id: string, patch: Parameters<ImageProgress>[1]) => void
  moveDraft: (from: string, to: string) => void
  completeDraft: (key: string, submitted: PromptDraft) => void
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

  updateDraft: (key, update) => {
    const current = get().drafts[key] ?? EMPTY_PROMPT_DRAFT
    const next = update(current)
    if (next.input === current.input && next.images === current.images && next.references === current.references) return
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

  addReference: (key, content) => {
    const current = get().drafts[key] ?? EMPTY_PROMPT_DRAFT
    if (current.references.some((reference) => reference.content === content)) return false
    const references = parseContentReferences([...current.references, { id: `ref_${createUuid()}`, content }])
    get().updateDraft(key, (draft) => ({ ...draft, references }))
    return true
  },

  // 上传回调只修改尚在原草稿中的图片；迟到的回调不能重新创建已清理的草稿。
  patchImage: (key, id, patch) => {
    const draft = get().drafts[key]
    if (!draft?.images.some((image) => image.id === id)) return
    const images = draft.images.map((image) => image.id === id ? { ...image, ...patch } : image)
    set({ drafts: { ...get().drafts, [key]: { ...draft, images } } })
  },

  // 真实会话创建后直接转移原草稿，保留预览和修订号；原新建入口随即释放。
  moveDraft: (from, to) => {
    const draft = get().drafts[from]
    if (from === to || !draft) return
    get().discardDraft(to)
    const drafts = { ...get().drafts, [to]: draft }
    delete drafts[from]
    set({ drafts })
  },

  // 正文和同步选择可以分别编辑，迟到的成功回执只能消费本次提交的内容。
  completeDraft: (key, submitted) => {
    const current = get().drafts[key]
    if (!current) return
    const sentIds = new Set(submitted.images.map((image) => image.id))
    const images = current.images.filter((image) => !sentIds.has(image.id))
    releaseImages(current.images.filter((image) => sentIds.has(image.id)))
    const referenceIds = new Set(submitted.references.map((reference) => reference.id))
    const references = current.references.filter((reference) => !referenceIds.has(reference.id))
    const input = current.revision === submitted.revision ? '' : current.input
    const reply = current.reply === submitted.reply ? undefined : current.reply
    const drafts = { ...get().drafts }
    if (input || images.length || references.length || reply) drafts[key] = { input, images, references, reply, revision: ++nextRevision }
    else delete drafts[key]
    set({ drafts })
  },

  discardDraft: (key) => {
    const draft = get().drafts[key]
    if (!draft) return
    releaseImages(draft.images)
    const drafts = { ...get().drafts }
    delete drafts[key]
    set({ drafts })
  },

  clearDrafts: () => {
    for (const draft of Object.values(get().drafts)) releaseImages(draft.images)
    set({ drafts: {} })
  },
}))
