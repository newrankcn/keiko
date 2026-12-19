import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { toast } from 'sonner'
import type { TerminalConnection } from '@keiko/gateway-client'
import { TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'
import type { TerminalTarget } from './workspace.js'

const dark: ITheme = {
  background: '#0b0d11', foreground: '#d6dde9', cursor: '#cbd5e1', selectionBackground: '#334e76',
  blue: '#749efa', green: '#79cf9e', red: '#ff858f', cyan: '#64cbd0',
}
const light: ITheme = {
  background: '#ffffff', foreground: '#242b38', cursor: '#1e293b', selectionBackground: '#c9defb',
  black: '#242b38', brightBlack: '#59677a', white: '#697587', brightWhite: '#465365',
  blue: '#2453bb', green: '#157143', yellow: '#89630a', cyan: '#096b79', red: '#bc243c',
  brightBlue: '#244ed0', brightGreen: '#127449', brightYellow: '#986108', brightCyan: '#076a86',
}
const encoder = new TextEncoder()

/** 每个标签独占一个模拟器和一条连接。隐藏时仍消费输出，销毁时中止票据请求及连接。 */
export function mountTerminal(host: HTMLElement, target: TerminalTarget, status: (value: string) => void) {
  const controller = new AbortController()
  const { signal } = controller
  const terminal = new Terminal({
    cursorBlink: true, scrollback: 5000, disableStdin: true, fontSize: 13, lineHeight: 1.2,
    fontFamily: getComputedStyle(host).getPropertyValue('--font-mono').trim() || 'monospace',
    theme: document.documentElement.classList.contains('dark') ? dark : light,
  })
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  // 终端程序不能通过 OSC 52 直接读写浏览器剪贴板。
  terminal.parser.registerOscHandler(52, () => true)
  terminal.open(host)
  let stream: TerminalConnection | undefined
  let frame = 0
  function resize() {
    if (!host.clientWidth || !host.clientHeight || signal.aborted) return
    const grid = fit.proposeDimensions()
    if (grid) terminal.resize(Math.min(grid.cols, TERMINAL_MAX_COLS), Math.min(grid.rows, TERMINAL_MAX_ROWS))
  }
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(resize)
  })
  observer.observe(host)
  resize()
  const focus = () => { if (!signal.aborted && host.clientWidth) terminal.focus() }
  const copy = async () => {
    const selection = terminal.getSelection()
    if (!selection) return toast.info('请先选择要复制的内容')
    try { await navigator.clipboard.writeText(selection) }
    catch { toast.error('无法访问剪贴板，请使用浏览器复制功能') }
    focus()
  }
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (!signal.aborted && host.clientWidth && !terminal.options.disableStdin && confirmPaste(text)) {
        focus()
        terminal.paste(text)
      }
    } catch { toast.error('无法读取剪贴板，请使用浏览器粘贴功能') }
  }
  // 原生粘贴与工具栏粘贴都在发送前检查多行，避免误执行整段命令。
  const confirmPaste = (value: string) => !/[\r\n]/.test(value) || window.confirm('粘贴内容包含换行，可能立即执行命令。继续粘贴？')
  host.addEventListener('paste', event => {
    if (!confirmPaste(event.clipboardData?.getData('text/plain') ?? '')) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, { capture: true, signal })
  terminal.attachCustomKeyEventHandler(event => {
    const key = event.key.toLowerCase()
    if (event.ctrlKey && event.shiftKey && !event.altKey && (key === 'c' || key === 'v')) {
      if (event.type === 'keydown') {
        event.preventDefault()
        if (key === 'c') void copy()
        else void paste()
      }
      return false
    }
    return true
  })
  const input = (data: Uint8Array) => {
    if (stream && !stream.write(data)) toast.error('终端输入过大或连接繁忙，本次输入未发送')
  }
  terminal.onData(data => input(encoder.encode(data)))
  terminal.onBinary(data => input(Uint8Array.from(data, byte => byte.charCodeAt(0))))
  terminal.onResize(({ cols, rows }) => stream?.resize(cols, rows))
  const finish = (message: string) => {
    if (signal.aborted) return
    terminal.options.disableStdin = true
    status(message)
  }
  void gatewayClient.connectTerminal({ ...target, cols: terminal.cols, rows: terminal.rows }, event => {
    if (signal.aborted) return
    if (event.type === 'output') {
      terminal.write(event.data, () => stream?.acknowledge(event.data.length))
    } else if (event.type === 'ready') {
      terminal.options.disableStdin = false
      stream?.resize(terminal.cols, terminal.rows)
      status('')
    } else if (event.type === 'exit') {
      finish(event.signal ? '已退出 · 信号 ' + event.signal : '已退出 (' + event.code + ')')
    } else finish(event.message)
  }, signal).then(connection => { stream = connection }).catch((error: unknown) => {
    finish(error instanceof Error ? error.message : '无法连接终端')
  })
  return {
    focus, copy, paste,
    clear() { terminal.clear(); focus() },
    theme(isDark: boolean) { terminal.options.theme = isDark ? dark : light },
    dispose() {
      controller.abort()
      observer.disconnect()
      cancelAnimationFrame(frame)
      terminal.dispose()
    },
  }
}

export type TerminalSession = ReturnType<typeof mountTerminal>
