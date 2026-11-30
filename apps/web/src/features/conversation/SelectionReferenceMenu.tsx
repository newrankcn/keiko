import { useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquarePlus } from 'lucide-react'

interface SelectedContent {
  sessionId: string
  text: string
  source: Element
  left: number
  top: number
}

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

/** 同一条用户消息或助手回复可跨正文片段引用；工具记录与控件不进入引用快照。 */
export function SelectionReferenceMenu({ rootRef, sessionId, onAdd }: {
  rootRef: RefObject<HTMLDivElement | null>
  sessionId: string | null
  onAdd?: (content: string) => void
}) {
  const [selected, setSelected] = useState<SelectedContent | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    setSelected(null)
    if (!sessionId || !onAdd) return
    let pointerSelecting = false
    let keyboardSelecting = false
    const close = () => setSelected(null)
    const update = () => {
      if (pointerSelecting || keyboardSelecting) return
      const root = rootRef.current
      const selection = window.getSelection()
      if (selection?.isCollapsed && document.activeElement === buttonRef.current) return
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
      const rects: DOMRect[] = []
      for (const body of source.querySelectorAll('[data-reference-source]')) {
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
        rects.push(...portion.getClientRects())
      }
      const text = parts.join('\n\n')
      if (!text.trim()) { close(); return }
      const bounds = root.getBoundingClientRect()
      const rect = rects.filter((item) => item.width > 0 && item.height > 0 &&
        item.bottom > Math.max(0, bounds.top) && item.top < Math.min(window.innerHeight, bounds.bottom)).at(-1)
      if (!rect) { close(); return }
      const width = Math.min(164, window.innerWidth - 16)
      const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 8))
      const top = Math.max(8, Math.min(rect.top > 52 ? rect.top - 44 : rect.bottom + 8, window.innerHeight - 44))
      setSelected({ sessionId, text, source, left, top })
    }
    const pointerdown = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || buttonRef.current?.contains(event.target as Node)) return
      pointerSelecting = true
      close()
    }
    const pointerup = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || !pointerSelecting) return
      pointerSelecting = false
      update()
    }
    const cancelSelection = () => {
      pointerSelecting = false
      keyboardSelecting = false
      close()
    }
    const keyup = (event: KeyboardEvent) => {
      keyboardSelecting = false
      if (event.key !== 'Escape') update()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { cancelSelection(); return }
      if (event.shiftKey && /^(ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|PageUp|PageDown)$/.test(event.key) ||
          (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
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
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', cancelSelection)
    return () => {
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('pointerdown', pointerdown, true)
      document.removeEventListener('pointerup', pointerup)
      document.removeEventListener('pointercancel', cancelSelection)
      document.removeEventListener('keyup', keyup)
      document.removeEventListener('keydown', keydown)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', cancelSelection)
    }
  }, [rootRef, sessionId, onAdd])

  if (!onAdd || !selected || selected.sessionId !== sessionId) return null
  return createPortal(<button ref={buttonRef} type="button"
    className="fixed z-50 flex h-9 w-[164px] max-w-[calc(100vw-16px)] items-center justify-center gap-2 rounded-lg border border-border bg-popover px-3 text-[13px] font-medium text-popover-foreground shadow-md hover:bg-accent"
    style={{ left: selected.left, top: selected.top }}
    onPointerDown={(event) => event.preventDefault()}
    onClick={() => {
      if (selected.sessionId !== sessionId || !rootRef.current?.contains(selected.source) ||
          !selected.source.isConnected || rootRef.current.querySelector('[data-editing-user-message]')) { setSelected(null); return }
      onAdd(selected.text)
      window.getSelection()?.removeAllRanges()
      setSelected(null)
    }}><MessageSquarePlus aria-hidden="true" className="h-4 w-4" />添加到对话</button>, document.body)
}
