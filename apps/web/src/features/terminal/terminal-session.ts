import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { toast } from 'sonner'
import { TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'
import { startTerminalLink } from './terminal-link.js'
import { trackWorkspaceTerminal, type TerminalStatus, type TerminalTarget } from './workspace.js'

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

/** 同一标签复用模拟器与滚动区。单条连接断开时由同页会话接回原 Shell。 */
export function mountTerminal(
  host: HTMLElement, target: TerminalTarget, status: (value: TerminalStatus) => void,
  onAuthenticationRequired?: () => void | Promise<unknown>,
) {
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
  const link = startTerminalLink({
    client: gatewayClient, target, onAuthenticationRequired,
    grid: () => ({ cols: terminal.cols, rows: terminal.rows }),
    render: (data, onRendered) => terminal.write(data, onRendered),
    // 队列中可能仍有上一 Shell 的尾部输出，先让这些帧渲染，再重置模拟器状态。
    reset: () => terminal.write('', () => { if (!signal.aborted) terminal.reset() }),
    report(value) {
      terminal.options.disableStdin = value.phase !== 'ready'
      status(value)
    },
  })
  const input = (data: Uint8Array) => {
    if (!terminal.options.disableStdin && !link.write(data)) toast.error('终端输入未完整发送，请检查后再试')
  }
  terminal.onData(data => input(encoder.encode(data)))
  terminal.onBinary(data => input(Uint8Array.from(data, byte => byte.charCodeAt(0))))
  terminal.onResize(({ cols, rows }) => link.resize(cols, rows))
  const onVisibility = () => { if (document.visibilityState === 'visible') link.wake() }
  const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) dispose() }
  const untrack = trackWorkspaceTerminal(dispose)
  window.addEventListener('online', link.wake)
  window.addEventListener('pageshow', link.wake)
  window.addEventListener('pagehide', onPageHide)
  document.addEventListener('visibilitychange', onVisibility)

  function dispose() {
    if (signal.aborted) return
    controller.abort()
    untrack()
    window.removeEventListener('online', link.wake)
    window.removeEventListener('pageshow', link.wake)
    window.removeEventListener('pagehide', onPageHide)
    document.removeEventListener('visibilitychange', onVisibility)
    link.dispose()
    observer.disconnect()
    cancelAnimationFrame(frame)
    terminal.dispose()
  }
  return {
    focus, copy, paste, reconnect: link.reconnect, dispose,
    clear() { terminal.clear(); focus() },
    theme(isDark: boolean) { terminal.options.theme = isDark ? dark : light },
  }
}

export type TerminalSession = ReturnType<typeof mountTerminal>
