import { Buffer } from 'node:buffer'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { expect, it, vi } from 'vitest'
import { WEB_BUILD_TARGET } from '../build-target.js'

it('生产压缩后的 xterm.js 能响应 Vim 的终端模式查询并继续解析输出', async () => {
  // 只在内存打包真实的浏览器入口，沿用 Web 生产构建目标与默认压缩方式。
  const entry = '\0terminal-mode-query'
  const result = await build({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    logLevel: 'silent',
    plugins: [{
      name: 'terminal-mode-query-test',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? "export { Terminal } from '@xterm/xterm'" : null,
    }],
    build: { target: WEB_BUILD_TARGET, write: false, rollupOptions: { input: entry, preserveEntrySignatures: 'strict' } },
  })
  const chunk = !Array.isArray(result) && 'output' in result ? result.output[0] : undefined
  if (chunk?.type !== 'chunk') throw new Error('未生成 xterm.js 入口分块')

  const url = `data:text/javascript;base64,${Buffer.from(chunk.code).toString('base64')}`
  const { Terminal } = await import(url) as Pick<typeof import('@xterm/xterm'), 'Terminal'>
  const terminal = new Terminal({ cursorBlink: true })
  const replies: string[] = []
  vi.useFakeTimers()
  try {
    terminal.onData(reply => replies.push(reply))
    // 查询光标闪烁、同步输出及 ANSI 插入模式；后面的普通文本也应被处理。
    terminal.write('\x1b[?12$p\x1b[?2026$p\x1b[4$pprompt')
    vi.runAllTimers()
    expect(replies).toEqual(['\x1b[?12;1$y', '\x1b[?2026;2$y', '\x1b[4;2$y'])
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('prompt')
  } finally {
    terminal.dispose()
    vi.useRealTimers()
  }
})
