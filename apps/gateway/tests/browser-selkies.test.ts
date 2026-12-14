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
  computeSelkiesVideoBudgetKbps,
  encodeKeikoVideoFrame,
  parseSelkiesVideoPacket,
  type SelkiesVideoFrame,
} from '../src/infrastructure/browser/selkies-stream.js'

const target = { executable: '/usr/bin/selkies', maxBitrateKbps: 5000 }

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
  it('按总带宽硬顶预留协议余量，并在多人观看时自动均分单路码率上限', () => {
    expect(computeSelkiesVideoBudgetKbps(5000)).toBe(4400)
    expect(computeSelkiesPerViewerBitrateKbps(5000, 1)).toBe(4400)
    expect(computeSelkiesPerViewerBitrateKbps(5000, 2)).toBe(2200)
    expect(computeSelkiesPerViewerBitrateKbps(5000, 3)).toBe(1466)
    expect(computeSelkiesPerViewerBitrateKbps(5000, 20)).toBe(400)
  })

  it('仅使用私有 socket、原生 Wayland 合成器、纯 WebSockets 与原生拥塞控制参数', () => {
    const args = selkiesArgs(target, '/local/private.sock')
    expect(args).toEqual(expect.arrayContaining([
      '--mode=websockets', '--enable-dual-mode=false', '--unix-socket=/local/private.sock', '--enable-basic-auth=false',
      '--encoder=h264enc', '--framerate=30-30', '--video-bitrate=4400,400-4400', '--rate-control-mode=cbr',
      '--congestion-control=true', '--use-paint-over-quality=true', '--video-paintover-crf=18',
      '--wayland=true', '--wayland-socket-index=0', '--wm=false', '--desktop=false', '--session-switch=false',
      '--enable-resize=true', '--second-screen=false|locked',
      '--file-transfers=none', '--enable-clipboard=false', '--enable-binary-clipboard=false|locked', '--command-enabled=false|locked',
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
  const settings = { executablePath, maxBitrateKbps: 5000 }
  const failed = vi.fn()
  let media: SelkiesMedia | undefined
  try {
    const missing = await detectSelkies({ settings })
    expect(missing.issues).toEqual(['selkies-not-found'])
    const header = '#!' + process.execPath + '\n'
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

it.skipIf(process.platform === 'win32')('经真实 Unix Socket 转发视频帧与 CLIENT_FRAME_ACK、按人数均分 5 Mbps 上限并支持动态 resize', async () => {
  const directory = await mkdtemp('/tmp/keiko-ws-test-')
  const socketPath = directory + '/media.sock'
  const master = 'mock-master'
  const tokens: Record<string, { role: string; slot: null; mk_control?: boolean }>[] = []
  const receivedCommands: string[] = []
  let reject = false
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/health') return response.writeHead(200).end('OK')
    if (request.headers.authorization !== 'Bearer ' + master) return response.writeHead(401).end()
    if (request.method !== 'POST' || request.url !== '/api/tokens' || reject) {
      return response.writeHead(403).end()
    }
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      tokens.push(JSON.parse(body))
      response.writeHead(200).end('OK')
    })
  })
  const { WebSocketServer } = createRequire(createRequire(import.meta.url).resolve('@fastify/websocket'))('ws') as typeof import('ws')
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
  const samplePacket = buildSelkiesVideoPacket({ frameKind: 1, frameId: 7, width: 1280, height: 800, payload: samplePayload })
  wsServer.on('connection', socket => {
    socket.on('message', bytes => {
      const text = bytes.toString()
      receivedCommands.push(text)
      if (text === 'START_VIDEO') {
        socket.send(samplePacket, { binary: true })
        socket.send(Buffer.from([0x07, 1, 2, 3]), { binary: true })
      }
    })
  })
  const failed = vi.fn()
  const bridge = new SelkiesStreamBridge(socketPath, master, 5000, { width: 1280, height: 800 }, failed)
  try {
    server.listen(socketPath)
    await once(server, 'listening')
    await bridge.initialize()
    expect(await bridge.healthStatus()).toBe(200)
    expect(Object.values(tokens[0]!)).toEqual([{ role: 'controller', slot: null, mk_control: true }])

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
    expect(stats1.at(-1)).toEqual({ targetBitrateKbps: 4400, viewerCount: 1 })
    expect(receivedCommands).toEqual(expect.arrayContaining(['r,1280x800', 'vb,4400', 'START_VIDEO']))

    viewer1.ackFrame(7, 18.6)
    await vi.waitFor(() => expect(receivedCommands).toContain('CLIENT_FRAME_ACK 7 19'))

    await bridge.resize({ width: 960, height: 720 })
    await vi.waitFor(() => expect(receivedCommands).toContain('r,960x720'))

    // 第二个观看端加入后，单路码率硬顶自动减半至 2200 kbps，保证双人总出口不超过 5 Mbps。
    const viewer2 = bridge.attachViewer({
      onFrame: vi.fn(),
      onClose: vi.fn(),
    })
    await vi.waitFor(() => expect(receivedCommands).toContain('vb,2200'))
    expect(stats1.at(-1)).toEqual({ targetBitrateKbps: 2200, viewerCount: 2 })

    // 第二个观看端退出后，自动恢复至 4400 kbps。
    viewer2.close()
    await vi.waitFor(() => expect(stats1.at(-1)).toEqual({ targetBitrateKbps: 4400, viewerCount: 1 }))

    reject = true
    viewer1.close()
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  } finally {
    bridge.close()
    for (const client of wsServer.clients) client.terminate()
    wsServer.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(directory, { force: true, recursive: true })
  }
})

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
      { executable: executablePath, maxBitrateKbps: 5000 },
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
