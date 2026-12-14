import { Socket } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX, getGatewayHttpError } from '@keiko/protocol/gateway'
import type { BrowserStreamTicket } from '@keiko/protocol/gateway'
import type { BrowserMedia, MediaConnectOptions } from '../src/infrastructure/browser/selkies-signaling.js'
import { buildServer } from '../src/transport/http/server.js'
import type { ServerDependencies } from '../src/transport/http/server.js'
import { createManagedBrowserFixture } from './fixtures/managed-browser.js'

const token = 'browser-test-gateway-token'
const devOrigin = 'http://127.0.0.1:16270'
const clientId = 'browser-dev-tab'
const authorization = `Bearer ${token}`

const apps: FastifyInstance[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

async function fixture(
  allowLocalBrowserDevelopmentOrigins = false,
  media?: BrowserMedia,
  openPayload?: Record<string, unknown>,
) {
  const { browser, dispose, failVideo, commands } = createManagedBrowserFixture(
    { selkies: { publicIp: '203.0.113.10' } },
    media ? { createMedia: () => media } : undefined,
  )
  const app = await buildServer({
    gatewayToken: token,
    managedBrowser: browser,
    allowLocalBrowserDevelopmentOrigins,
    store: {} as ServerDependencies['store'],
    workspaceService: {} as ServerDependencies['workspaceService'],
    runtime: {} as ServerDependencies['runtime'],
    agentConfig: {
      id: 'main', name: 'Main', modelId: '', workspace: '', accessMode: 'auto', systemPrompt: '',
      maxModelTurns: 0, toolTimeoutMs: 30_000, approvalTimeoutMs: 60_000,
    },
  })
  apps.push(app)
  app.addHook('onClose', async () => { await browser.stop(); dispose() })
  const open = await app.inject({
    method: 'POST', url: '/v1/browser/open', headers: { authorization },
    ...(openPayload ? { payload: openPayload } : {}),
  })
  expect(open.json().data.status).toBe('running')
  return { app, browser, failVideo, commands }
}

function issue(app: FastifyInstance, origin: string, leaseEpoch?: number) {
  return app.inject({
    method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin },
    payload: leaseEpoch === undefined ? { purpose: 'stream', clientId, mode: 'view' } : { purpose: 'stream', clientId, mode: 'control', leaseEpoch },
  })
}

function connect(
  app: FastifyInstance,
  ticket: BrowserStreamTicket,
  origin: string,
  socket: Socket,
  options?: Parameters<FastifyInstance['injectWS']>[2],
) {
  return app.injectWS(ticket.purpose === 'signaling' ? '/v1/browser/webrtc/signaling' : '/v1/browser/stream', { socket, headers: {
    origin,
    'sec-websocket-protocol': `${BROWSER_STREAM_PROTOCOL}, ${BROWSER_TICKET_PROTOCOL_PREFIX}${ticket.ticket}`,
  } }, options)
}

describe('浏览器开发页来源', () => {
  it('信令升级必须有匹配的存活连接，按归属流模式推导角色，原连接断开立即回收媒体', async () => {
    const receive = vi.fn()
    const close = vi.fn()
    const connectOptions: Array<MediaConnectOptions | undefined> = []
    const { app, browser } = await fixture(true, {
      start: async () => ({ runtimeDir: '/tmp/keiko-rtc-dev', waylandDisplay: 'wayland-0', width: 1280, height: 800 }),
      close: async () => undefined,
      resize: async viewport => viewport,
      connect(send, _end, options) {
        connectOptions.push(options)
        send({ type: 'offer', sdp: 'v=0' })
        return { receive, close }
      },
    })
    const request = (mode = 'view') => app.inject({
      method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin: devOrigin },
      payload: { purpose: 'signaling', clientId, mode },
    })
    expect((await request()).statusCode).toBe(401)
    const stream = new Socket()
    const signal = new Socket()
    const connection = await connect(app, (await issue(app, devOrigin)).json().data, devOrigin, stream)
    try {
      expect((await request('control')).statusCode).toBe(400)
      const response = await request()
      const ticket = response.json().data as BrowserStreamTicket
      expect(ticket).toMatchObject({ mode: 'view', purpose: 'signaling' })
      const received = vi.fn()
      const media = await connect(app, ticket, devOrigin, signal, {
        onInit(ws) { ws.on('message', message => received(message.toString())) },
      })
      try {
        expect(browser.state.viewerCount).toBe(1)
        await vi.waitFor(() => expect(received).toHaveBeenCalledWith(JSON.stringify({ type: 'offer', sdp: 'v=0' })))
        expect(connectOptions.at(-1)).toEqual({ role: 'viewer', initialViewport: { width: 1280, height: 800 } })
        const answer = JSON.stringify({ type: 'answer', sdp: 'v=0' })
        media.send(answer)
        await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(answer))
        stream.destroy()
        await vi.waitFor(() => expect(close).toHaveBeenCalled())
        expect(browser.state.viewerCount).toBe(0)
      } finally { media.terminate() }
    } finally {
      connection.terminate()
      stream.destroy()
      signal.destroy()
    }

    // 接管后的控制流升级信令时，服务端自动授予 controller 角色以支持 WebRTC input 通道同步视口。
    const takeover = await app.inject({
      method: 'POST', url: '/v1/browser/takeover', headers: { authorization }, payload: { clientId },
    })
    expect(takeover.statusCode).toBe(200)
    const leaseEpoch = takeover.json().data.leaseEpoch as number
    const controlStreamSocket = new Socket()
    const controlSignalSocket = new Socket()
    const controlConnection = await connect(app, (await issue(app, devOrigin, leaseEpoch)).json().data, devOrigin, controlStreamSocket)
    try {
      const controlTicket = (await request()).json().data as BrowserStreamTicket
      const controlMedia = await connect(app, controlTicket, devOrigin, controlSignalSocket)
      try {
        await vi.waitFor(() => expect(connectOptions.at(-1)).toEqual({
          role: 'controller',
          initialViewport: { width: 1280, height: 800 },
        }))
      } finally { controlMedia.terminate() }
    } finally {
      controlConnection.terminate()
      controlStreamSocket.destroy()
      controlSignalSocket.destroy()
    }
  })

  it('允许本机默认开发页按初始视口启动、申请控制票据并发送控制与 resize 指令', async () => {
    const { app, browser, commands } = await fixture(true, undefined, { viewport: { width: 961, height: 721 } })
    expect(browser.state.page.viewport).toEqual({ width: 960, height: 720 })

    // 校验 /v1/browser/open 拒绝非法视口或多余字段。
    const badOpen = await app.inject({
      method: 'POST', url: '/v1/browser/open', headers: { authorization },
      payload: { viewport: { width: -10, height: 720 } },
    })
    expect(badOpen.statusCode).toBe(400)

    const takeover = await app.inject({
      method: 'POST', url: '/v1/browser/takeover', headers: { authorization }, payload: { clientId },
    })
    expect(takeover.statusCode).toBe(200)
    const leaseEpoch = takeover.json().data.leaseEpoch as number
    const reply = await issue(app, devOrigin, leaseEpoch)
    expect(reply.statusCode).toBe(200)
    expect(reply.json().data.codec).toBe('h264')
    const socket = new Socket()
    try {
      const connection = await connect(app, reply.json().data as BrowserStreamTicket, devOrigin, socket)
      try {
        expect(browser.state.viewerCount).toBe(1)
        const initialEpoch = browser.state.page.epoch
        connection.send(JSON.stringify({ pageEpoch: initialEpoch, action: { kind: 'resize', width: 1120, height: 760 } }))
        await vi.waitFor(() => expect(browser.state.page.viewport).toEqual({ width: 1120, height: 760 }))
        expect(browser.state.page.epoch).toBe(initialEpoch + 1)

        connection.send(JSON.stringify({ pageEpoch: browser.state.page.epoch, action: { kind: 'text', text: '开发页输入' } }))
        await vi.waitFor(() => expect(commands).toContainEqual(expect.objectContaining({
          method: 'Input.insertText', params: { text: '开发页输入' },
        })))
      } finally {
        connection.terminate()
      }
    } finally {
      socket.destroy()
    }
  })

  it('仅允许默认开发端口，且票据仍绑定签发时的来源', async () => {
    const { app } = await fixture(true)
    const rejected = await issue(app, 'http://127.0.0.1:16271')
    expect(rejected.json().code).toBe(getGatewayHttpError('FORBIDDEN_CORS').code)
    const reply = await issue(app, devOrigin)
    expect(reply.statusCode).toBe(200)
    const socket = new Socket()
    try {
      await expect(connect(app, reply.json().data as BrowserStreamTicket, 'http://localhost:16270', socket))
        .rejects.toThrow('Unexpected server response: 401')
    } finally {
      socket.destroy()
    }
  })

  it('必须显式开启本地开发来源才能签发默认开发页的票据', async () => {
    const { app } = await fixture()
    const reply = await issue(app, devOrigin)
    expect(reply.statusCode).toBe(403)
    expect(reply.json().code).toBe(getGatewayHttpError('FORBIDDEN_CORS').code)
  })

  it('媒体运行故障后回收会话，拒绝新票据、接管与残留票据升级并保留故障诊断', async () => {
    const { app, browser, failVideo } = await fixture(true)
    const takeover = () => app.inject({
      method: 'POST', url: '/v1/browser/takeover', headers: { authorization }, payload: { clientId },
    })
    await takeover()
    const pending = (await issue(app, devOrigin)).json().data as BrowserStreamTicket
    failVideo('video-capture-failed')
    await vi.waitFor(() => expect(browser.state.status).toBe('error'))
    expect(browser.state).toMatchObject({
      status: 'error', environment: { videoCodecs: [], issues: ['video-capture-failed'] },
    })
    const notRunning = getGatewayHttpError('BROWSER_NOT_RUNNING').code
    expect((await issue(app, devOrigin)).json().code).toBe(notRunning)
    expect((await takeover()).json().code).toBe(notRunning)
    const socket = new Socket()
    try {
      await expect(connect(app, pending, devOrigin, socket)).rejects.toThrow('Unexpected server response: 409')
      expect(browser.state.viewerCount).toBe(0)
    } finally {
      socket.destroy()
    }
  })

  it('只接受 H.264 并拒绝其他编码', async () => {
    const { app } = await fixture(true)
    const unspecified = await app.inject({
      method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin: devOrigin },
      payload: { clientId, mode: 'view', codec: 'h264' },
    })
    expect(unspecified.statusCode).toBe(400)
    const negotiated = await app.inject({
      method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin: devOrigin },
      payload: { purpose: 'stream', clientId, mode: 'view', codec: 'h264' },
    })
    expect(negotiated.statusCode).toBe(200)
    expect(negotiated.json().data).toMatchObject({ purpose: 'stream', codec: 'h264' })

    const invalid = await app.inject({
      method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin: devOrigin },
      payload: { purpose: 'stream', clientId, mode: 'view', codec: 'vp9' },
    })
    expect(invalid.statusCode).toBe(400)
  })
})
