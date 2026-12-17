import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { detectSelkies } from '../src/infrastructure/browser/environment.js'
import { SelkiesMedia, selkiesArgs } from '../src/infrastructure/browser/selkies.js'
import {
  SelkiesStreamBridge,
  computeSelkiesPerViewerBitrateKbps,
  encodeKeikoVideoFrame,
  parseSelkiesVideoPacket,
  type SelkiesVideoFrame,
} from '../src/infrastructure/browser/selkies-stream.js'

function buildSelkiesVideoPacket(options: {
  codecId?: number
  frameKind: number
  frameId: number
  stripeY?: number
  width: number
  height: number
  payload: Buffer
}): Buffer {
  const out = Buffer.allocUnsafe(12 + options.payload.length)
  out[0] = 0x04
  out[1] = ((options.codecId ?? 1) << 4) | (options.frameKind & 0x0f)
  out.writeUInt16BE(options.frameId, 2)
  out.writeUInt16BE(options.stripeY ?? 0, 4)
  out.writeUInt16BE(options.width, 6)
  out.writeUInt16BE(options.height, 8)
  out.writeUInt16BE(0, 10)
  options.payload.copy(out, 12)
  return out
}

describe('Selkies 原生 Wayland 与 WebSockets 推流参数', () => {
  it('单路最多 2 Mbps，三人以上按预留协议余量后的预算均分', () => {
    expect(computeSelkiesPerViewerBitrateKbps(0)).toBe(2000)
    expect(computeSelkiesPerViewerBitrateKbps(1)).toBe(2000)
    expect(computeSelkiesPerViewerBitrateKbps(2)).toBe(2000)
    expect(computeSelkiesPerViewerBitrateKbps(3)).toBe(1466)
    expect(computeSelkiesPerViewerBitrateKbps(8)).toBe(550)
  })

  it('使用私有 socket、原生 Wayland 合成器、内置单应用锁定 WM、纯 WebSockets、原生光标与纯文本剪贴板', () => {
    const args = selkiesArgs('/local/private.sock')
    expect(args).toEqual(expect.arrayContaining([
      '--mode=websockets', '--enable-dual-mode=false', '--unix-socket=/local/private.sock', '--enable-basic-auth=false',
      '--encoder=h264enc', '--framerate=30-30', '--video-bitrate=2000,400-2000', '--rate-control-mode=cbr',
      '--congestion-control=true', '--use-paint-over-quality=true', '--video-paintover-crf=18',
      '--wayland=true', '--wayland-socket-index=0',
      '--wm=true', '--desktop=false|locked', '--session-switch=false',
      '--wm-maximize=true|locked', '--wm-decorations=false', '--wm-menus=false', '--wm-keybinds=false',
      '--enable-resize=true', '--second-screen=false|locked',
      '--file-transfers=none', '--enable-cursors=true', '--enable-clipboard=true', '--enable-binary-clipboard=false|locked', '--command-enabled=false|locked',
      '--enable-sharing=true', '--enable-shared=true', '--enable-collab=false|locked',
      '--audio-enabled=false|locked', '--webcam-enabled=false|locked', '--microphone-enabled=false|locked',
    ]))
    expect(args.some(arg =>
      arg.startsWith('--webrtc-') || arg.startsWith('--turn-') || arg.startsWith('--stun-')
      || arg.startsWith('--port=') || arg.startsWith('--master-token='),
    )).toBe(false)
  })

  it('解析 Selkies 0x04 视频包并打包为携带 pageEpoch 的 Keiko 16 字节帧头', () => {
    const payload = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f])
    const raw = buildSelkiesVideoPacket({ frameKind: 1, frameId: 512, stripeY: 0, width: 1280, height: 800, payload })
    const parsed = parseSelkiesVideoPacket(raw)
    expect(parsed).not.toBeNull()
    expect(parsed).toMatchObject({ keyFrame: true, frameId: 512, stripeY: 0, width: 1280, height: 800 })
    expect(parsed!.payload.equals(payload)).toBe(true)

    const encoded = encodeKeikoVideoFrame(parsed!, 9)
    expect(encoded.length).toBe(16 + payload.length)
    expect(encoded[0]).toBe(0x04)
    expect(encoded[1]).toBe(0x11)
    expect(encoded.readUInt16BE(2)).toBe(512)
    expect(encoded.readUInt32BE(4)).toBe(9)
    expect(encoded.readUInt16BE(8)).toBe(1280)
    expect(encoded.readUInt16BE(10)).toBe(800)
    expect(encoded.readUInt16BE(12)).toBe(0)
    expect(encoded.subarray(16).equals(payload)).toBe(true)

    // 非 H.264 编码或非法尺寸帧直接忽略。
    expect(parseSelkiesVideoPacket(buildSelkiesVideoPacket({ codecId: 3, frameKind: 1, frameId: 1, width: 1280, height: 800, payload }))).toBeNull()
    expect(parseSelkiesVideoPacket(buildSelkiesVideoPacket({ frameKind: 0, frameId: 1, width: 0, height: 800, payload }))).toBeNull()
  })
})

it.skipIf(process.platform === 'win32')('零配置探测版本与路径，拉起原生 Wayland WebSockets 进程并等待 /api/health 与 wayland-0 就绪', async () => {
  const directory = await mkdtemp('/tmp/keiko-ws-fixture-')
  const executablePath = directory + '/media.cjs'
  const settings = { executablePath }
  const failed = vi.fn()
  let media: SelkiesMedia | undefined
  try {
    const missing = await detectSelkies({ settings })
    expect(missing.issues).toEqual(['selkies-not-found'])
    const header = '#!' + process.execPath + '\n'
    await writeFile(executablePath, header, { mode: 0o700 })
    expect(await detectSelkies({ settings })).toMatchObject({
      issues: ['selkies-probe-failed'], diagnostics: { version: null, versionFailure: 'empty' },
    })
    await writeFile(executablePath, header + "console.log('selkies 2.2.0 (test)')", { mode: 0o700 })
    expect((await detectSelkies({ settings })).issues).toEqual(['selkies-version-unsupported'])
    const wsModulePath = createRequire(createRequire(import.meta.url).resolve('@fastify/websocket')).resolve('ws')
    await writeFile(executablePath, header + `
      if (process.argv.includes('--version')) {
        console.log('selkies 2.3.0 (test)')
        process.exit(0)
      }
      const arg = name => process.argv.find(value => value.startsWith('--' + name + '=')).split('=')[1]
      const { DISPLAY, XAUTHORITY, SELKIES_MASTER_TOKEN, HOME, XDG_RUNTIME_DIR } = process.env
      if (DISPLAY || XAUTHORITY || !SELKIES_MASTER_TOKEN ||
          HOME !== XDG_RUNTIME_DIR ||
          process.argv.join(' ').includes(SELKIES_MASTER_TOKEN)) process.exit(1)
      require('node:net').createServer().listen(XDG_RUNTIME_DIR + '/wayland-0')
      const { WebSocketServer } = require(${JSON.stringify(wsModulePath)})
      const server = require('node:http').createServer((request, response) => {
        if (request.url === '/api/health') response.writeHead(200).end('OK')
        else if (request.headers.authorization !== 'Bearer ' + SELKIES_MASTER_TOKEN) response.writeHead(401).end()
        else if (request.url === '/api/tokens') response.writeHead(200).end()
        else response.writeHead(403).end()
      })
      const wss = new WebSocketServer({ noServer: true })
      wss.on('connection', socket => {
        socket.on('message', bytes => {
          const text = bytes.toString()
          if (text.startsWith('_sent,')) return socket.send(text)
          if (!text.startsWith('SETTINGS,')) return
          const settings = JSON.parse(text.slice('SETTINGS,'.length))
          socket.send(JSON.stringify({
            type: 'stream_resolution', displayId: 'primary',
            width: settings.initialClientWidth, height: settings.initialClientHeight,
          }))
        })
      })
      server.on('upgrade', (request, socket, head) => {
        if ((request.url || '').startsWith('/api/websockets')) {
          wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws))
        } else socket.destroy()
      })
      server.listen(arg('unix-socket'))
    `)
    const found = await detectSelkies({ settings })
    expect(found.diagnostics).toEqual({ version: '2.3.0', maxBitrateKbps: 5000 })
    expect(found.issues).toEqual([])
    media = new SelkiesMedia(found.target!, { width: 1024, height: 768 }, failed)
    const display = await media.start()
    expect(display).toMatchObject({ waylandDisplay: 'wayland-0', width: 1024, height: 768 })
    expect(display.runtimeDir).toMatch(/^\/tmp\/keiko-ws-/)
    await media.close()
    expect(failed).not.toHaveBeenCalled()
  } finally {
    await media?.close()
    await rm(directory, { force: true, recursive: true })
  }
}, 20_000)

it.skipIf(process.platform === 'win32')('经 Unix Socket 初始化显示、确认实际视口并在观看者切换时重建控制连接', async () => {
  const directory = await mkdtemp('/tmp/keiko-ws-test-')
  const socketPath = directory + '/media.sock'
  const master = 'mock-master'
  type TokenTable = Record<string, { role: string; slot: null; mk_control?: boolean }>
  const tokens: TokenTable[] = []
  const receivedCommands: Array<{ token: string; role: string; text: string }> = []
  const connections = new Map<import('ws').WebSocket, { token: string; role: string }>()
  let reject = false
  let closeOnSettings = false
  let closeOnResize = false
  let holdResize = false
  let holdMarker = false
  let frameOnlyResize = false
  let releaseResize: (() => void) | undefined
  let releaseMarker: (() => void) | undefined
  let resolution = { width: 1280, height: 800 }
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/health') return response.writeHead(200).end('OK')
    if (request.headers.authorization !== 'Bearer ' + master) return response.writeHead(401).end()
    if (request.method !== 'POST' || request.url !== '/api/tokens' || reject) {
      return response.writeHead(403).end()
    }
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const table = JSON.parse(body) as TokenTable
      tokens.push(table)
      // Selkies 2.3.0 会关闭令牌被撤销或角色发生变化的现有连接。
      for (const [socket, connection] of connections) {
        if (table[connection.token]?.role !== connection.role) socket.close(4002, 'role changed')
      }
      response.writeHead(200).end('OK')
    })
  })
  const { WebSocket, WebSocketServer } = createRequire(createRequire(import.meta.url).resolve('@fastify/websocket'))('ws') as typeof import('ws')
  const wsServer = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname === '/api/websockets' && url.searchParams.get('token')) {
      wsServer.handleUpgrade(request, socket, head, ws => wsServer.emit('connection', ws, request))
    } else {
      socket.destroy()
    }
  })
  const samplePayload = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f])
  wsServer.on('connection', (socket, request) => {
    const token = new URL(request.url ?? '/', 'http://localhost').searchParams.get('token')!
    const role = tokens.at(-1)?.[token]?.role ?? 'viewer'
    connections.set(socket, { token, role })
    socket.once('close', () => connections.delete(socket))
    let initialized = false
    let waitingOnResize = false
    let pendingMarker: string | undefined
    const reportResolution = () => socket.send(JSON.stringify({ type: 'stream_resolution', displayId: 'primary', ...resolution }))
    const echoMarker = (marker: string) => {
      if (holdMarker) releaseMarker = () => socket.send(marker)
      else socket.send(marker)
    }
    socket.on('message', bytes => {
      const text = bytes.toString()
      receivedCommands.push({ token, role, text })
      if (text.startsWith('_sent,')) {
        if (waitingOnResize) pendingMarker = text
        else if (socket.readyState === socket.OPEN) echoMarker(text)
      } else if (text.startsWith('SETTINGS,')) {
        const settings = JSON.parse(text.slice('SETTINGS,'.length)) as {
          displayId: string; initialClientWidth?: number; initialClientHeight?: number
        }
        if (settings.displayId !== 'primary') return
        initialized = true
        if (role === 'controller') {
          if (closeOnSettings) return socket.terminate()
          if (settings.initialClientWidth && settings.initialClientHeight) {
            resolution = { width: settings.initialClientWidth, height: settings.initialClientHeight }
          }
          reportResolution()
        }
      } else if (text.startsWith('r,') && role === 'controller' && initialized) {
        if (closeOnResize) return socket.terminate()
        const match = /^r,(\d+)x(\d+)$/.exec(text)
        if (!match) return
        const next = { width: Number(match[1]), height: Number(match[2]) }
        // Selkies 对已生效的重复尺寸只忽略请求，不会再次广播尺寸。
        if (next.width === resolution.width && next.height === resolution.height) return
        const apply = () => {
          resolution = next
          if (frameOnlyResize) {
            socket.send(buildSelkiesVideoPacket({ frameKind: 1, frameId: 9, ...resolution, payload: samplePayload }), { binary: true })
          } else {
            reportResolution()
          }
          waitingOnResize = false
          if (pendingMarker) echoMarker(pendingMarker)
          pendingMarker = undefined
        }
        if (holdResize) {
          waitingOnResize = true
          socket.send('not json')
          socket.send(JSON.stringify({ type: 'stream_resolution', displayId: 'display2', ...next }))
          reportResolution()
          releaseResize = apply
        } else apply()
      } else if (text === 'START_VIDEO' && initialized) {
        socket.send(buildSelkiesVideoPacket({ frameKind: 1, frameId: 7, ...resolution, payload: samplePayload }), { binary: true })
        socket.send(Buffer.from([0x07, 1, 2, 3]), { binary: true })
      }
    })
  })
  const failed = vi.fn()
  const bridge = new SelkiesStreamBridge(socketPath, master, { width: 1280, height: 800 }, failed, {
    controlSyncTimeoutMs: 500,
    controllerWaitTimeoutMs: 500,
    resizeSyncTimeoutMs: 500,
  })
  try {
    server.listen(socketPath)
    await once(server, 'listening')
    await bridge.initialize()
    expect(await bridge.healthStatus()).toBe(200)
    expect(Object.values(tokens[0]!)).toEqual([{ role: 'controller', slot: null, mk_control: true }])

    // 短连接被提前关闭时不得报告初始化成功，重试仍可完成初始尺寸确认。
    closeOnSettings = true
    await expect(bridge.resize({ width: 1280, height: 800 })).rejects.toThrow()
    closeOnSettings = false
    await expect(bridge.resize({ width: 1280, height: 800 })).resolves.toEqual({ width: 1280, height: 800 })

    const cursorEvents: Array<{ pngBase64: string; width: number; height: number; hotX: number; hotY: number; handle: number }> = []
    const clipboardEvents: string[] = []
    bridge.setControlEventCallbacks({
      onCursor: cursor => cursorEvents.push(cursor),
      onClipboard: text => clipboardEvents.push(text),
    })

    const frames1: SelkiesVideoFrame[] = []
    const paddings1: number[] = []
    const stats1: Array<{ targetBitrateKbps: number; viewerCount: number }> = []
    const viewer1 = bridge.attachViewer({
      onFrame: frame => frames1.push(frame),
      onPadding: packet => paddings1.push(packet.length),
      onStats: stats => stats1.push({ targetBitrateKbps: stats.targetBitrateKbps, viewerCount: stats.viewerCount }),
      onClose: vi.fn(),
    })

    await vi.waitFor(() => expect(frames1).toHaveLength(1))
    expect(frames1[0]).toMatchObject({ keyFrame: true, frameId: 7, width: 1280, height: 800 })
    expect(paddings1).toEqual([4])
    expect(stats1.at(-1)).toEqual({ targetBitrateKbps: 2000, viewerCount: 1 })
    const firstViewerToken = receivedCommands.find(command => command.text === 'START_VIDEO')!.token
    const firstViewerCommands = receivedCommands.filter(command => command.token === firstViewerToken).map(command => command.text)
    expect(firstViewerCommands[0]).toBe('SETTINGS,{"displayId":"primary","initialClientWidth":1280,"initialClientHeight":800}')
    expect(firstViewerCommands).toEqual(expect.arrayContaining(['vb,2000', 'START_VIDEO']))

    // 内部 controller 连接拥有 mk_control，可透传 Wayland 输入指令并接收原生光标与纯文本剪贴板。
    expect(tokens.at(-1)?.[firstViewerToken]).toEqual({ role: 'controller', slot: null, mk_control: true })
    await bridge.sendInput(['m,40,60,1,0,1', 'co,end,原生输入'])
    await vi.waitFor(() => expect(receivedCommands).toEqual(expect.arrayContaining([
      expect.objectContaining({ token: firstViewerToken, role: 'controller', text: 'm,40,60,1,0,1' }),
      expect.objectContaining({ token: firstViewerToken, role: 'controller', text: 'co,end,原生输入' }),
    ])))
    // 退格已发、写入失败时，整批重试会再删一次。只模拟本次同步发送，随即恢复真实连接。
    const send = vi.spyOn(WebSocket.prototype, 'send')
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => { throw new Error('write failed') })
    try {
      await expect(bridge.sendInput(['kd,65288', 'ku,65288', 'co,end,我'])).rejects.toThrow('write failed')
      expect(send).toHaveBeenCalledTimes(3)
    } finally {
      send.mockRestore()
    }

    const controllerSocket = [...connections.entries()].find(([, meta]) => meta.token === firstViewerToken)![0]
    controllerSocket.send(`cursor,${JSON.stringify({ curdata: 'iVBORw0KGgo=', width: 24, height: 24, hotx: 2, hoty: 3, handle: 77 })}`)
    controllerSocket.send(`clipboard,${Buffer.from('远端复制', 'utf8').toString('base64')}`)
    await vi.waitFor(() => expect(cursorEvents).toHaveLength(1))
    expect(cursorEvents[0]).toEqual({ pngBase64: 'iVBORw0KGgo=', width: 24, height: 24, hotX: 2, hotY: 3, handle: 77 })
    await vi.waitFor(() => expect(clipboardEvents).toEqual(['远端复制']))

    viewer1.ackFrame(7, 18.6)
    await vi.waitFor(() => expect(receivedCommands.some(command => command.text === 'CLIENT_FRAME_ACK 7 19')).toBe(true))

    // 旧尺寸、非法消息及其他显示器的回报不能提前完成 resize，目标尺寸还须等待顺序回显。
    holdResize = true
    holdMarker = true
    let resizeSettled = false
    const resize = bridge.resize({ width: 960, height: 720 }).then(value => { resizeSettled = true; return value })
    await vi.waitFor(() => expect(releaseResize).toBeDefined())
    expect(resizeSettled).toBe(false)
    releaseResize!()
    await vi.waitFor(() => expect(releaseMarker).toBeDefined())
    expect(resizeSettled).toBe(false)
    releaseMarker!()
    expect(await resize).toEqual({ width: 960, height: 720 })
    holdResize = false
    holdMarker = false

    // 尺寸已回报但顺序回显丢失时，重试可结合本连接最近的尺寸回报确认重复请求。
    releaseMarker = undefined
    holdMarker = true
    const timedOutResize = expect(bridge.resize({ width: 920, height: 720 })).rejects.toThrow('synchronization timed out')
    await vi.waitFor(() => expect(releaseMarker).toBeDefined())
    await timedOutResize
    holdMarker = false
    expect(await bridge.resize({ width: 920, height: 720 })).toEqual({ width: 920, height: 720 })
    expect(await bridge.resize({ width: 960, height: 720 })).toEqual({ width: 960, height: 720 })

    // 两位观看者仍按单路封顶，第三位加入时才下调，退出后恢复。
    const frames2: SelkiesVideoFrame[] = []
    const viewer2Closed = vi.fn()
    const viewer2 = bridge.attachViewer({ onFrame: frame => frames2.push(frame), onClose: viewer2Closed })
    await vi.waitFor(() => expect(frames2).toHaveLength(1))
    expect(stats1.at(-1)).toEqual({ targetBitrateKbps: 2000, viewerCount: 2 })
    const extra = bridge.attachViewer({ onFrame: vi.fn(), onClose: vi.fn() })
    const lastBitrate = () => receivedCommands.findLast(command => command.text.startsWith('vb,'))?.text
    await vi.waitFor(() => expect(lastBitrate()).toBe('vb,1466'))
    expect(stats1.at(-1)).toEqual({ targetBitrateKbps: 1466, viewerCount: 3 })
    extra.close()
    await vi.waitFor(() => expect(lastBitrate()).toBe('vb,2000'))
    expect(stats1.at(-1)).toEqual({ targetBitrateKbps: 2000, viewerCount: 2 })

    // 控制端退出时以新角色重建内部连接，外部观看句柄保持有效；期间并发输入在晋升完成后继续投递。
    holdResize = true
    releaseResize = undefined
    const promotedResize = bridge.resize({ width: 800, height: 600 })
    await vi.waitFor(() => expect(releaseResize).toBeDefined())
    holdResize = false
    viewer1.close()
    const handoverInput = bridge.sendInput(['sf,0.00,45.00'])
    expect(await promotedResize).toEqual({ width: 800, height: 600 })
    await handoverInput
    await vi.waitFor(() => expect(frames2.length).toBeGreaterThan(1))
    expect(viewer2Closed).not.toHaveBeenCalled()
    expect(receivedCommands).toContainEqual(expect.objectContaining({
      role: 'controller', text: 'SETTINGS,{"displayId":"primary","initialClientWidth":960,"initialClientHeight":720}',
    }))
    expect(receivedCommands).toContainEqual(expect.objectContaining({ role: 'controller', text: 'r,800x600' }))
    expect(receivedCommands).toContainEqual(expect.objectContaining({ role: 'controller', text: 'sf,0.00,45.00' }))
    expect(lastBitrate()).toBe('vb,2000')
    expect(receivedCommands.filter(c => c.text.startsWith('vb,')).every(c => Number(c.text.slice(3)) <= 2000)).toBe(true)

    // 活跃视频流未额外广播 stream_resolution 时，完整目标尺寸的视频帧与顺序回显同样可确认 resize。
    frameOnlyResize = true
    expect(await bridge.resize({ width: 840, height: 600 })).toEqual({ width: 840, height: 600 })
    frameOnlyResize = false

    // 断线未确认的目标不覆盖已确认视口，后续控制连接继续使用旧尺寸。
    closeOnResize = true
    await expect(bridge.resize({ width: 700, height: 500 })).rejects.toThrow()
    await vi.waitFor(() => expect(viewer2Closed).toHaveBeenCalledOnce())
    viewer2.close()
    expect(viewer2Closed).toHaveBeenCalledOnce()
    closeOnResize = false
    const frames3: SelkiesVideoFrame[] = []
    const viewer3 = bridge.attachViewer({ onFrame: frame => frames3.push(frame), onClose: vi.fn() })
    await vi.waitFor(() => expect(frames3).toHaveLength(1))
    expect(receivedCommands).toContainEqual(expect.objectContaining({
      role: 'controller', text: 'SETTINGS,{"displayId":"primary","initialClientWidth":840,"initialClientHeight":600}',
    }))

    reject = true
    viewer3.close()
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  } finally {
    bridge.close()
    for (const client of wsServer.clients) client.terminate()
    wsServer.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(directory, { force: true, recursive: true })
  }
}, 12_000)

it.skipIf(process.platform === 'win32')('Selkies 启动提前退出时记录诊断日志并对主令牌脱敏', async () => {
  const directory = await mkdtemp('/tmp/keiko-ws-fail-')
  const executablePath = directory + '/selkies-fail.cjs'
  const failed = vi.fn()
  const logs: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
  let media: SelkiesMedia | undefined
  try {
    await writeFile(
      executablePath,
      `#!${process.execPath}\nconsole.error('ERROR:websockets:boot failed with ' + process.env.SELKIES_MASTER_TOKEN)\nprocess.exit(2)\n`,
      { mode: 0o700 },
    )
    media = new SelkiesMedia(
      { executable: executablePath },
      { width: 1280, height: 800 },
      failed,
      { log: (level, component, message, extra) => logs.push({ level, component, message, extra }) },
    )
    await expect(media.start()).rejects.toThrow('Selkies failed to start')
    expect(failed).toHaveBeenCalledWith('selkies-start-failed')
    expect(logs).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: 'Selkies 媒体进程启动超时或失败',
      extra: expect.objectContaining({
        exited: true,
        exitCode: 2,
        initialized: false,
        waylandSocketReady: false,
        output: 'ERROR:websockets:boot failed with [REDACTED]',
      }),
    }))
  } finally {
    await media?.close()
    await rm(directory, { force: true, recursive: true })
  }
})
