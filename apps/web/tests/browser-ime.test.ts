import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_INPUT_MAX_DELETE_BEFORE, BROWSER_INPUT_TEXT_MAX_BYTES } from '@keiko/protocol/gateway'
import { bindBrowserIme, isBrowserInputText } from '../src/features/managed-browser/browser-ime.js'
import { resolveRemoteKeyboardAction } from '../src/features/managed-browser/browser-input.js'

/** 用原生事件重放不同内核的派发顺序，显式模拟 textarea 在 input 前已更新的值。 */
function fixture() {
  const doc: { activeElement: EventTarget | null } = { activeElement: null }
  const node = Object.assign(new EventTarget(), { value: '', disabled: false, ownerDocument: doc })
  doc.activeElement = node
  const target = { pageEpoch: 5, preview: true }
  const send = vi.fn<Parameters<typeof bindBrowserIme>[1]['send']>(() => true)
  const setComposing = vi.fn()
  const reportError = vi.fn()
  const ime = bindBrowserIme(node as unknown as HTMLTextAreaElement, { target: () => target, send, setComposing, reportError })
  const emit = (type: string, fields = {}, cancelable = false) => {
    const event = Object.assign(new Event(type, { cancelable }), fields)
    node.dispatchEvent(event)
    return event
  }
  const input = (value: string, data: string | null = value, inputType = 'insertText', isComposing = false) => {
    node.value = value
    emit('input', { inputType, data, isComposing })
  }
  const preview = (data: string) => {
    emit('compositionupdate', { data })
    input(data, data, 'insertCompositionText', true)
    vi.advanceTimersByTime(8)
  }
  return { doc, node, target, send, setComposing, reportError, ime, emit, input, preview }
}

describe('托管浏览器中文输入', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
  afterEach(() => { vi.useRealTimers() })

  it.each([false, true])('搜狗悬浮选词由 beforeinput 提交，尾随 input 不重复上屏（插入空结束事件 %s）', withEmptyEnd => {
    const { emit, input, node, send, ime } = fixture()
    emit('keydown', { key: 'Process', keyCode: 229 })
    const before = emit('beforeinput', { data: '我是', inputType: 'insertText' }, true)
    expect(before.defaultPrevented).toBe(true)
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: '我是' }, 5)
    if (withEmptyEnd) emit('compositionend', { data: '' })
    vi.advanceTimersByTime(10)
    input('我是')
    expect(node.value).toBe('')
    expect(ime.composing).toBe(false)
    expect(send).toHaveBeenCalledOnce()
  })

  it('不可取消的 beforeinput 等待 input，缺少 data 时读值，连续相同汉字和中文标点均保留', () => {
    const { emit, input, send, node } = fixture()
    emit('beforeinput', { data: '好', inputType: 'insertText' })
    expect(send).not.toHaveBeenCalled()
    input('好', null)
    input('好')
    input('，', '')
    node.value = '。'
    emit('input')
    expect(send.mock.calls.map(([action]) => action.text)).toEqual(['好', '好', '，', '。'])
    expect(node.value).toBe('')
  })

  it('合并同一按键的组字更新，选词只替换差异尾部，已经显示的字无需重发', () => {
    const { emit, preview, send, setComposing, ime } = fixture()
    emit('compositionstart')
    emit('compositionupdate', { data: 'w' })
    preview('wo')
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: 'wo' }, 5)
    preview('我')
    preview('我shi')
    preview('我是')
    emit('compositionend', { data: '我是' })
    vi.runAllTimers()
    expect(send.mock.calls).toEqual([
      [{ kind: 'text', text: 'wo' }, 5],
      [{ kind: 'text', deleteBefore: 2, text: '我' }, 5],
      [{ kind: 'text', text: 'shi' }, 5],
      [{ kind: 'text', deleteBefore: 3, text: '是' }, 5],
    ])
    expect(setComposing.mock.calls).toEqual([[true], [false]])
    expect(ime.composing).toBe(false)
  })

  it('选词先于预览定时器生效，兼容 input 先到和仍带组合标记的迟到 input', () => {
    const { emit, input, send, ime } = fixture()
    emit('compositionstart')
    emit('compositionupdate', { data: 'wo' })
    input('我', '我', 'insertFromComposition')
    vi.advanceTimersByTime(10)
    emit('compositionend', { data: '我' })
    expect(send).toHaveBeenCalledOnce()
    emit('compositionstart')
    emit('compositionend', { data: '我' })
    vi.advanceTimersByTime(10)
    input('我', '我', 'insertCompositionText', true)
    vi.runAllTimers()
    expect(send.mock.calls.map(([action]) => action.text)).toEqual(['我', '我'])
    expect(ime.composing).toBe(false)
  })

  it('漏发 compositionstart 或结束数据为空时仍能提交，旧拼音不会与随后写入的汉字并存', () => {
    const { node, emit, preview, input, send } = fixture()
    node.value = '中文'
    emit('compositionend', { data: '' })
    emit('keydown', { key: 'Process' })
    preview('ni')
    emit('compositionend', { data: '' })
    vi.advanceTimersByTime(10)
    input('你', null)
    vi.runAllTimers()
    expect(send.mock.calls).toEqual([
      [{ kind: 'text', text: '中文' }, 5],
      [{ kind: 'text', text: 'ni' }, 5],
      [{ kind: 'text', text: '你', deleteBefore: 2 }, 5],
    ])
  })

  it('结束事件只有输入框值时保留已确认的原文，新一轮相同选词不受去重影响', () => {
    const { emit, preview, input, send, ime } = fixture()
    preview('好')
    emit('compositionend', { data: '' })
    emit('keydown', { key: 'Process', keyCode: 229 })
    input('好')
    vi.runAllTimers()
    expect(ime.composing).toBe(false)
    expect(send.mock.calls).toEqual([[{ kind: 'text', text: '好' }, 5], [{ kind: 'text', text: '好' }, 5]])
  })

  it('Esc 只回删已投递的完整字素，不拆分组合音标和复合 emoji', () => {
    const { emit, preview, send } = fixture()
    emit('compositionstart')
    preview('e\u0301👩‍💻')
    emit('compositionupdate', { data: '更多尚未发送的字' })
    emit('keydown', { key: 'Process', code: 'Escape', isComposing: true })
    emit('compositionend', { data: '' })
    vi.runAllTimers()
    expect(send.mock.calls).toEqual([
      [{ kind: 'text', text: 'e\u0301👩‍💻' }, 5], [{ kind: 'text', text: '', deleteBefore: 2 }, 5],
    ])
  })

  it('失焦、切换输入框和销毁后不在新位置回删或重放旧选词', () => {
    const { doc, node, emit, input, preview, send, ime } = fixture()
    preview('wo')
    emit('compositionupdate', { data: 'woshi' })
    doc.activeElement = null
    emit('blur')
    doc.activeElement = node
    emit('compositionend', { data: '我是' })
    input('我是')
    emit('keydown', { key: 'Process' })
    input('新')
    emit('compositionstart')
    emit('compositionupdate', { data: 'xin' })
    ime.dispose()
    emit('compositionend', { data: '新' })
    vi.runAllTimers()
    expect(send.mock.calls).toEqual([[{ kind: 'text', text: 'wo' }, 5], [{ kind: 'text', text: '新' }, 5]])
  })

  it('旧 Gateway 和未入队的预览不产生退格，视口变更后只提交结果', () => {
    const { emit, preview, target, send } = fixture()
    target.preview = false
    preview('wo')
    expect(send).not.toHaveBeenCalled()
    emit('compositionend', { data: '我' })
    target.preview = true
    emit('compositionstart')
    send.mockReturnValueOnce(false)
    preview('ni')
    emit('compositionend', { data: '你' })
    emit('compositionstart')
    preview('ta')
    target.pageEpoch++
    emit('compositionend', { data: '他' })
    expect(send.mock.calls).toEqual([
      [{ kind: 'text', text: '我' }, 5], [{ kind: 'text', text: 'ni' }, 5], [{ kind: 'text', text: '你' }, 5],
      [{ kind: 'text', text: 'ta' }, 5], [{ kind: 'text', text: '他' }, 6],
    ])
  })

  it('超长组字保留可回删的预览，最终提交仍受 UTF-8 字节和控制字符限制', () => {
    const { emit, preview, input, send, reportError } = fixture()
    const limit = '拼'.repeat(BROWSER_INPUT_MAX_DELETE_BEFORE)
    preview(limit)
    preview(limit + '音')
    emit('compositionend', { data: '选词' })
    input('中'.repeat(Math.ceil(BROWSER_INPUT_TEXT_MAX_BYTES / 3)))
    input('坏\0字')
    expect(isBrowserInputText('a'.repeat(BROWSER_INPUT_TEXT_MAX_BYTES))).toBe(true)
    expect(reportError).toHaveBeenCalledTimes(2)
    expect(send.mock.calls).toEqual([
      [{ kind: 'text', text: limit }, 5], [{ kind: 'text', text: '选词', deleteBefore: BROWSER_INPUT_MAX_DELETE_BEFORE }, 5],
    ])
  })

  it('中文键留给文本事件，英文保留原按键通道，粘贴、删除和尾随换行不额外提交', () => {
    const { input, send } = fixture()
    const base = { keyCode: 0, code: '', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
    const options = { phase: 'down', composing: false, clientIsMac: false } as const
    for (const key of ['我', '，', 'Process', 'Unidentified']) {
      expect(resolveRemoteKeyboardAction({ ...base, key }, options)).toEqual({ kind: 'ignore' })
    }
    expect(resolveRemoteKeyboardAction({ ...base, key: 'a', code: 'KeyA' }, options)).toMatchObject({ kind: 'key' })
    input('粘贴内容', null, 'insertFromPaste')
    input('', null, 'deleteContentBackward')
    input('\n', null, 'insertLineBreak')
    expect(send).not.toHaveBeenCalled()
  })
})
