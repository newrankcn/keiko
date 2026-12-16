import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserCdpCommandError, BrowserCdpContextUnavailableError, BrowserCdpPipe } from '../src/infrastructure/browser/cdp-pipe.js'

function endpoint() {
  const outgoing = new PassThrough()
  const incoming = new PassThrough()
  const sent: unknown[] = []
  outgoing.on('data', (chunk: Buffer) => sent.push(JSON.parse(chunk.subarray(0, -1).toString('utf8'))))
  const pipe = new BrowserCdpPipe(outgoing, incoming)
  return { pipe, incoming, outgoing, sent }
}

const record = (message: unknown) => Buffer.from(JSON.stringify(message) + '\0')
const MAX_WRITE_BYTES = 256 * 1024
const MAX_QUEUED_WRITE_BYTES = 1024 * 1024
const MAX_REPLY_BYTES = 32 * 1024 * 1024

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
    await expect(rejected).rejects.toBeInstanceOf(BrowserCdpCommandError)
    await expect(rejected).rejects.toMatchObject({ message: 'Chrome 拒绝了调试命令', cdpCode: -32000 })
    const next = pipe.send('Browser.getVersion')
    incoming.write(record({ id: 2, result: {} }))
    await expect(next).resolves.toEqual({})
    pipe.close()
  })

  it('仅标记脚本求值遇到的上下文切换，不传递原始错误内容', async () => {
    const { pipe, incoming } = endpoint()
    const message = 'Cannot find default execution context'
    const evaluate = pipe.send('Runtime.evaluate', {}, 'check')
    incoming.write(record({ id: 1, sessionId: 'check', error: { code: -32000, message } }))
    await expect(evaluate).rejects.toBeInstanceOf(BrowserCdpContextUnavailableError)
    await expect(evaluate).rejects.toThrow('Chrome 拒绝了调试命令')
    const navigate = pipe.send('Page.navigate', {}, 'check')
    incoming.write(record({ id: 2, sessionId: 'check', error: { code: -32000, message } }))
    await expect(navigate).rejects.not.toBeInstanceOf(BrowserCdpContextUnavailableError)
    const denied = pipe.send('Runtime.evaluate', {}, 'check')
    incoming.write(record({ id: 3, sessionId: 'check', error: { code: -32000, message: '敏感内容' } }))
    await expect(denied).rejects.not.toBeInstanceOf(BrowserCdpContextUnavailableError)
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

  it('accepts a UTF-8 command exactly at the body limit without counting the delimiter', async () => {
    const { pipe, incoming, sent } = endpoint()
    try {
      const empty = { id: 1, method: 'Input.insertText', params: { text: '' }, sessionId: 'page-1' }
      const bytes = MAX_WRITE_BYTES - record(empty).length + 1
      const text = '中'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3)
      const command = { ...empty, params: { text } }
      expect(record(command).length - 1).toBe(MAX_WRITE_BYTES)
      const pending = pipe.send(command.method, command.params, command.sessionId)
      expect(sent).toEqual([command])
      incoming.write(record({ id: 1, sessionId: 'page-1', result: {} }))
      await expect(pending).resolves.toEqual({})
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
    }
  })

  it('rejects a command one byte over the body limit without closing the pipe', async () => {
    const { pipe, incoming, sent } = endpoint()
    try {
      const empty = { id: 1, method: 'Input.insertText', params: { text: '' }, sessionId: 'page-1' }
      const params = { text: 'x'.repeat(MAX_WRITE_BYTES - record(empty).length + 2) }
      expect(record({ ...empty, params }).length - 1).toBe(MAX_WRITE_BYTES + 1)
      await expect(pipe.send(empty.method, params, empty.sessionId)).rejects.toThrow('超出大小上限')
      expect(sent).toEqual([])
      const alive = pipe.send('Browser.getVersion')
      incoming.write(record({ id: 2, result: {} }))
      await expect(alive).resolves.toEqual({})
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
    }
  })

  it('uses an independent write queue limit and accepts commands after the queue drains', async () => {
    const writeCallbacks: Array<() => void> = []
    const outgoing = new Writable({
      write(_chunk, _encoding, callback) { writeCallbacks.push(callback) },
    })
    const incoming = new PassThrough()
    const pipe = new BrowserCdpPipe(outgoing, incoming)
    const pending: Promise<unknown>[] = []
    try {
      const empty = { id: 1, method: 'Input.insertText', params: { text: '' }, sessionId: 'page-1' }
      // 每条记录含 NUL 恰为单条正文上限，以便验证独立的待写字节预算。
      const params = { text: 'x'.repeat(MAX_WRITE_BYTES - record(empty).length) }
      const count = MAX_QUEUED_WRITE_BYTES / MAX_WRITE_BYTES
      for (let index = 0; index < count; index++) {
        pending.push(pipe.send(empty.method, params, empty.sessionId))
      }
      expect(outgoing.writableLength).toBe(MAX_QUEUED_WRITE_BYTES)
      await expect(pipe.send('Browser.getVersion')).rejects.toThrow('积压或超出大小上限')
      expect(pipe.signal.aborted).toBe(false)

      for (let index = 0; index < count; index++) {
        expect(writeCallbacks).toHaveLength(1)
        writeCallbacks.shift()!()
        incoming.write(record({ id: index + 1, sessionId: 'page-1', result: {} }))
      }
      await expect(Promise.all(pending)).resolves.toEqual(Array.from({ length: count }, () => ({})))
      expect(outgoing.writableLength).toBe(0)

      const alive = pipe.send('Browser.getVersion')
      pending.push(alive)
      expect(writeCallbacks).toHaveLength(1)
      writeCallbacks.shift()!()
      incoming.write(record({ id: count + 2, result: {} }))
      await expect(alive).resolves.toEqual({})
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
      await Promise.allSettled(pending)
    }
  })

  it('accepts a reply exactly at the body limit', async () => {
    const { pipe, incoming } = endpoint()
    try {
      const text = 'x'.repeat(MAX_REPLY_BYTES - record({ id: 1, result: { text: '' } }).length + 1)
      const reply = record({ id: 1, result: { text } })
      expect(reply.length - 1).toBe(MAX_REPLY_BYTES)
      const pending = pipe.send('Browser.getVersion')
      incoming.write(reply)
      await expect(pending).resolves.toEqual({ text })
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
    }
  })

  it.each([false, true])('drops an oversized event and continues dispatching with split chunks set to %s', async (split) => {
    const { pipe, incoming, outgoing } = endpoint()
    const listener = vi.fn()
    pipe.subscribe(listener)
    try {
      const pending = pipe.send('Browser.getVersion')
      // 将路由字段放在正文之后，正文包含可伪装路由字段的转义字符串。
      const oversized = record({
        params: { value: 'x'.repeat(MAX_REPLY_BYTES) + '\\",}{"id":999,"method":"fake"}' },
        method: 'Page.frameNavigated',
        sessionId: 'page-中文',
      })
      if (split) {
        const escapeSplit = oversized.indexOf('\\\\') + 1
        incoming.write(oversized.subarray(0, 1024))
        incoming.write(oversized.subarray(1024, escapeSplit))
        expect(pipe.signal.aborted).toBe(false)
        incoming.write(oversized.subarray(escapeSplit, -1))
        expect(listener).not.toHaveBeenCalled()
        incoming.write(Buffer.from([0]))
      } else {
        incoming.write(Buffer.concat([oversized, oversized]))
      }
      incoming.write(Buffer.concat([
        record({ method: 'Page.frameStoppedLoading', sessionId: 'page-中文', params: { frameId: 'main' } }),
        record({ id: 1, result: { product: 'Chrome' } }),
      ]))
      await expect(pending).resolves.toEqual({ product: 'Chrome' })
      expect(listener).toHaveBeenCalledOnce()
      expect(listener).toHaveBeenCalledWith({
        method: 'Page.frameStoppedLoading', sessionId: 'page-中文', params: { frameId: 'main' },
      })
      expect(pipe.signal.aborted).toBe(false)
      expect(incoming.destroyed).toBe(false)
      expect(outgoing.destroyed).toBe(false)
      expect(pipe.failureDetail).toBeUndefined()
    } finally {
      pipe.close()
    }
  })

  it('rejects only the oversized page reply and handles other replies in the same chunk', async () => {
    vi.useFakeTimers()
    const { pipe, incoming, outgoing } = endpoint()
    try {
      const oversized = expect(pipe.send('Page.getFrameTree', undefined, 'page-1')).rejects.toThrow('响应超出大小上限')
      const browser = pipe.send('Browser.getVersion')
      const otherPage = pipe.send('Page.enable', undefined, 'page-2')
      incoming.write(Buffer.concat([
        record({ result: { text: 'x'.repeat(MAX_REPLY_BYTES) }, sessionId: 'page-1', id: 1 }),
        record({ id: 3, sessionId: 'page-2', result: {} }),
        record({ id: 2, result: { product: 'Chrome' } }),
      ]))
      await oversized
      await expect(browser).resolves.toEqual({ product: 'Chrome' })
      await expect(otherPage).resolves.toEqual({})
      await vi.advanceTimersByTimeAsync(8_000)
      expect(pipe.signal.aborted).toBe(false)
      expect(outgoing.destroyed).toBe(false)

      const next = pipe.send('Browser.getVersion')
      incoming.write(record({ id: 4, result: {} }))
      await expect(next).resolves.toEqual({})
    } finally {
      pipe.close()
    }
  })

  it('rejects an oversized browser reply without closing the pipe', async () => {
    vi.useFakeTimers()
    const { pipe, incoming } = endpoint()
    try {
      const oversized = expect(pipe.send('Target.getTargets')).rejects.toThrow('响应超出大小上限')
      const reply = record({ result: { targetInfos: [{ url: 'x'.repeat(MAX_REPLY_BYTES) }] }, id: 1 })
      incoming.write(reply.subarray(0, MAX_REPLY_BYTES))
      incoming.write(reply.subarray(MAX_REPLY_BYTES, -1))
      expect(pipe.signal.aborted).toBe(false)
      incoming.write(Buffer.concat([Buffer.from([0]), record({ method: 'Target.targetDestroyed', params: { targetId: 'old' } })]))
      await oversized
      await vi.advanceTimersByTimeAsync(8_000)
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
    }
  })

  it.each([undefined, 'page-1'])('rejects an oversized error with sessionId set to %s without exposing its body', async (sessionId) => {
    const { pipe, incoming } = endpoint()
    try {
      const oversized = expect(pipe.send('Page.enable', undefined, 'page-1')).rejects.toThrow(new Error('Chrome 调试命令响应超出大小上限'))
      const alive = pipe.send('Browser.getVersion')
      incoming.write(Buffer.concat([
        record({ error: { code: -32001, message: '私密内容' + 'x'.repeat(MAX_REPLY_BYTES) }, id: 1, sessionId }),
        record({ id: 2, result: {} }),
      ]))
      await oversized
      await expect(alive).resolves.toEqual({})
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
    }
  })

  it.each([false, true])('absorbs an oversized late reply with soft timeout set to %s', async (softTimeout) => {
    vi.useFakeTimers()
    const { pipe, incoming, sent } = endpoint()
    try {
      const late = expect(pipe.send('Page.getFrameTree', undefined, 'page-1', { timeoutMs: 500, softTimeout })).rejects.toThrow('命令超时')
      await vi.advanceTimersByTimeAsync(500)
      await late
      if (!softTimeout) {
        const probe = sent.at(-1) as { id: number }
        incoming.write(record({ id: probe.id, result: { product: 'Chrome' } }))
      }
      const alive = pipe.send('Browser.getVersion')
      const next = sent.at(-1) as { id: number }
      const body = 'x'.repeat(MAX_REPLY_BYTES)
      incoming.write(Buffer.concat([
        record(softTimeout
          ? { id: 1, error: { code: -32001, message: body } }
          : { id: 1, sessionId: 'page-1', result: { frameTree: { text: body } } }),
        record({ id: next.id, result: {} }),
      ]))
      await expect(alive).resolves.toEqual({})
      expect(pipe.signal.aborted).toBe(false)
    } finally {
      pipe.close()
    }
  })

  it.each([
    { id: 1, sessionId: 'wrong', stage: 'invalid-reply' },
    { id: 999, sessionId: 'page-1', stage: 'unknown-command-id' },
    { id: 1, sessionId: 'x'.repeat(16 * 1024), stage: 'invalid-message' },
  ])('closes the pipe on invalid oversized routing with $stage', async ({ id, sessionId, stage }) => {
    const { pipe, incoming, outgoing } = endpoint()
    const pending = expect(pipe.send('Page.enable', undefined, 'page-1')).rejects.toThrow('管道消息无效')
    incoming.write(record({ result: { text: 'x'.repeat(MAX_REPLY_BYTES) }, sessionId, id }))
    await pending
    expect(pipe.failureDetail).toEqual({ stage })
    expect(incoming.destroyed).toBe(true)
    expect(outgoing.destroyed).toBe(true)
  })

  it('closes both pipe ends on a reply for the wrong target or an oversized record without a valid envelope', async () => {
    for (const data of [record({ id: 1, sessionId: 'wrong', result: {} }), Buffer.alloc(MAX_REPLY_BYTES + 1)]) {
      // 用非 NUL 字节检查没有有效信封的超长记录。
      if (data.length > MAX_REPLY_BYTES) data.fill(0x61)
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
