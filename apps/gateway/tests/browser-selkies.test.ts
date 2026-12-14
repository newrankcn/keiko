import { createSocket } from 'node:dgram'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserServerSignal } from '@keiko/protocol/gateway'
import { checkSelkiesPort, detectSelkies, selkiesUdpPort } from '../src/infrastructure/browser/environment.js'
import { SelkiesMedia, selkiesArgs } from '../src/infrastructure/browser/selkies.js'
import {
  SelkiesSignaling, mapSelkiesCandidate, mapSelkiesOffer, parseBrowserSignal,
} from '../src/infrastructure/browser/selkies-signaling.js'

const target = { executable: '/usr/bin/selkies', udpPort: 17369, publicIp: '203.0.113.10', publicPort: 443 }
const candidate = 'candidate:141 1 UDP 2122260223 192.168.1.100 17369 typ host generation 0'
const mapped = 'candidate:141 1 UDP 2122260223 203.0.113.10 443 typ host generation 0'
const offer = [
  'v=0', 'o=- 121 4 IN IP4 192.168.1.100', 'a=ice-lite', 'm=video 17369 UDP/TLS/RTP/SAVPF 96',
  'c=IN IP4 192.168.1.100', 'a=rtcp:17369 IN IP4 192.168.1.100', 'a=rtpmap:96 H264/90000',
  'a=' + candidate, 'a=candidate:233 1 TCP 300 192.168.1.100 80 typ host tcptype passive',
  'a=candidate:341 1 udp 1234 10.0.0.1 3001 typ srflx raddr 192.168.1.100 rport 3145', 'a=end-of-candidates', '',
].join('\r\n')

describe('Selkies 私有显示与公网入口', () => {
  it.each([[16369, 17369], [16370, 17370], [20000, 21000], [64535, 65535], [64536, null], [0, null], [1.1, null]])(
    '监听 %s 时派生 UDP %s', (port, udp) => expect(selkiesUdpPort(port!)).toBe(udp),
  )

  it('缺少默认 Selkies 的公网入口时返回独立诊断，没有可启动目标', async () => {
    const result = await detectSelkies({ gatewayPort: 16369 })
    expect(result.issues).toContain('selkies-public-ip-missing')
    expect(result.diagnostics).toMatchObject({ udpPort: 17369, publicPort: 443 })
    expect(result.target).toBeUndefined()
  })

  it('端口实际占用时返回独立诊断，检查空闲端口后立即释放', async () => {
    const socket = createSocket('udp4')
    socket.bind(0, '0.0.0.0')
    await once(socket, 'listening')
    const { port } = socket.address()
    try {
      await expect(checkSelkiesPort(port)).resolves.toBe('selkies-udp-port-in-use')
    } finally { socket.close() }
    await expect(checkSelkiesPort(port)).resolves.toBeUndefined()
    await expect(checkSelkiesPort(port)).resolves.toBeUndefined()
  })

  it('仅使用私有 socket、固定显示与只读 WebRTC 视频参数', () => {
    const args = selkiesArgs(target, '/local/private.sock', { display: ':98', xauthPath: '/local/auth', width: 1280, height: 800 })
    expect(args).toEqual(expect.arrayContaining([
      '--mode=webrtc', '--enable-dual-mode=false', '--unix-socket=/local/private.sock', '--webrtc-udp-mux-port=17369',
      '--webrtc-ice-lite=true', '--webrtc-public-ip=203.0.113.10', '--webrtc-pacer=true', '--turn-host=',
      '--encoder=h264enc', '--framerate=30-30', '--video-bitrate=6000,500-6000', '--congestion-control=true',
      '--use-paint-over-quality=true', '--video-paintover-crf=18', '--manual-width=1280', '--manual-height=800',
      '--file-transfers=none', '--enable-clipboard=false', '--enable-binary-clipboard=false|locked', '--command-enabled=false|locked',
      '--enable-collab=false|locked', '--audio-enabled=false|locked', '--webcam-enabled=false|locked', '--microphone-enabled=false|locked',
    ]))
    expect(args.some(arg => arg.startsWith('--port=') || arg.startsWith('--master-token='))).toBe(false)
  })

  it('SDP 和增量候选均只公开公网 UDP，保留媒体和 ICE 信息', () => {
    const sdp = mapSelkiesOffer(offer, target)
    expect(sdp).toContain('m=video 443 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 203.0.113.10')
    expect(sdp).toContain('a=' + mapped + '\r\na=end-of-candidates\r\n')
    expect(sdp).toContain('a=rtcp:443 IN IP4 203.0.113.10')
    expect(sdp).toContain('a=ice-lite')
    expect(sdp).not.toMatch(/192\.168|10\.0\.0|17369|TCP|srflx/)
    expect(mapSelkiesCandidate(candidate, target)).toEqual(mapped)
    expect(mapSelkiesCandidate(candidate.replace('UDP', 'tcp'), target)).toBeNull()
    expect(mapSelkiesCandidate('', target)).toBe('')
    expect(mapSelkiesCandidate(candidate, { publicIp: '2001:db8::1', publicPort: 7443 })).toContain('2001:db8::1 7443')
  })

  it('拒绝非应答、未授权的角色字段及任意上游命令', () => {
    for (const message of ['SESSION server', '{"type":"offer","sdp":"v=0"}', '{"type":"answer","sdp":"x","role":"controller"}',
      '{"type":"ice","ice":{"candidate":false}}', '{"type":"control","action":"click"}']) {
      expect(() => parseBrowserSignal(message)).toThrow()
    }
  })
})

it.skipIf(process.platform === 'win32')('探测版本和显式路径，使用隔离环境拉起测试子进程，关闭后释放 UDP', async () => {
  const directory = await mkdtemp('/tmp/keiko-rtc-fixture-')
  const executablePath = directory + '/media.cjs'
  const settings = { publicIp: target.publicIp, executablePath }
  const socket = createSocket('udp4')
  socket.bind(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  const gatewayPort = port - 1000
  await new Promise<void>(resolve => socket.close(resolve))
  const failed = vi.fn()
  let media: SelkiesMedia | undefined
  try {
    const missing = await detectSelkies({ gatewayPort, settings })
    expect(missing.issues).toEqual(['selkies-not-found'])
    const header = '#!' + process.execPath + '\n'
    await writeFile(executablePath, header + "console.log('selkies 2.2.0 (test)')", { mode: 0o700 })
    expect((await detectSelkies({ gatewayPort, settings })).issues).toEqual(['selkies-version-unsupported'])
    await writeFile(executablePath, header + `
      if (process.argv.includes('--version')) {
        console.log('selkies 2.3.0 (test)')
        process.exit(0)
      }
      const arg = name => process.argv.find(value => value.startsWith('--' + name + '=')).split('=')[1]
      const { DISPLAY, XAUTHORITY, SELKIES_MASTER_TOKEN, HOME, XDG_RUNTIME_DIR } = process.env
      if (DISPLAY !== ':99' || XAUTHORITY !== '/private/x.auth' || !SELKIES_MASTER_TOKEN ||
          HOME !== XDG_RUNTIME_DIR || process.argv.join(' ').includes(SELKIES_MASTER_TOKEN)) process.exit(1)
      const udp = require('node:dgram').createSocket('udp4')
      udp.bind(Number(arg('webrtc-udp-mux-port')), '127.0.0.1', () => {
        require('node:http').createServer((request, response) => {
          if (request.headers.authorization !== 'Bearer ' + SELKIES_MASTER_TOKEN) response.writeHead(401).end()
          else if (request.url === '/api/tokens') response.writeHead(200).end()
          else if (request.url === '/api/webrtc/signaling') response.writeHead(204).end()
          else response.writeHead(403).end()
        }).listen(arg('unix-socket'))
      })
    `)
    const found = await detectSelkies({ gatewayPort, settings })
    expect(found.diagnostics).toEqual({ version: '2.3.0', publicPort: 443, udpPort: port })
    expect(found.issues).toEqual([])
    expect((await detectSelkies({ gatewayPort: 64536, settings })).issues).toEqual(['selkies-udp-port-invalid'])
    media = new SelkiesMedia(found.target!, { display: ':99', xauthPath: '/private/x.auth', width: 1280, height: 800 }, failed)
    await media.start()
    expect((await detectSelkies({ gatewayPort, settings })).issues).toEqual(['selkies-udp-port-in-use'])
    await media.close()
    expect(failed).not.toHaveBeenCalled()
    expect(await checkSelkiesPort(port)).toBeUndefined()
  } finally {
    await media?.close()
    await rm(directory, { force: true, recursive: true })
  }
}, 20_000)

it.skipIf(process.platform === 'win32')('经真实 Unix Socket 认证和协商两个 viewer，撤销独立授权，写入失败时关闭全部连接', async () => {
  const directory = await mkdtemp('/tmp/keiko-rtc-test-')
  const socketPath = directory + '/media.sock'
  const master = 'mock-master'
  const tokens: Record<string, { role: string; slot: null }>[] = []
  const hellos: Record<string, unknown>[] = []
  const answers: string[] = []
  let reject = false
  const server = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer ' + master) return response.writeHead(401).end()
    if (request.method === 'GET' && request.url === '/api/webrtc/signaling') return response.writeHead(204).end()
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
  const ws = new WebSocketServer({ server, path: '/api/webrtc/signaling' })
  ws.on('connection', socket => {
    socket.on('message', bytes => {
      const text = bytes.toString()
      if (text.startsWith('HELLO client ')) {
        hellos.push(JSON.parse(text.slice('HELLO client '.length)))
        socket.send('HELLO')
      } else if (text === 'SESSION server') {
        socket.send('SESSION_OK server-11')
        socket.send('server-11 ' + JSON.stringify({ sdp: { type: 'offer', sdp: offer } }))
        socket.send('server-11 ' + JSON.stringify({ ice: { candidate, sdpMLineIndex: 0 } }))
      } else answers.push(text)
    })
  })
  const failed = vi.fn()
  const signaling = new SelkiesSignaling(socketPath, master, target, failed)
  try {
    server.listen(socketPath)
    await once(server, 'listening')
    await signaling.initialize()
    expect(tokens).toEqual([{}])
    expect(await signaling.ready()).toBe(true)
    const signals: BrowserServerSignal[] = []
    const first = signaling.connect(message => signals.push(message), vi.fn())
    const secondEnd = vi.fn()
    const second = signaling.connect(message => signals.push(message), secondEnd)
    await vi.waitFor(() => expect(signals).toHaveLength(4))
    expect(hellos).toHaveLength(2)
    const all = tokens.at(-1)!
    expect(Object.keys(all)).toHaveLength(2)
    for (const hello of hellos) {
      expect(hello).toMatchObject({ client_type: 'viewer', client_strict_viewer: true, client_slot: -1, display_id: 'primary' })
      expect(all[String(hello.client_token)]).toEqual({ role: 'viewer', slot: null })
    }
    expect(JSON.stringify(signals)).not.toMatch(/client_token|mock-master|192\.168|server-11/)
    expect(signals).toContainEqual({ type: 'ice', ice: { candidate: mapped, sdpMLineIndex: 0 } })
    const answer = { type: 'answer', sdp: 'v=0\r\n' }
    second.receive(JSON.stringify(answer))
    second.receive(JSON.stringify({ type: 'ice', ice: { candidate, sdpMid: '0' } }))
    await vi.waitFor(() => expect(answers).toEqual([
      'server-11 ' + JSON.stringify({ sdp: answer }),
      'server-11 ' + JSON.stringify({ ice: { candidate, sdpMid: '0' } }),
    ]))
    expect(() => second.receive(JSON.stringify(answer))).toThrow()
    first.close()
    await vi.waitFor(() => expect(Object.keys(tokens.at(-1)!)).toHaveLength(1))
    expect(secondEnd).not.toHaveBeenCalled()
    reject = true
    second.close()
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
    expect(() => signaling.connect(vi.fn(), vi.fn())).toThrow()
  } finally {
    signaling.close()
    for (const client of ws.clients) client.terminate()
    ws.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(directory, { force: true, recursive: true })
  }
})

it.skipIf(process.platform === 'win32')('Selkies 启动提前退出时记录诊断日志并对主令牌脱敏', async () => {
  const directory = await mkdtemp('/tmp/keiko-rtc-fail-')
  const executablePath = directory + '/selkies-fail.cjs'
  const failed = vi.fn()
  const logs: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
  let media: SelkiesMedia | undefined
  try {
    await writeFile(
      executablePath,
      `#!${process.execPath}\nconsole.error('ERROR:webrtc:boot failed with ' + process.env.SELKIES_MASTER_TOKEN)\nprocess.exit(2)\n`,
      { mode: 0o700 },
    )
    media = new SelkiesMedia(
      { executable: executablePath, udpPort: 17498, publicIp: target.publicIp, publicPort: 443 },
      { display: ':99', xauthPath: '/private/x.auth', width: 1280, height: 800 },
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
        output: 'ERROR:webrtc:boot failed with [REDACTED]',
      }),
    }))
  } finally {
    await media?.close()
    await rm(directory, { force: true, recursive: true })
  }
})
