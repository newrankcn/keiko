import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserCdpPipe } from '../src/infrastructure/browser/cdp-pipe.js'

function endpoint() {
  const outgoing = new PassThrough()
  const incoming = new PassThrough()
  const sent: unknown[] = []
  outgoing.on('data', (chunk: Buffer) => sent.push(JSON.parse(chunk.subarray(0, -1).toString('utf8'))))
  const pipe = new BrowserCdpPipe(outgoing, incoming)
  return { pipe, incoming, outgoing, sent }
}

const record = (message: unknown) => Buffer.from(JSON.stringify(message) + '\0')

afterEach(() => { vi.useRealTimers() })

describe('BrowserCdpPipe', () => {
  it('handles split UTF-8, multiple messages per chunk and out-of-order replies', async () => {
    const { pipe, incoming, sent } = endpoint()
    const event = vi.fn()
    pipe.subscribe(event)
    const browser = pipe.send('Browser.getVersion')
    const page = pipe.send('Page.enable', undefined, 'page-1')
    expect(sent).toEqual([
      { id: 1, method: 'Browser.getVersion' },
      { id: 2, method: 'Page.enable', sessionId: 'page-1' },
    ])
    const frame = record({ method: 'Page.javascriptDialogOpening', sessionId: 'page-1', params: { message: '中文' } })
    const split = frame.indexOf('中文') + 1
    incoming.write(frame.subarray(0, split))
    expect(event).not.toHaveBeenCalled()
    incoming.write(Buffer.concat([frame.subarray(split), record({ id: 2, sessionId: 'page-1', result: {} }), record({ id: 1, result: { product: 'Chrome' } })]))
    await expect(page).resolves.toEqual({})
    await expect(browser).resolves.toEqual({ product: 'Chrome' })
    expect(event).toHaveBeenCalledWith({ method: 'Page.javascriptDialogOpening', sessionId: 'page-1', params: { message: '中文' } })
    pipe.close()
  })

  it('rejects browser error details without exposing incoming data or blocking other commands', async () => {
    const { pipe, incoming } = endpoint()
    const rejected = pipe.send('Input.insertText', { text: '敏感内容' }, 'page-1')
    incoming.write(record({ id: 1, sessionId: 'page-1', error: { code: -32000, message: '敏感内容' } }))
    await expect(rejected).rejects.toThrow('Chrome 拒绝了调试命令')
    const next = pipe.send('Browser.getVersion')
    incoming.write(record({ id: 2, result: {} }))
    await expect(next).resolves.toEqual({})
    pipe.close()
  })

  it('rejects a detached-session -32001 error without sessionId while keeping the pipe alive', async () => {
    const { pipe, incoming } = endpoint()
    const stale = pipe.send('Page.getNavigationHistory', undefined, 'detached-session')
    incoming.write(record({ id: 1, error: { code: -32001, message: 'Session with given id not found.' } }))
    await expect(stale).rejects.toThrow('Chrome 拒绝了调试命令')
    const alive = pipe.send('Browser.getVersion')
    incoming.write(record({ id: 2, result: { product: 'Chrome/158.0.0.0' } }))
    await expect(alive).resolves.toEqual({ product: 'Chrome/158.0.0.0' })
    pipe.close()
  })

  it('closes both pipe ends on a reply for the wrong target or a record above the bound', async () => {
    for (const data of [record({ id: 1, sessionId: 'wrong', result: {} }), Buffer.alloc(8 * 1024 * 1024 + 1)]) {
      // 用非 NUL 字节检查没有分隔符的超长记录。
      if (data.length > 8 * 1024 * 1024) data.fill(0x61)
      const { pipe, incoming, outgoing } = endpoint()
      const pending = pipe.send('Page.enable', undefined, 'page-1')
      incoming.write(data)
      await expect(pending).rejects.toThrow('管道消息无效')
      expect(incoming.destroyed).toBe(true)
      expect(outgoing.destroyed).toBe(true)
    }
  })

  it('suspends only the triggering page command while waiting for a human dialog response', async () => {
    vi.useFakeTimers()
    const { pipe, incoming, sent } = endpoint()
    const click = pipe.send('Input.dispatchMouseEvent', { type: 'mouseReleased' }, 'page-1')
    incoming.write(record({ method: 'Page.javascriptDialogOpening', sessionId: 'page-1', params: { type: 'prompt' } }))
    await vi.advanceTimersByTimeAsync(9_000)

    const response = pipe.send('Page.handleJavaScriptDialog', { accept: true, promptText: '确认' }, 'page-1')
    expect(sent.at(-1)).toMatchObject({ id: 2, method: 'Page.handleJavaScriptDialog', sessionId: 'page-1' })
    incoming.write(Buffer.concat([
      record({ method: 'Page.javascriptDialogClosed', sessionId: 'page-1' }),
      record({ id: 2, sessionId: 'page-1', result: {} }),
      record({ id: 1, sessionId: 'page-1', result: {} }),
    ]))
    await expect(Promise.all([click, response])).resolves.toEqual([{}, {}])
    pipe.close()
  })

  it('resumes input timeout on target detachment and never pauses unrelated commands', async () => {
    vi.useFakeTimers()
    for (const detach of [true, false]) {
      const { pipe, incoming } = endpoint()
      const click = expect(pipe.send('Input.dispatchMouseEvent', {}, 'page-1')).rejects.toThrow('命令超时')
      incoming.write(record({ method: 'Page.javascriptDialogOpening', sessionId: 'page-1' }))
      const unrelated = detach ? undefined : expect(pipe.send('Browser.getVersion')).rejects.toThrow('命令超时')
      if (detach) {
        incoming.write(record({ method: 'Target.detachedFromTarget', params: { sessionId: 'page-1' } }))
      }
      await vi.advanceTimersByTimeAsync(8_000)
      await Promise.all([click, unrelated])
    }
  })

  it('cancels a dialog that opens during handover and waits for the original input result', async () => {
    const { pipe, incoming, sent } = endpoint()
    const click = pipe.send('Input.dispatchMouseEvent', {}, 'page-1')
    const settled = vi.fn()
    const release = pipe.settlePageInput(click.then(() => undefined)).then(settled)
    incoming.write(record({ method: 'Page.javascriptDialogOpening', sessionId: 'page-1' }))
    expect(sent.at(-1)).toEqual({ id: 2, method: 'Page.handleJavaScriptDialog', params: { accept: false }, sessionId: 'page-1' })
    incoming.write(Buffer.concat([
      record({ method: 'Page.javascriptDialogClosed', sessionId: 'page-1' }),
      record({ id: 2, sessionId: 'page-1', result: {} }),
    ]))
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    incoming.write(record({ id: 1, sessionId: 'page-1', result: {} }))
    await release
    expect(settled).toHaveBeenCalledOnce()
    pipe.close()
  })

  it('fails closed on timeouts and EOF so unresolved commands cannot share a replacement session', async () => {
    vi.useFakeTimers()
    const { pipe, outgoing } = endpoint()
    const timedOut = expect(pipe.send('Browser.getVersion')).rejects.toThrow('命令超时')
    await vi.advanceTimersByTimeAsync(8_000)
    await timedOut
    expect(pipe.failureDetail).toMatchObject({ stage: 'command-timeout', method: 'Browser.getVersion', timeoutMs: 8_000 })
    await expect(pipe.send('Browser.getVersion')).rejects.toThrow('命令超时')
    expect(outgoing.destroyed).toBe(true)

    const replacement = endpoint()
    const pending = expect(replacement.pipe.send('Browser.getVersion')).rejects.toThrow('管道已关闭')
    replacement.incoming.end()
    await pending
    expect(replacement.pipe.failureDetail).toMatchObject({ stage: 'stream-end', stream: 'read' })
  })

  it('keeps the pipe alive on soft timeouts, absorbs late replies and caps backlogged probes without blocking normal commands', async () => {
    vi.useFakeTimers()
    const { pipe, incoming } = endpoint()
    try {
      const slowProbe = expect(
        pipe.send('Runtime.evaluate', { expression: '1' }, 'page-1', { timeoutMs: 1_000, softTimeout: true }),
      ).rejects.toThrow('旁路调试命令超时')
      await vi.advanceTimersByTimeAsync(1_000)
      await slowProbe
      expect(pipe.signal.aborted).toBe(false)

      // 迟到响应与已解绑会话的 -32001 错误均应被静默吸收，不熔断管道。
      const detachedProbe = expect(
        pipe.send('Runtime.evaluate', { expression: '2' }, 'page-2', { timeoutMs: 1_000, softTimeout: true }),
      ).rejects.toThrow('旁路调试命令超时')
      await vi.advanceTimersByTimeAsync(1_000)
      await detachedProbe
      incoming.write(Buffer.concat([
        record({ id: 1, sessionId: 'page-1', result: { result: { value: 'pointer' } } }),
        record({ id: 2, error: { code: -32001, message: 'Session with given id not found.' } }),
      ]))
      expect(pipe.signal.aborted).toBe(false)

      // 同一页面连续 4 次旁路探测未回复后拒绝继续堆积，但正常控制命令仍可正常发送。
      const backlogged: Promise<void>[] = []
      for (let i = 0; i < 4; i++) {
        backlogged.push(expect(
          pipe.send('Runtime.evaluate', { expression: String(i) }, 'page-1', { timeoutMs: 500, softTimeout: true }),
        ).rejects.toThrow('旁路调试命令超时'))
      }
      await vi.advanceTimersByTimeAsync(500)
      await Promise.all(backlogged)
      await expect(
        pipe.send('Runtime.evaluate', { expression: 'overflow' }, 'page-1', { timeoutMs: 500, softTimeout: true }),
      ).rejects.toThrow('旁路调试命令积压')

      const normal = pipe.send('Browser.getVersion')
      incoming.write(record({ id: 7, result: { product: 'Chrome/159.0.8154.59' } }))
      await expect(normal).resolves.toEqual({ product: 'Chrome/159.0.8154.59' })
    } finally {
      pipe.close()
    }
  })

  it('probes browser health on session command timeout, keeps the pipe alive when healthy and absorbs late replies', async () => {
    vi.useFakeTimers()
    const { pipe, incoming, sent } = endpoint()
    try {
      const stalledEnable = expect(pipe.send('Page.enable', undefined, 'page-busy')).rejects.toThrow('页面调试命令超时')
      const stalledInput = expect(pipe.send('Input.dispatchMouseEvent', { type: 'mouseWheel' }, 'page-busy')).rejects.toThrow('页面调试命令超时')

      await vi.advanceTimersByTimeAsync(8_000)
      await Promise.all([stalledEnable, stalledInput])

      // 并发多个页面级命令同时超时时，应去重只发一条 Browser.getVersion 探活。
      const probes = sent.filter((item): item is { id: number; method: string } =>
        typeof item === 'object' && item !== null && (item as { method?: unknown }).method === 'Browser.getVersion')
      expect(probes).toHaveLength(1)

      incoming.write(record({ id: probes[0]!.id, result: { product: 'Chrome/159.0.8154.59' } }))
      await vi.advanceTimersByTimeAsync(3_000)
      expect(pipe.signal.aborted).toBe(false)

      // 原卡顿命令的迟到响应与解绑 -32001 均被静默吸收，不熔断管道。
      incoming.write(Buffer.concat([
        record({ id: 1, sessionId: 'page-busy', result: {} }),
        record({ id: 2, error: { code: -32001, message: 'Session with given id not found.' } }),
      ]))
      expect(pipe.signal.aborted).toBe(false)

      const next = pipe.send('Target.getTargets')
      const nextCommand = sent.at(-1) as { id: number }
      incoming.write(record({ id: nextCommand.id, result: { targetInfos: [] } }))
      await expect(next).resolves.toEqual({ targetInfos: [] })
    } finally {
      pipe.close()
    }
  })

  it('aborts the pipe with probe context when browser health probe also times out after a session command timeout', async () => {
    vi.useFakeTimers()
    const { pipe, outgoing } = endpoint()
    try {
      const stalled = expect(pipe.send('Page.enable', undefined, 'page-hung', { timeoutMs: 15_000 })).rejects.toThrow('页面调试命令超时')
      await vi.advanceTimersByTimeAsync(15_000)
      await stalled
      expect(pipe.signal.aborted).toBe(false)

      // 浏览器进程同样无响应时，3 秒探活超时触发熔断并保留触发命令与探活诊断。
      await vi.advanceTimersByTimeAsync(3_000)
      expect(pipe.signal.aborted).toBe(true)
      expect(outgoing.destroyed).toBe(true)
      expect(pipe.failureDetail).toMatchObject({
        stage: 'command-timeout',
        method: 'Page.enable',
        timeoutMs: 15_000,
        probeMethod: 'Browser.getVersion',
        probeTimeoutMs: 3_000,
      })
    } finally {
      pipe.close()
    }
  })

  it('caps expired commands per stuck session without blocking browser-level commands and prunes detached entries after grace', async () => {
    vi.useFakeTimers()
    const { pipe, incoming, sent } = endpoint()
    try {
      const timedOut: Promise<void>[] = []
      for (let i = 0; i < 16; i++) {
        timedOut.push(expect(
          pipe.send('Input.dispatchMouseEvent', { type: 'mouseMoved' }, 'page-stuck', { timeoutMs: 500 }),
        ).rejects.toThrow('页面调试命令超时'))
      }
      await vi.advanceTimersByTimeAsync(500)
      await Promise.all(timedOut)

      const probe = sent.at(-1) as { id: number; method: string }
      expect(probe.method).toBe('Browser.getVersion')
      incoming.write(record({ id: probe.id, result: { product: 'Chrome/159.0.8154.59' } }))
      await Promise.resolve()

      // 卡死会话达到积压上限后拒绝新页面命令，但不阻断 Browser 级命令或其他健康会话。
      await expect(pipe.send('Page.reload', {}, 'page-stuck')).rejects.toThrow('页面调试命令积压')
      const closeTarget = pipe.send('Target.closeTarget', { targetId: 'stuck' })
      const closeCmd = sent.at(-1) as { id: number }
      incoming.write(record({ id: closeCmd.id, result: { success: true } }))
      await expect(closeTarget).resolves.toEqual({ success: true })

      // 收到解绑事件并经过宽限期后，陈旧超时记录可被清理回收。
      incoming.write(record({ method: 'Target.detachedFromTarget', params: { sessionId: 'page-stuck' } }))
      await vi.advanceTimersByTimeAsync(30_000)
      const afterPrune = pipe.send('Page.enable', undefined, 'page-stuck')
      const enableCmd = sent.at(-1) as { id: number }
      incoming.write(record({ id: enableCmd.id, sessionId: 'page-stuck', result: {} }))
      await expect(afterPrune).resolves.toEqual({})
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
    }
  })
})
