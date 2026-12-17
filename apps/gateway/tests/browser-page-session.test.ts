import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserCursorImage, BrowserStreamServerMessage, BrowserViewport } from '@keiko/protocol/gateway'
import { BrowserPageSession } from '../src/infrastructure/browser/page-session.js'
import type {
  BrowserMedia, MediaControlEventCallbacks, MediaViewerCallbacks,
} from '../src/infrastructure/browser/selkies-stream.js'

const origin = 'https://keiko.example'
const operator = { userId: 'operator', label: '操作员', authenticationId: 'session', permits: () => true }
const viewerActor = { userId: 'viewer', label: '观看者', authenticationId: 'session-v', permits: (mode: 'view' | 'control') => mode === 'view' }

function createSessionFixture(initialViewport: BrowserViewport = { width: 1280, height: 800 }) {
  let viewport = { ...initialViewport }
  const sentInputs: string[] = []
  let controlCallbacks: MediaControlEventCallbacks | undefined
  let videoCallbacks: MediaViewerCallbacks | undefined
  const resize = vi.fn(async (next: BrowserViewport) => {
    viewport = { ...next }
    return viewport
  })
  const media: BrowserMedia = {
    start: vi.fn(async () => ({ runtimeDir: '/tmp/keiko-ws', waylandDisplay: 'wayland-0', ...viewport })),
    attachViewer: vi.fn(callbacks => {
      videoCallbacks = callbacks
      return { ackFrame: vi.fn(), close: vi.fn() }
    }),
    setControlEventCallbacks: vi.fn(callbacks => {
      controlCallbacks = callbacks
    }),
    sendInput: vi.fn(async commands => {
      sentInputs.push(...commands)
    }),
    resize,
    close: vi.fn(async () => undefined),
  }
  const logs: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
  const onChange = vi.fn()
  const onActivity = vi.fn()
  const session = new BrowserPageSession(onChange, {
    viewport: initialViewport,
    onActivity,
    logger: { log: (level, component, message, extra) => logs.push({ level, component, message, extra }) },
  })
  session.bindMedia(media)

  const connectWriter = async (clientId = 'workbench', force = false) => {
    const { leaseEpoch } = await session.access.takeover(operator, { clientId, force })
    const { ticket } = session.access.issue(operator, { purpose: 'stream', mode: 'control', clientId, leaseEpoch }, origin)
    const handle = session.access.connect(ticket, origin, () => undefined)
    const events: BrowserStreamServerMessage[] = []
    const unregister = session.registerControlEvents(handle.id, message => events.push(message))
    return { handle, leaseEpoch, events, unregister }
  }

  return {
    session, media, sentInputs, resize, onChange, onActivity, logs, connectWriter,
    emitCursor: (cursor: BrowserCursorImage) => controlCallbacks?.onCursor?.(cursor),
    emitClipboard: (text: string) => controlCallbacks?.onClipboard?.(text),
    emitFrame: (frameId = 1) => videoCallbacks?.onFrame({
      keyFrame: true, frameId, width: viewport.width, height: viewport.height, stripeY: 0,
      payload: Buffer.from([0, 0, 0, 1, 0x67]),
    }),
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('BrowserPageSession（原生 Wayland 模式）', () => {
  it('启动后开放画面与视口代际，转发键鼠、IME、纯文本剪贴板并仅向活跃控制者推送光标与剪贴板', async () => {
    const { session, sentInputs, connectWriter, emitCursor, emitClipboard, emitFrame } = createSessionFixture()
    await session.start()
    expect(session.page).toEqual({ epoch: 1, viewport: { width: 1280, height: 800 } })

    const packets: Buffer[] = []
    const viewerStream = session.attachVideoStream({
      onVideoFrame: packet => packets.push(packet),
      onClose: vi.fn(),
    })
    emitFrame(7)
    expect(packets).toHaveLength(1)
    expect(packets[0]!.readUInt32BE(4)).toBe(1)

    // 仅只读观看者存在时，光标与剪贴板下行绝不泄漏给任何只读端。
    const viewTicket = session.access.issue(viewerActor, { purpose: 'stream', mode: 'view', clientId: 'read-only' }, origin)
    const viewHandle = session.access.connect(viewTicket.ticket, origin, () => undefined)
    const viewEvents: BrowserStreamServerMessage[] = []
    session.registerControlEvents(viewHandle.id, message => viewEvents.push(message))

    const cursor: BrowserCursorImage = { pngBase64: 'iVBORw0KGgo=', width: 24, height: 24, hotX: 4, hotY: 2, handle: 11 }
    emitCursor(cursor)
    emitClipboard('未授权时不得下发')
    expect(viewEvents).toEqual([])

    // 活跃控制者接入后立即收到缓存的最新光标，并独占接收后续剪贴板纯文本。
    const writer = await connectWriter()
    expect(writer.events).toEqual([{ type: 'cursor', cursor }])
    emitClipboard('远端复制的纯文本')
    expect(writer.events.at(-1)).toEqual({ type: 'clipboard', text: '远端复制的纯文本' })
    expect(viewEvents).toEqual([])

    // 派发点击、滚轮、按键、中文 IME 提交与剪贴板写入。
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'down', x: 50, y: 60, button: 'left', buttons: 1, modifiers: 0 },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'text', text: '你好世界' },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'clipboard-write', text: '粘贴内容' },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'copy' },
    })
    expect(sentInputs).toEqual(expect.arrayContaining([
      'm,50,60,1,0,1',
      'co,end,你好世界',
      `cw,${Buffer.from('粘贴内容', 'utf8').toString('base64')}`,
      'REQUEST_CLIPBOARD',
    ]))

    // 控制连接注销时自动松开残留按键/鼠标状态。
    writer.unregister()
    expect(sentInputs).toContain('m,50,60,0,0,2')

    viewerStream.close()
    await session.close()
  })

  it('一次选词的退格和写入同批投递，过期视口的替换整批拒绝', async () => {
    const { session, media, connectWriter } = createSessionFixture()
    await session.start()
    const { handle } = await connectWriter()
    const action = { kind: 'text', text: '我', deleteBefore: 2 } as const
    await session.control(handle.id, { pageEpoch: 1, action })
    expect(media.sendInput).toHaveBeenCalledExactlyOnceWith(['kd,65288', 'ku,65288', 'kd,65288', 'ku,65288', 'co,end,我'])

    const resize = session.control(handle.id, { pageEpoch: 1, action: { kind: 'resize', width: 960, height: 720 } })
    const stale = session.control(handle.id, { pageEpoch: 1, action })
    await Promise.all([resize, expect(stale).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })])
    expect(media.sendInput).toHaveBeenCalledOnce()
    await session.close()
  })

  it('周期性为按住的按键发送 kh 心跳，在连续滚轮静默后补发 sfe，并在动态 resize 后推进 pageEpoch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { session, sentInputs, resize, connectWriter } = createSessionFixture()
    await session.start()
    const writer = await connectWriter()

    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'key', phase: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 },
    })
    vi.advanceTimersByTime(100)
    expect(sentInputs).toContain('kh,97')

    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'key', phase: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 },
    })
    const countAfterUp = sentInputs.length
    vi.advanceTimersByTime(250)
    expect(sentInputs.length).toBe(countAfterUp)

    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'wheel', x: 100, y: 120, deltaX: 0, deltaY: 60, modifiers: 0 },
    })
    expect(sentInputs.at(-1)).toBe('sf,0.00,60.00')
    vi.advanceTimersByTime(120)
    expect(sentInputs.at(-1)).toBe('sfe')

    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'resize', width: 960, height: 720 },
    })
    expect(resize).toHaveBeenCalledWith({ width: 960, height: 720 })
    expect(session.page).toEqual({ epoch: 2, viewport: { width: 960, height: 720 } })

    // 旧代际的鼠标点击应立即被拒绝。
    await expect(session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'down', x: 10, y: 10, button: 'left', buttons: 1, modifiers: 0 },
    })).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })

    await session.close()
  })

  it('在合并连续拖动与滚轮时保持坐标顺序与位移累加', async () => {
    const { session, sentInputs, connectWriter } = createSessionFixture()
    await session.start()
    const writer = await connectWriter()

    let releaseFirst!: () => void
    const blocked = new Promise<void>(resolve => { releaseFirst = resolve })
    const first = session.access.dispatch(writer.handle.id, () => blocked)
    await Promise.resolve()

    const w1 = session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'wheel', x: 10, y: 20, deltaX: 5, deltaY: 30, modifiers: 0 },
    })
    const w2 = session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'wheel', x: 12, y: 24, deltaX: 10, deltaY: 45, modifiers: 0 },
    })
    const m1 = session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'move', x: 30, y: 40, buttons: 1, modifiers: 0 },
    })
    const m2 = session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'move', x: 50, y: 60, buttons: 1, modifiers: 0 },
    })

    releaseFirst()
    await Promise.all([first, w1, w2, m1, m2])
    expect(sentInputs).toContain('sf,15.00,75.00')
    expect(sentInputs.some(cmd => cmd.startsWith('m,30,40,1,0,'))).toBe(true)
    expect(sentInputs.some(cmd => cmd.startsWith('m,50,60,1,0,'))).toBe(true)

    await session.close()
  })

  it('媒体输入投递失败时记录脱敏告警日志并抛出 BROWSER_PROCESS_FAILED', async () => {
    const { session, media, logs, connectWriter } = createSessionFixture()
    await session.start()
    const writer = await connectWriter()

    vi.mocked(media.sendInput).mockRejectedValueOnce(new Error('Selkies controller connection timed out'))
    await expect(session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'text', text: '敏感输入内容' },
    })).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    expect(logs).toContainEqual(expect.objectContaining({
      level: 'warn',
      component: 'ManagedBrowser',
      message: '投递托管浏览器输入指令失败',
      extra: { commandCount: 1, error: 'Selkies controller connection timed out' },
    }))

    await session.close()
  })

  it('仅在有效操作与新授予控制租约时上报活跃，忽略纯悬停移动、幂等接管、释放、同尺寸缩放与无效输入', async () => {
    const { session, onActivity, connectWriter } = createSessionFixture()
    await session.start()
    expect(onActivity).not.toHaveBeenCalled()

    // 新取得租约计入一次活跃；同一客户端幂等重复接管不计入活跃。
    const writer = await connectWriter('tab-1')
    expect(onActivity).toHaveBeenCalledTimes(1)
    await session.access.takeover(operator, { clientId: 'tab-1' })
    expect(onActivity).toHaveBeenCalledTimes(1)

    // 纯鼠标悬停移动（buttons: 0）与无变化 resize 不计入活跃。
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'move', x: 100, y: 120, buttons: 0, modifiers: 0 },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'resize', width: 1280, height: 800 },
    })
    expect(onActivity).toHaveBeenCalledTimes(1)

    // 过期 pageEpoch 输入被拒绝，不计入活跃。
    await expect(session.control(writer.handle.id, {
      pageEpoch: 99,
      action: { kind: 'pointer', phase: 'down', x: 10, y: 10, button: 'left', buttons: 1, modifiers: 0 },
    })).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
    expect(onActivity).toHaveBeenCalledTimes(1)

    // 点击、拖动、滚轮、按键、文本、复制、实际变更尺寸的 resize 均计入活跃。
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'down', x: 20, y: 30, button: 'left', buttons: 1, modifiers: 0 },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'move', x: 40, y: 50, buttons: 1, modifiers: 0 },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'wheel', x: 40, y: 50, deltaX: 0, deltaY: 120, modifiers: 0 },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'key', phase: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'text', text: '测试' },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'copy' },
    })
    await session.control(writer.handle.id, {
      pageEpoch: 1,
      action: { kind: 'resize', width: 1024, height: 768 },
    })
    expect(onActivity).toHaveBeenCalledTimes(8)

    // 主动释放租约不计入活跃。
    session.access.release(operator, { clientId: 'tab-1', leaseEpoch: writer.leaseEpoch })
    expect(onActivity).toHaveBeenCalledTimes(8)

    await session.close()
  })
})
