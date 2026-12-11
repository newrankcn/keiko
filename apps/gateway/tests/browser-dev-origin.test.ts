import { Socket } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX, decodeBrowserFrame, getGatewayHttpError } from '@keiko/protocol/gateway'
import type { BrowserStreamTicket } from '@keiko/protocol/gateway'
import { buildServer } from '../src/transport/http/server.js'
import type { ServerDependencies } from '../src/transport/http/server.js'
import { createManagedBrowserFixture, fixtureJpeg } from './fixtures/managed-browser.js'

const token = 'browser-test-gateway-token'
const devOrigin = 'http://127.0.0.1:16270'
const clientId = 'browser-dev-tab'
const authorization = `Bearer ${token}`

const apps: FastifyInstance[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

async function fixture(allowLocalBrowserDevelopmentOrigins = false) {
  const { browser } = createManagedBrowserFixture()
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
  app.addHook('onClose', async () => { await browser.stop() })
  const open = await app.inject({ method: 'POST', url: '/v1/browser/open', headers: { authorization } })
  expect(open.json().data.status).toBe('running')
  return { app, browser }
}

function issue(app: FastifyInstance, origin: string, leaseEpoch?: number) {
  return app.inject({
    method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin },
    payload: leaseEpoch === undefined ? { clientId, mode: 'view' } : { clientId, mode: 'control', leaseEpoch },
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
  it('允许本机默认开发页申请控制票据并接收首帧', async () => {
    const { app, browser } = await fixture(true)
    const takeover = await app.inject({
      method: 'POST', url: '/v1/browser/takeover', headers: { authorization }, payload: { clientId },
    })
    expect(takeover.statusCode).toBe(200)
    const leaseEpoch = takeover.json().data.leaseEpoch as number
    const reply = await issue(app, devOrigin, leaseEpoch)
    expect(reply.statusCode).toBe(200)
    const socket = new Socket()
    try {
      let jpeg: Uint8Array | undefined
      const connection = await connect(app, reply.json().data as BrowserStreamTicket, devOrigin, socket, {
        onInit(ws) {
          ws.binaryType = 'arraybuffer'
          ws.once('message', (data) => {
            if (data instanceof ArrayBuffer) jpeg = decodeBrowserFrame(new Uint8Array(data))?.jpeg
          })
        },
      })
      try {
        expect(browser.state.viewerCount).toBe(1)
        await vi.waitFor(() => expect(jpeg).toEqual(new Uint8Array(fixtureJpeg)))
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

  it('客户端请求 h264 但宿主不支持时自动协商回退为 jpeg，并拒绝非法编解码名', async () => {
    const { app } = await fixture(true)
    const negotiated = await app.inject({
      method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin: devOrigin },
      payload: { clientId, mode: 'view', codec: 'h264' },
    })
    expect(negotiated.statusCode).toBe(200)
    expect(negotiated.json().data.codec).toBe('jpeg')

    const invalid = await app.inject({
      method: 'POST', url: '/v1/browser/tickets', headers: { authorization, origin: devOrigin },
      payload: { clientId, mode: 'view', codec: 'vp9' },
    })
    expect(invalid.statusCode).toBe(400)
  })
})
