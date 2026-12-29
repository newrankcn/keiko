import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { renderToStaticMarkup } from 'react-dom/server'
import { Compartment, EditorState, Prec, StateField } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, placeholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands'
import { InlineReference, type ChangeReferences } from './ContentReferences.js'
import { commandLabel, tagClassName } from './UserInputText.js'
import {
  clearReferenceSelection, deleteReference, promptMenuBoundaries, promptReferences, referenceChange,
  referenceDecorations, referenceSelection, referencesLocked, selectReferenceOnly,
} from './prompt-references.js'
import { promptTagRules, promptTags, tagTransaction } from './prompt-tags.js'
import type { DraftReference } from '../../models/conversation/content-reference-draft.js'
import type { PromptTag } from '../../models/conversation/prompt-draft-store.js'

/** 输入菜单只持有局部编辑能力，不能用过期的候选覆盖新草稿。 */
export interface PromptEditorHandle {
  disabled: boolean
  /** 编辑器失焦后仍取最后的正文光标，不使用来源页面的选区。 */
  readonly insertionPoint: number
  focus(): void
  replace(from: number, to: number, text: string, expected?: { value: string; cursor: number }, description?: string): boolean
  insertTag(token: string, description: string): boolean
}

class CommandWidget extends WidgetType {
  constructor(readonly token: string, readonly description?: string) { super() }
  eq(other: CommandWidget) { return this.token === other.token && this.description === other.description }
  toDOM() {
    const { label, type, hint, Icon } = commandLabel(this.token, this.description)
    const element = document.createElement('span')
    element.className = tagClassName
    element.title = hint
    element.setAttribute('role', 'img')
    element.setAttribute('aria-label', `${type} ${label}：${hint}`)
    // 仅静态图标使用 SVG；用户名称与描述始终作为文本或属性写入。
    element.innerHTML = renderToStaticMarkup(<Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />)
    const text = document.createElement('span')
    text.className = 'min-w-0 truncate'
    text.textContent = label
    element.append(text)
    return element
  }
}

const decorations = StateField.define({
  create: decorationsFor,
  update: (value, tr) => tr.docChanged || tr.startState.field(promptTags) !== tr.state.field(promptTags) ? decorationsFor(tr.state) : value,
  provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of((v) => v.state.field(field))],
})

function decorationsFor(state: EditorState) {
  return Decoration.set(state.field(promptTags).map(({ start, end, description }) => Decoration.replace({
    widget: new CommandWidget(state.sliceDoc(start, end), description),
  }).range(start, end)))
}

interface PromptEditorProps {
  input: string
  tags: readonly PromptTag[]
  references: readonly DraftReference[]
  /** 提交期间可继续输入正文，但不修改本次提交的引用。 */
  referencesDisabled?: boolean
  disabled: boolean
  onChange: (input: string, tags: readonly PromptTag[], references: readonly DraftReference[]) => void
  editorRef?: RefObject<PromptEditorHandle | null>
  placeholder?: string
  autoFocus?: boolean
  label: string
  menu?: { open: boolean; listId: string; activeIndex: number }
  onSelection?: (value: string, start: number, end: number, tags: readonly PromptTag[]) => void
  onKeyDown?: (event: KeyboardEvent) => void
  onBlur?: () => void
  onPaste?: (event: ClipboardEvent) => void
  onComposition?: (active: boolean) => void
}

function editorSettings({ disabled, referencesDisabled, label, menu, placeholder: hint, references }: PromptEditorProps) {
  const attributes = {
    'aria-label': label, 'aria-disabled': String(disabled), 'aria-multiline': 'true',
    ...(menu ? { 'aria-autocomplete': 'list', 'aria-expanded': String(menu.open) } : {}),
    ...(menu?.open ? { 'aria-controls': menu.listId } : {}),
    ...(menu?.open && menu.activeIndex >= 0 ? { 'aria-activedescendant': `${menu.listId}-${menu.activeIndex}` } : {}),
  }
  return [EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled), referencesLocked.of(!!referencesDisabled),
    EditorView.contentAttributes.of(attributes), referenceSelection(references), hint && !references.length ? placeholder(hint) : []]
}

/** 每个草稿独立持有编辑器和撤销栈；订阅回显不重新赋值文档或移动光标。 */
export function PromptEditor(props: PromptEditorProps) {
  const container = useRef<HTMLDivElement>(null)
  const view = useRef<{ editor: EditorView; reset: () => void } | null>(null)
  const latest = useRef(props)
  const settings = useRef(new Compartment()).current
  // 同一个编辑器内按显示顺序复用挂载点，数量受每条消息引用上限约束。
  const [hostAt] = useState(() => {
    const hosts: HTMLSpanElement[] = []
    return (index: number) => hosts[index] ??= document.createElement('span')
  })
  latest.current = props
  const { editorRef, input, tags, references, disabled, label, menu } = props

  useLayoutEffect(() => {
    if (!container.current) return
    let composing = false
    let frame = 0
    let placed = false
    const sync = (editor: EditorView) => {
      if (composing || !editor.hasFocus) return
      const { state } = editor
      const { from, to } = state.selection.main
      latest.current.onSelection?.(state.doc.toString(), from, to, promptMenuBoundaries(state.field(promptTags), state.field(promptReferences)))
    }
    const removeReference = (view: EditorView, direction: 'backward' | 'forward') => {
      if (composing || latest.current.disabled || latest.current.referencesDisabled) return false
      const change = deleteReference(view.state, direction)
      if (!change) return false
      view.dispatch(change)
      return true
    }
    const createState = () => EditorState.create({
      doc: latest.current.input, selection: { anchor: latest.current.input.length }, extensions: [
        // 保留来源消息中的 CR 字符，避免 CRLF 规范化后整个后缀的坐标偏移。
        EditorState.lineSeparator.of('\n'), promptTagRules, promptTags.init(() => latest.current.tags),
        promptReferences.init(() => latest.current.references), referenceDecorations(hostAt),
        history(), keymap.of([{ key: 'Mod-a', run: selectReferenceOnly }, ...historyKeymap, ...defaultKeymap]),
        EditorView.lineWrapping, decorations, settings.of(editorSettings(latest.current)),
        EditorView.theme({
          '&': { fontFamily: 'inherit', fontSize: 'inherit', lineHeight: 'inherit' },
          '&.cm-focused': { outline: 'none' },
          '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'inherit', maxHeight: '180px', overflow: 'auto' },
          '.cm-content': { minWidth: '0', minHeight: '64px', padding: '14px 16px 8px', caretColor: 'currentColor' },
          '.cm-line': { padding: '0' },
          '&.cm-focused .cm-references-selected [data-reference-excluded]': { backgroundColor: 'color-mix(in srgb, Highlight 35%, transparent)' },
          '.cm-placeholder': { color: 'var(--muted-foreground)', opacity: '0.8' },
        }),
        // 候选和发送键先于 CodeMirror 默认的 Enter 换行及方向键。
        Prec.high(EditorView.domEventHandlers({
          keydown(event, view) {
            if (latest.current.disabled || composing || event.isComposing || event.keyCode === 229) return false
            if (event.key === 'Escape' || /^(Arrow|Home$|End$|PageUp$|PageDown$)/.test(event.key)) clearReferenceSelection(view)
            if ((event.key === 'Backspace' || event.key === 'Delete') && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
                removeReference(view, event.key === 'Backspace' ? 'backward' : 'forward')) return true
            latest.current.onKeyDown?.(event)
            return event.defaultPrevented
          },
          beforeinput(event, view) {
            if (event.isComposing || !event.cancelable) return false
            if (event.inputType === 'deleteContentBackward') return removeReference(view, 'backward')
            if (event.inputType === 'deleteContentForward') return removeReference(view, 'forward')
            return false
          },
          pointerdown(_event, view) { clearReferenceSelection(view) },
          // 输入卡片在捕获阶段接收文件。其他编辑器也不能让 CodeMirror 把文件展开为正文。
          drop(event) { return Boolean(event.dataTransfer?.files.length) },
          paste(event) { latest.current.onPaste?.(event); return event.defaultPrevented || Boolean(event.clipboardData?.files.length) },
          blur(_event, view) { clearReferenceSelection(view); latest.current.onBlur?.() },
          compositionstart() { composing = true; latest.current.onComposition?.(true) },
          compositionend() {
            composing = false
            latest.current.onComposition?.(false)
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => sync(editor))
          },
        })),
        EditorView.updateListener.of((update) => {
          const { state } = update
          const refs = state.field(promptReferences)
          const refsChanged = refs !== update.startState.field(promptReferences)
          if (update.docChanged || state.field(promptTags) !== update.startState.field(promptTags) ||
              (refsChanged && refs !== latest.current.references)) {
            latest.current.onChange(state.doc.toString(), state.field(promptTags), refs)
          }
          if (update.docChanged || update.selectionSet || refsChanged) { placed = true; sync(update.view) }
        }),
      ],
    })
    const editor = new EditorView({ parent: container.current, state: createState() })
    view.current = { editor, reset: () => {
      cancelAnimationFrame(frame)
      if (composing) { composing = false; latest.current.onComposition?.(false) }
      placed = false
      editor.setState(createState())
    } }
    const handle: PromptEditorHandle = {
      get disabled() { return latest.current.disabled },
      get insertionPoint() { return placed ? editor.state.selection.main.head : editor.state.doc.length },
      focus: () => editor.focus(),
      replace(from, to, text, expected, description) {
        const { state } = editor
        const selection = state.selection.main
        if (handle.disabled || composing || (expected && (state.doc.toString() !== expected.value ||
          !selection.empty || selection.head !== expected.cursor))) return false
        const tr = description !== undefined ? tagTransaction(state, from, to, text, description) : state.update({
          changes: { from, to, insert: text }, selection: { anchor: from + text.length },
          annotations: isolateHistory.of('full'), scrollIntoView: true,
        })
        if (!tr || (!tr.docChanged && !tr.effects.length)) return false
        editor.dispatch(tr)
        if (!editor.hasFocus) editor.focus()
        return true
      },
      insertTag(token, description) {
        const pos = handle.insertionPoint
        return handle.replace(pos, pos, token, undefined, description)
      },
    }
    if (editorRef) editorRef.current = handle
    if (props.autoFocus) editor.focus()
    return () => {
      cancelAnimationFrame(frame)
      if (editorRef) editorRef.current = null
      view.current = null
      editor.destroy()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅由草稿 key 控制实例生命周期。
  }, [editorRef])

  useLayoutEffect(() => {
    const editor = view.current?.editor
    if (!editor) return
    const currentTags = editor.state.field(promptTags)
    const sameTags = currentTags === tags || currentTags.length === tags.length && currentTags.every((tag, i) =>
      tag.start === tags[i].start && tag.end === tags[i].end && tag.description === tags[i].description)
    const currentRefs = editor.state.field(promptReferences)
    if (editor.state.doc.toString() !== input || !sameTags || currentRefs.length > references.length) {
      // 从外部消费草稿（包括只有引用的消息），不能撤销回已发送的内容。
      view.current?.reset()
    } else if (currentRefs !== references && references.length) {
      // 选区菜单先写入草稿；将这次新增也纳入编辑器的撤销栈，不回写第二次修订。
      editor.dispatch({ ...referenceChange(references), selection: { anchor: editor.state.selection.main.head }, scrollIntoView: editor.hasFocus })
    }
  }, [input, tags, references])
  const selectionExtensions = referenceSelection(references)
  useLayoutEffect(() => {
    view.current?.editor.dispatch({ effects: settings.reconfigure(editorSettings(latest.current)) })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 同一条引用增删批注时也要切换选区行为，不重建文档。
  }, [disabled, props.referencesDisabled, label, menu?.open, menu?.listId, menu?.activeIndex, props.placeholder, references.length, selectionExtensions])

  const changeReferences: ChangeReferences = (change) => {
    const editor = view.current?.editor
    if (!editor || latest.current.disabled || latest.current.referencesDisabled) return
    const current = editor.state.field(promptReferences)
    const next = change(current)
    if (next !== current) editor.dispatch(referenceChange(next))
  }
  return <>
    <div ref={container} className={`@container min-w-0 text-[14px] leading-relaxed text-foreground ${disabled ? 'opacity-50' : ''}`} />
    {typeof document !== 'undefined' && references.map((reference, index) => createPortal(
      <InlineReference reference={reference} onChange={disabled || props.referencesDisabled ? undefined : changeReferences}
        onClose={() => { if (!latest.current.disabled) view.current?.editor.focus() }} />,
      hostAt(index), reference.id,
    ))}
  </>
}
