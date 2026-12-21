import { BROWSER_INPUT_MAX_DELETE_BEFORE, BROWSER_INPUT_TEXT_MAX_BYTES } from '@keiko/protocol/gateway'
import type { BrowserControlAction } from '@keiko/protocol/gateway'

const encoder = new TextEncoder()
const disallowedControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : undefined
const PREVIEW_INTERVAL_MS = 8
// 部分内核把同一次选词的 input 和 compositionend 分两个任务派发。
const COMMIT_ECHO_MS = 50

type TextAction = Extract<BrowserControlAction, { kind: 'text' }>
type CommitSource = 'beforeinput' | 'input' | 'compositionend'

/** 隐藏输入框、纯文本发送和剪贴板共用 Gateway 的 UTF-8 与控制字符边界。 */
export function isBrowserInputText(text: string): boolean {
  return text.length > 0 && text.length <= BROWSER_INPUT_TEXT_MAX_BYTES &&
    !disallowedControls.test(text) && encoder.encode(text).length <= BROWSER_INPUT_TEXT_MAX_BYTES
}

/** 按远端一次退格通常删除的完整字素比较前缀，避免拆开代理对、组合音标或复合 emoji。 */
function replacement(previous: readonly string[], next: readonly string[]): TextAction | undefined {
  let common = 0
  while (common < previous.length && previous[common] === next[common]) common++
  const deleteBefore = previous.length - common
  const text = next.slice(common).join('')
  if (deleteBefore) return { kind: 'text', deleteBefore, text }
  return text ? { kind: 'text', text } : undefined
}

/**
 * 绑定隐藏 textarea 的原生输入事件，兼容只提交选词结果的输入法。
 * 仅在本次焦点和视口内替换已入队的预览。失焦、断线或投递结果不确定时不补发退格。
 */
export function bindBrowserIme(node: HTMLTextAreaElement, options: {
  readonly target: () => { readonly pageEpoch: number; readonly preview: boolean }
  readonly send: (action: TextAction, pageEpoch: number) => boolean
  readonly setComposing: (active: boolean) => void
  readonly reportError: (message: string) => void
}) {
  const listeners = new AbortController()
  const { signal } = listeners
  let composing = false
  let interrupted = false
  let escaping = false
  let endedAt = -Infinity
  let previewEpoch = 0
  let sent: string[] = []
  let pending = ''
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let endTimer: ReturnType<typeof setTimeout> | undefined
  let echo: { text: string; sources: Set<CommitSource> } | undefined
  let echoTimer: ReturnType<typeof setTimeout> | undefined

  const focused = () => !node.disabled && node.ownerDocument.activeElement === node
  const clearEcho = () => {
    clearTimeout(echoTimer)
    echo = undefined
  }
  const finish = () => {
    clearTimeout(previewTimer)
    clearTimeout(endTimer)
    previewTimer = undefined
    endTimer = undefined
    pending = ''
    sent = []
    escaping = false
    if (composing) {
      composing = false
      options.setComposing(false)
    }
  }
  const interrupt = () => {
    // 切换远端输入框时本地可能仍聚焦同一个 textarea，阻止迟到的旧选词进入新位置。
    if (composing || echo) interrupted = true
    clearEcho()
    finish()
    endedAt = -Infinity
    node.value = ''
  }
  const begin = () => {
    if (composing) return
    clearEcho()
    composing = true
    previewEpoch = options.target().pageEpoch
    options.setComposing(true)
  }

  const sync = (text: string, final: boolean) => {
    const { pageEpoch, preview } = options.target()
    const sameTarget = composing && previewEpoch === pageEpoch && preview && segmenter !== undefined
    if (!final && (!sameTarget || /[\r\n\t]/u.test(text))) return
    if (text && !isBrowserInputText(text)) {
      if (final) options.reportError('请使用 8 KiB 以内的纯文本。')
      return
    }
    if (!sameTarget || (final && !sent.length)) {
      // 视口变更后不再回删，也不重复追加已经完整显示的选词。
      if (text && text !== sent.join('')) options.send({ kind: 'text', text }, pageEpoch)
      return
    }
    const next = Array.from(segmenter.segment(text), part => part.segment)
    // 超长组字保留最后一次可回删的预览，选词时仍提交完整结果。
    if (!final && next.length > BROWSER_INPUT_MAX_DELETE_BEFORE) return
    const action = replacement(sent, next)
    if (action && options.send(action, pageEpoch)) sent = next
  }
  const update = (text: string) => {
    if (!focused() || interrupted) return
    begin()
    pending = text
    // 同一按键的 compositionupdate 和 input 只投递最后一份，选词不等待定时器。
    previewTimer ??= setTimeout(() => {
      previewTimer = undefined
      if (focused() && composing) sync(pending, false)
    }, PREVIEW_INTERVAL_MS)
  }
  const commit = (source: CommitSource, text: string) => {
    if (!focused() || interrupted) return
    if (composing || source === 'compositionend') endedAt = performance.now()
    // 非内联提交后，空的结束事件不能覆盖已提交的文字，否则后续 input 会再次上屏。
    if (!composing && !text) return
    // 只消耗本轮其他事件通道的回声。同一通道的连续两次「我」均为真实输入。
    if (echo?.text === text && !echo.sources.has(source)) {
      echo.sources.add(source)
      node.value = ''
      return
    }
    clearEcho()
    echo = { text, sources: new Set([source]) }
    echoTimer = setTimeout(clearEcho, COMMIT_ECHO_MS)
    sync(text, true)
    finish()
    node.value = ''
  }

  const flushEnd = () => {
    if (endTimer !== undefined) commit('compositionend', node.value)
  }
  node.addEventListener('keydown', event => {
    flushEnd()
    clearEcho()
    if (!event.isComposing) interrupted = false
    escaping = composing && (event.key === 'Escape' || event.code === 'Escape')
  }, { signal })
  node.addEventListener('compositionstart', () => {
    if (!focused()) return
    flushEnd()
    interrupted = false
    begin()
  }, { signal })
  node.addEventListener('compositionupdate', event => update(event.data), { signal })
  node.addEventListener('compositionend', event => {
    // 空 data 且值仍是预览时，为异步到达的选词保留回删基准。新按键会提前收尾，Esc 直接取消。
    if (!event.data && !escaping && composing && pending && node.value === pending) {
      clearTimeout(previewTimer)
      previewTimer = undefined
      endTimer ??= setTimeout(flushEnd, COMMIT_ECHO_MS)
      return
    }
    commit('compositionend', event.data || (escaping ? '' : node.value))
  }, { signal })
  node.addEventListener('beforeinput', event => {
    // React 合成的 beforeinput 不一定含原生 inputType，直接接收可取消的非内联提交。
    if (!focused() || interrupted || (composing && endTimer === undefined) || event.isComposing ||
        !event.cancelable || event.defaultPrevented || !event.data) return
    if (event.inputType !== 'insertText' && event.inputType !== 'insertReplacementText' && event.inputType !== 'insertFromComposition') return
    event.preventDefault()
    commit('beforeinput', event.data)
  }, { signal })
  node.addEventListener('input', event => {
    const { data, inputType, isComposing } = event as InputEvent
    if (!focused() || interrupted) { node.value = ''; return }
    const text = data || node.value
    // 只有尾随输入与上次提交相同才视作回声，避免 isComposing 尚未复位时误开新一轮组字。
    if (endTimer === undefined && inputType !== 'insertFromComposition' && echo?.text !== text &&
        (isComposing || (composing && inputType === 'insertCompositionText'))) {
      update(node.value || data || '')
      return
    }
    // 粘贴走剪贴板通道，换行和删除由按键通道负责。
    if (inputType && !['insertText', 'insertCompositionText', 'insertFromComposition', 'insertReplacementText'].includes(inputType)) {
      if (!composing) node.value = ''
      return
    }
    commit('input', text)
  }, { signal })
  node.addEventListener('blur', interrupt, { signal })

  return {
    get composing() { return composing },
    get endedAt() { return endedAt },
    interrupt,
    dispose() {
      listeners.abort()
      interrupt()
    },
  }
}
