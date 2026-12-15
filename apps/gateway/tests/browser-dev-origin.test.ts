import { Socket } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX, getGatewayHttpError } from '@keiko/protocol/gateway'
import type { BrowserStreamTicket } from '@keiko/protocol/gateway'
import type { BrowserMedia, MediaViewerCallbacks } from '../src/infrastructure/browser/selkies-stream.js'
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
  const { browser, dispose, failVideo, inputCommands } = createManagedBrowserFixture(
    {},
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
  return { app, browser, failVideo, inputCommands }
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
  return app.injectWS('/v1/browser/stream', { socket, headers: {
    origin,
    'sec-websocket-protocol': `${BROWSER_STREAM_PROTOCOL}, ${BROWSER_TICKET_PROTOCOL_PREFIX}${ticket.ticket}`,
  } }, options)
}

describe('浏览器开发页来源', () => {
  it('单路画面连接下发二进制 H.264 帧与统计，放行观看端 ack 并在断开后回收媒体，拒绝废弃的 signaling 票据', async () => {
    const ackFrame = vi.fn()
    const close = vi.fn()
    let attached: MediaViewerCallbacks | undefined
    const { app, browser } = await fixture(true, {
      start: async () => ({ runtimeDir: '/tmp/keiko-ws-dev', waylandDisplay: 'wayland-0', width: 1280, height: 800 }),
      close: async () => undefined,
      resize: async viewport => viewport,
      setControlEventCallbacks: () => undefined,
      sendInput: async () => undefined,
      attachViewer(callbacks) {
        attached = callbacks
        callbacks.onStats?.({ type: 'stats', targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 1 })
        return { ackFrame, close }
      },
    })
    const rejectedSignaling = await app.inject({
      method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin: devOrigin },
      payload: { purpose: 'signaling', clientId, mode: 'view' },
    })
    expect(rejectedSignaling.statusCode).toBe(400)

    const stream = new Socket()
    const receivedBinary: Buffer[] = []
    const receivedText: string[] = []
    const connection = await connect(app, (await issue(app, devOrigin)).json().data, devOrigin, stream, {
      onInit(ws) {
        ws.on('message', (message, binary) => {
          if (binary) receivedBinary.push(Buffer.isBuffer(message) ? message : Buffer.from(message as ArrayBuffer))
          else receivedText.push(message.toString())
        })
      },
    })
    try {
      expect(browser.state.viewerCount).toBe(1)
      await vi.waitFor(() => expect(receivedText).toContain(JSON.stringify({
        type: 'stats', targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 1,
      })))
      attached?.onFrame({
        keyFrame: true, frameId: 9, width: 1280, height: 800, stripeY: 0, payload: Buffer.from([0, 0, 0, 1, 0x67]),
      })
      await vi.waitFor(() => expect(receivedBinary).toHaveLength(1))
      expect(receivedBinary[0]![0]).toBe(0x04)
      expect(receivedBinary[0]!.readUInt16BE(2)).toBe(9)
      expect(receivedBinary[0]!.readUInt32BE(4)).toBe(browser.state.page.epoch)

      connection.send(JSON.stringify({ type: 'ack', frameId: 9, heldMs: 14 }))
      await vi.waitFor(() => expect(ackFrame).toHaveBeenCalledWith(9, 14))
      await vi.waitFor(() => {
        expect(receivedText.map(message => JSON.parse(message))).toContainEqual(expect.objectContaining({
          type: 'stats',
          diagnostics: expect.objectContaining({ frameAckMs: expect.any(Number), pendingFrames: 0, inputQueueMs: null }),
        }))
      }, { timeout: 2500 })

      for (const message of receivedText) {
        const report = JSON.parse(message) as { diagnostics?: unknown }
        if (!report.diagnostics) continue
        expect(report.diagnostics).not.toHaveProperty('writerCheckMs')
        expect(report.diagnostics).not.toHaveProperty('eventLoopLagMs')
      }

      // 真实断开同时关闭底层 socket 与 WebSocket；injectWS 的 WS 传输是内存 duplex，与传入的 socket 无关，
      // 因此需分别触发访问层句柄回收（原始 socket）与媒体观看端回收（WS）。
      connection.terminate()
      stream.destroy()
      await vi.waitFor(() => expect(close).toHaveBeenCalled())
      expect(browser.state.viewerCount).toBe(0)
    } finally {
      connection.terminate()
      stream.destroy()
    }
  })

  it('允许本机默认开发页按初始视口启动、申请控制票据并发送控制与 resize 指令', async () => {
    const { app, browser, inputCommands } = await fixture(true, undefined, { viewport: { width: 961, height: 721 } })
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
        const reports: unknown[] = []
        connection.on('message', (message, binary) => {
          if (!binary) reports.push(JSON.parse(message.toString()))
        })
        const initialEpoch = browser.state.page.epoch
        connection.send(JSON.stringify({ pageEpoch: initialEpoch, action: { kind: 'resize', width: 1120, height: 760 } }))
        await vi.waitFor(() => expect(browser.state.page.viewport).toEqual({ width: 1120, height: 760 }))
        expect(browser.state.page.epoch).toBe(initialEpoch + 1)

        connection.send(JSON.stringify({ pageEpoch: browser.state.page.epoch, action: { kind: 'text', text: '开发页输入' } }))
        await vi.waitFor(() => expect(inputCommands).toContain('co,end,开发页输入'))
        await vi.waitFor(() => {
          expect(reports).toContainEqual(expect.objectContaining({
            type: 'stats',
            diagnostics: expect.objectContaining({
              inputQueueMs: expect.any(Number), writerCheckMs: expect.any(Number), eventLoopLagMs: expect.any(Number),
            }),
          }))
        }, { timeout: 2500 })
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
