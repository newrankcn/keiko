import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquarePlus, MessageSquareText } from 'lucide-react'
import { Button } from '../../ui/button.js'

/** 返回草稿是否已接收选区（含去重）；校验失败时保留打开的批注供修正。 */
export type AddSelectionReference = (content: string, comment?: string, planTitle?: string) => boolean

interface SelectedContent {
  sessionId: string
  text: string
  source: Element
  ranges: Range[]
  rect: DOMRect
}

const REFERENCE_SOURCE = '[data-reference-source]'
const COMMENT_HIGHLIGHT = 'keiko-reference-anchor'

const EXCLUDED_CONTENT = 'button, [role="button"], input, textarea, summary, [hidden], [aria-hidden="true"], [data-reference-excluded]'
const BLOCK_TAGS = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/

/** 只序列化所选正文节点；块边界保留换行，代码文本中的空格及换行保持原样。 */
function selectedBodyText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (node instanceof Element && node.tagName === 'BR') return '\n'
  let text = ''
  let previousBlock = false
  for (const child of node.childNodes) {
    const part = selectedBodyText(child)
    if (!part) continue
    const block = child instanceof Element && BLOCK_TAGS.test(child.tagName)
    if (text && (block || previousBlock) && !text.endsWith('\n') && !part.startsWith('\n')) {
      text += node instanceof Element && node.tagName === 'TR' ? '\t' : '\n'
    }
    text += part
    previousBlock = block
  }
  return text
}

/** 仅引用同一条消息或同一份方案的正文；内联批注使用选区快照，不修改源内容。 */
export function SelectionReferenceMenu({ rootRef, sessionId, planTitle, onAdd }: {
  rootRef: RefObject<HTMLDivElement | null>
  sessionId: string | null
  planTitle?: string
  onAdd?: AddSelectionReference
}) {
  const [selected, setSelected] = useState<SelectedContent | null>(null)
  const [commentDraft, setCommentDraft] = useState<string | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const commentOpen = useRef(false)
  const close = useCallback(() => {
    commentOpen.current = false
    setCommentDraft(null)
    setSelected(null)
  }, [])
  const dismiss = useCallback(() => {
    close()
    const selection = window.getSelection()
    if (selection?.anchorNode && rootRef.current?.contains(selection.anchorNode)) selection.removeAllRanges()
  }, [close, rootRef])

  useEffect(() => {
    close()
    if (!sessionId || !onAdd) return
    let pointerSelecting = false
    let keyboardSelecting = false
    const update = () => {
      if (pointerSelecting || keyboardSelecting || commentOpen.current) return
      const root = rootRef.current
      const selection = window.getSelection()
      if (selection?.isCollapsed && menuRef.current?.contains(document.activeElement)) return
      if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1 ||
          root.querySelector('[data-editing-user-message]')) { close(); return }
      const range = selection.getRangeAt(0)
      const messageOf = (node: Node) => {
        const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
        return element?.closest(EXCLUDED_CONTENT) ? null : element?.closest('[data-reference-message]')
      }
      const source = messageOf(range.startContainer)
      if (!source || source !== messageOf(range.endContainer) || !root.contains(source)) { close(); return }
      const parts: string[] = []
      const ranges: Range[] = []
      const rects: DOMRect[] = []
      const bodies = source.matches(REFERENCE_SOURCE) ? [source] : source.querySelectorAll(REFERENCE_SOURCE)
      for (const body of bodies) {
        if (!range.intersectsNode(body)) continue
        const bodyRange = document.createRange()
        bodyRange.selectNodeContents(body)
        const portion = range.cloneRange()
        if (portion.compareBoundaryPoints(Range.START_TO_START, bodyRange) < 0) portion.setStart(bodyRange.startContainer, bodyRange.startOffset)
        if (portion.compareBoundaryPoints(Range.END_TO_END, bodyRange) > 0) portion.setEnd(bodyRange.endContainer, bodyRange.endOffset)
        if (portion.collapsed) continue
        const fragment = portion.cloneContents()
        fragment.querySelectorAll(EXCLUDED_CONTENT).forEach((element) => element.remove())
        const text = selectedBodyText(fragment)
        if (!text.trim()) continue
        parts.push(text)
        ranges.push(portion)
        rects.push(...portion.getClientRects())
      }
      const text = parts.join('\n\n')
      if (!text.trim()) { close(); return }
      const bounds = root.getBoundingClientRect()
      const rect = rects.filter((item) => item.width > 0 && item.height > 0 &&
        item.bottom > Math.max(0, bounds.top) && item.top < Math.min(window.innerHeight, bounds.bottom) &&
        item.right > Math.max(0, bounds.left) && item.left < Math.min(window.innerWidth, bounds.right)).at(-1)
      if (!rect) { close(); return }
      setSelected({ sessionId, text, source, ranges, rect })
    }
    const pointerdown = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || menuRef.current?.contains(event.target as Node)) return
      pointerSelecting = true
      close()
    }
    const pointerup = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || !pointerSelecting) return
      pointerSelecting = false
      update()
    }
    const closeMenuOnly = () => { if (!commentOpen.current) close() }
    const cancelSelection = () => {
      pointerSelecting = false
      keyboardSelecting = false
      closeMenuOnly()
    }
    const keyup = (event: KeyboardEvent) => {
      keyboardSelecting = false
      if (event.key !== 'Escape') update()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        cancelSelection()
        if (menuRef.current) dismiss()
        return
      }
      if (commentOpen.current) return
      if ((event.shiftKey && /^(ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|PageUp|PageDown)$/.test(event.key)) ||
          ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a')) {
        keyboardSelecting = true
        close()
      }
    }
    document.addEventListener('selectionchange', update)
    document.addEventListener('pointerdown', pointerdown, true)
    document.addEventListener('pointerup', pointerup)
    document.addEventListener('pointercancel', cancelSelection)
    document.addEventListener('keyup', keyup)
    document.addEventListener('keydown', keydown)
    window.addEventListener('scroll', closeMenuOnly, true)
    window.addEventListener('resize', closeMenuOnly)
    window.addEventListener('blur', cancelSelection)
    return () => {
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('pointerdown', pointerdown, true)
      document.removeEventListener('pointerup', pointerup)
      document.removeEventListener('pointercancel', cancelSelection)
      document.removeEventListener('keyup', keyup)
      document.removeEventListener('keydown', keydown)
      window.removeEventListener('scroll', closeMenuOnly, true)
      window.removeEventListener('resize', closeMenuOnly)
      window.removeEventListener('blur', cancelSelection)
    }
  }, [rootRef, sessionId, onAdd, close, dismiss])

  const commenting = commentDraft !== null
  useEffect(() => {
    if (!commenting || !selected) return
    textareaRef.current?.focus({ preventScroll: true })
    if (typeof Highlight === 'undefined' || !CSS.highlights) return
    const highlight = new Highlight(...selected.ranges)
    CSS.highlights.set(COMMENT_HIGHLIGHT, highlight)
    return () => {
      if (CSS.highlights.get(COMMENT_HIGHLIGHT) === highlight) CSS.highlights.delete(COMMENT_HIGHLIGHT)
    }
  }, [commenting, selected])

  const root = rootRef.current
  if (!root || !onAdd || !selected || selected.sessionId !== sessionId) return null
  const add = (comment?: string) => {
    if (!root.contains(selected.source) || !selected.source.isConnected || root.querySelector('[data-editing-user-message]')) {
      dismiss()
      return
    }
    if (onAdd(selected.text, comment, planTitle)) dismiss()
  }

  // 窄屏方案位于模态抽屉内，菜单也必须留在抽屉的焦点与点击边界内。
  const dialog = root.closest<HTMLElement>('[role="dialog"]')
  const bounds = dialog?.getBoundingClientRect()
  const originX = (bounds?.left ?? 0) + (dialog?.clientLeft ?? 0)
  const originY = (bounds?.top ?? 0) + (dialog?.clientTop ?? 0)
  const availableWidth = dialog?.clientWidth ?? window.innerWidth
  const availableHeight = dialog?.clientHeight ?? window.innerHeight
  const width = Math.min(commenting ? 340 : 136, availableWidth - 16)
  const height = commenting ? 152 : 30
  const before = selected.rect.top - originY - height - 8
  const after = selected.rect.bottom - originY + 8
  const preferredTop = (commenting ? after + height > availableHeight - 8 : before >= 8) ? before : after
  const style = {
    width,
    maxHeight: availableHeight - 16,
    left: Math.max(8, Math.min(selected.rect.left + selected.rect.width / 2 - originX - width / 2, availableWidth - width - 8)),
    top: Math.max(8, Math.min(preferredTop, availableHeight - height - 8)),
  }
  const className = `${dialog ? 'absolute' : 'fixed'} z-50 rounded-lg border border-border bg-popover text-popover-foreground shadow-md`

  return createPortal(commenting ? (
    <div ref={menuRef} data-selection-reference-menu="" role="dialog" aria-label="批注" style={style}
      className={`${className} overflow-y-auto p-2.5`}>
      <form onSubmit={(event) => {
        event.preventDefault()
        if (commentDraft.trim()) add(commentDraft)
      }}>
        <p className="mb-2 truncate border-l-2 border-foreground/25 pl-2 text-xs text-muted-foreground">
          {selected.text.replace(/\s+/g, ' ')}
        </p>
        <textarea ref={textareaRef} rows={2} value={commentDraft} aria-label="批注内容" placeholder="写下批注…"
          className="w-full resize-none rounded-md border bg-muted/40 px-2.5 py-2 text-sm outline-none focus:border-ring"
          onChange={(event) => setCommentDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }} />
        <div className="mt-1.5 flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={dismiss}>取消</Button>
          <Button type="submit" size="sm" disabled={!commentDraft.trim()}>确定</Button>
        </div>
      </form>
    </div>
  ) : (
    <div ref={menuRef} data-selection-reference-menu="" role="group" aria-label="引用所选文字" style={{ ...style, height }}
      className={`${className} flex items-center divide-x divide-border overflow-hidden whitespace-nowrap text-xs font-medium`}
      onPointerDown={(event) => event.preventDefault()}>
      <button type="button" className="flex h-full flex-1 items-center justify-center gap-1.5 px-2 hover:bg-accent focus-visible:bg-accent"
        onClick={() => add()}><MessageSquarePlus aria-hidden="true" className="size-4" />引用</button>
      <button type="button" className="flex h-full flex-1 items-center justify-center gap-1.5 px-2 hover:bg-accent focus-visible:bg-accent"
        onClick={() => { commentOpen.current = true; setCommentDraft('') }}><MessageSquareText aria-hidden="true" className="size-4" />批注</button>
    </div>
  ), dialog ?? document.body)
}
