import { useLayoutEffect, useRef, type RefObject } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Compartment, EditorState, Prec, StateField } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, placeholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands'
import { commandLabel, tagClassName } from './UserInputText.js'
import { promptTagRules, promptTags, tagTransaction } from './prompt-tags.js'
import type { PromptTag } from '../../models/conversation/prompt-draft-store.js'

/** 输入菜单只持有局部编辑能力，不能用过期的候选覆盖新草稿。 */
export interface PromptEditorHandle {
  disabled: boolean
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
  disabled: boolean
  onChange: (input: string, tags: readonly PromptTag[]) => void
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

function editorSettings({ disabled, label, menu, placeholder: hint }: PromptEditorProps) {
  const attributes = {
    'aria-label': label, 'aria-disabled': String(disabled), 'aria-multiline': 'true',
    ...(menu ? { 'aria-autocomplete': 'list', 'aria-expanded': String(menu.open) } : {}),
    ...(menu?.open ? { 'aria-controls': menu.listId } : {}),
    ...(menu?.open && menu.activeIndex >= 0 ? { 'aria-activedescendant': `${menu.listId}-${menu.activeIndex}` } : {}),
  }
  return [EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled),
    EditorView.contentAttributes.of(attributes), ...(hint ? [placeholder(hint)] : [])]
}

/** 每个草稿独立持有编辑器和撤销栈；订阅回显不重新赋值文档或移动光标。 */
export function PromptEditor(props: PromptEditorProps) {
  const container = useRef<HTMLDivElement>(null)
  const view = useRef<{ editor: EditorView; reset: () => void } | null>(null)
  const latest = useRef(props)
  const settings = useRef(new Compartment()).current
  latest.current = props
  const { editorRef, input, tags, disabled, label, menu } = props

  useLayoutEffect(() => {
    if (!container.current) return
    let composing = false
    let frame = 0
    let placed = false
    const sync = (editor: EditorView) => {
      if (composing || !editor.hasFocus) return
      const { state } = editor
      const { from, to } = state.selection.main
      latest.current.onSelection?.(state.doc.toString(), from, to, state.field(promptTags))
    }
    const createState = () => EditorState.create({
      doc: latest.current.input, selection: { anchor: latest.current.input.length }, extensions: [
        promptTagRules, promptTags.init(() => latest.current.tags), history(), keymap.of([...historyKeymap, ...defaultKeymap]),
        EditorView.lineWrapping, decorations, settings.of(editorSettings(latest.current)),
        EditorView.theme({
          '&': { fontFamily: 'inherit', fontSize: 'inherit', lineHeight: 'inherit' },
          '&.cm-focused': { outline: 'none' },
          '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'inherit', maxHeight: '180px', overflow: 'auto' },
          '.cm-content': { minHeight: '64px', padding: '14px 16px 8px', caretColor: 'currentColor' },
          '.cm-line': { padding: '0' },
          '.cm-placeholder': { color: 'var(--muted-foreground)', opacity: '0.8' },
        }),
        // 候选和发送键先于 CodeMirror 默认的 Enter 换行及方向键。
        Prec.high(EditorView.domEventHandlers({
          keydown(event) {
            if (latest.current.disabled || composing || event.isComposing || event.keyCode === 229) return false
            latest.current.onKeyDown?.(event)
            return event.defaultPrevented
          },
          paste(event) { latest.current.onPaste?.(event); return event.defaultPrevented },
          blur() { latest.current.onBlur?.() },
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
          if (update.docChanged || state.field(promptTags) !== update.startState.field(promptTags)) {
            latest.current.onChange(state.doc.toString(), state.field(promptTags))
          }
          if (update.docChanged || update.selectionSet) { placed = true; sync(update.view) }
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
        const { state } = editor
        const pos = placed ? state.selection.main.head : state.doc.length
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
    if (editor.state.doc.toString() !== input || !sameTags) {
      // 仅外部正式清空会走此分支，不能撤销回已发送的内容。
      view.current?.reset()
    }
  }, [input, tags])
  useLayoutEffect(() => {
    view.current?.editor.dispatch({ effects: settings.reconfigure(editorSettings(latest.current)) })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅重配属性，不重建文档。
  }, [disabled, label, menu?.open, menu?.listId, menu?.activeIndex, props.placeholder])
  return <div ref={container} className={`min-w-0 text-[14px] leading-relaxed text-foreground ${disabled ? 'opacity-50' : ''}`} />
}
