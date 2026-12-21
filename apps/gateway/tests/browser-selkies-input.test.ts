import { describe, expect, it } from 'vitest'
import {
  domButtonsToSelkiesMask,
  parseSelkiesClipboardMessage,
  parseSelkiesCursorMessage,
  resolveSelkiesKeysym,
  sanitizeClipboardText,
  SelkiesClipboardAssembler,
  SelkiesInputTranslator,
  XK_CONTROL_L,
  XK_SHIFT_R,
} from '../src/infrastructure/browser/selkies-input.js'

describe('Selkies 原生 Wayland 输入、光标与剪贴板协议翻译', () => {
  it('将 DOM buttons 映射为 Selkies 鼠标掩码并按序生成带 seq 的指针和滚轮命令', () => {
    expect(domButtonsToSelkiesMask(0)).toBe(0)
    expect(domButtonsToSelkiesMask(1)).toBe(1)
    expect(domButtonsToSelkiesMask(2)).toBe(4)
    expect(domButtonsToSelkiesMask(4)).toBe(2)
    expect(domButtonsToSelkiesMask(7)).toBe(7)

    const translator = new SelkiesInputTranslator()
    expect(translator.translate({
      kind: 'pointer', phase: 'down', x: 120.4, y: 80.6, button: 'right', buttons: 2, modifiers: 0,
    })).toEqual(['m,120,81,4,0,1'])

    expect(translator.translate({
      kind: 'wheel', x: 200, y: 150, deltaX: 0, deltaY: 120, modifiers: 2,
    })).toEqual(['m,200,150,4,0,2', `kd,${XK_CONTROL_L}`, 'sf,0.00,120.00'])
    expect(translator.isFingerScrolling).toBe(true)

    expect(translator.endFingerScroll()).toBe('sfe')
    expect(translator.endFingerScroll()).toBeNull()

    // reset 自动松开残留鼠标按键与键盘修饰键。
    expect(translator.reset()).toEqual(['m,200,150,0,0,3', 'kr'])
    expect(translator.reset()).toEqual([])
  })

  it('正确解析 X11 keysym、同步修饰键、生成按键心跳并支持中文 IME 与纯文本剪贴板', () => {
    expect(resolveSelkiesKeysym({ key: 'Enter', code: 'Enter' })).toBe(0xff0d)
    expect(resolveSelkiesKeysym({ key: 'Enter', code: 'NumpadEnter' })).toBe(0xff8d)
    expect(resolveSelkiesKeysym({ key: 'Shift', code: 'ShiftRight' })).toBe(XK_SHIFT_R)
    expect(resolveSelkiesKeysym({ key: 'a', code: 'KeyA' })).toBe(0x61)
    expect(resolveSelkiesKeysym({ key: '中', code: '' })).toBe((0x0100_0000 | '中'.codePointAt(0)!) >>> 0)

    const translator = new SelkiesInputTranslator()
    expect(translator.translate({
      kind: 'key', phase: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2, repeat: false,
    })).toEqual([`kd,${XK_CONTROL_L}`, 'kd,97'])
    // 服务端负责 auto-repeat，客户端重复 repeat=true 不重复发送 kd。
    expect(translator.translate({
      kind: 'key', phase: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2, repeat: true,
    })).toEqual([])
    expect(translator.buildHeartbeat()).toBe(`kh,${XK_CONTROL_L},97`)

    expect(translator.translate({
      kind: 'key', phase: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2,
    })).toEqual(['ku,97'])
    expect(translator.translate({
      kind: 'text', text: '中文输入法🍵',
    })).toEqual(['co,end,中文输入法🍵'])

    const paste = translator.translate({ kind: 'clipboard-write', text: 'hello 中文' })
    expect(paste).toEqual([`cw,${Buffer.from('hello 中文', 'utf8').toString('base64')}`])

    // 已按住 Ctrl 时执行 copy 不重复下发 Ctrl 按下/松开。
    expect(translator.translate({ kind: 'copy' })).toEqual(['kd,99', 'ku,99', 'REQUEST_CLIPBOARD'])
    expect(translator.reset()).toEqual(['kr'])
    expect(translator.buildHeartbeat()).toBeNull()
  })

  it('组字回删逐次按下再松开，临时释放左右修饰键且不改变长按心跳', () => {
    const translator = new SelkiesInputTranslator()
    const backspace = ['kd,65288', 'ku,65288']
    expect(translator.translate({ kind: 'text', text: '', deleteBefore: 1 })).toEqual(backspace)
    expect(translator.buildHeartbeat()).toBeNull()

    translator.translate({ kind: 'key', phase: 'down', key: 'Control', code: 'ControlLeft', keyCode: 17, modifiers: 2 })
    translator.translate({ kind: 'key', phase: 'down', key: 'Shift', code: 'ShiftRight', keyCode: 16, modifiers: 10 })
    expect(translator.translate({ kind: 'text', text: '我', deleteBefore: 2 })).toEqual([
      `ku,${XK_CONTROL_L}`, `ku,${XK_SHIFT_R}`, ...backspace, ...backspace, 'co,end,我', `kd,${XK_CONTROL_L}`, `kd,${XK_SHIFT_R}`,
    ])
    expect(translator.buildHeartbeat()).toBe(`kh,${XK_CONTROL_L},${XK_SHIFT_R}`)
    expect(translator.translate({ kind: 'text', text: '坏\0字', deleteBefore: 2 })).toEqual([])
    expect(translator.translate({ kind: 'text', text: '', deleteBefore: 65 })).toEqual([])
  })

  it('解析并校验 Selkies 原生光标位图与单帧/多 flavor/分片纯文本剪贴板，屏蔽图片与敏感标记', () => {
    const validCursor = parseSelkiesCursorMessage(`cursor,${JSON.stringify({
      curdata: 'iVBORw0KGgo=', width: 24, height: 24, hotx: 3, hoty: 5, handle: 99,
    })}`)
    expect(validCursor).toEqual({
      pngBase64: 'iVBORw0KGgo=', width: 24, height: 24, hotX: 3, hotY: 5, handle: 99,
    })
    expect(parseSelkiesCursorMessage('cursor,{"curdata":"bad!","width":24,"height":24,"hotx":0,"hoty":0,"handle":1}')).toBeNull()
    expect(parseSelkiesCursorMessage('cursor,{"curdata":"iVBORw0KGgo=","width":200,"height":24,"hotx":0,"hoty":0,"handle":1}')).toBeNull()

    expect(parseSelkiesClipboardMessage(`clipboard,${Buffer.from('纯文本\n第二行', 'utf8').toString('base64')}`))
      .toBe('纯文本\n第二行')
    const flavors = Buffer.from(JSON.stringify({
      'text/html': '<b>富文本</b>',
      'text/plain': '富文本纯文字',
    }), 'utf8').toString('base64')
    expect(parseSelkiesClipboardMessage(`clipboard_binary,application/x-selkies-clipboard-flavours,${flavors}`))
      .toBe('富文本纯文字')
    expect(parseSelkiesClipboardMessage(`clipboard_binary,image/png,${Buffer.from('png').toString('base64')}`)).toBeNull()

    const assembler = new SelkiesClipboardAssembler()
    expect(assembler.feed('clipboard_secret')).toBeNull()
    expect(assembler.feed(`clipboard,${Buffer.from('secret-password', 'utf8').toString('base64')}`)).toBeNull()
    expect(assembler.feed('clipboard_start,text/plain,12')).toBeNull()
    expect(assembler.feed(`clipboard_data,${Buffer.from('分段', 'utf8').toString('base64')}`)).toBeNull()
    expect(assembler.feed(`clipboard_data,${Buffer.from('测试', 'utf8').toString('base64')}`)).toBeNull()
    expect(assembler.feed('clipboard_finish')).toBe('分段测试')

    // 图片分片传输直接丢弃。
    expect(assembler.feed('clipboard_start,image/png,8')).toBeNull()
    expect(assembler.feed(`clipboard_data,${Buffer.from('12345678', 'utf8').toString('base64')}`)).toBeNull()
    expect(assembler.feed('clipboard_finish')).toBeNull()

    expect(sanitizeClipboardText('a\x00b\tc\nd', 5)).toBe('ab\tc\n')
  })
})
