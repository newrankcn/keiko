import Fastify from 'fastify'
import websocket from '@fastify/websocket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserCdpSocket, buildLoopbackCdpUrl } from '../src/infrastructure/browser/cdp-socket.js'

const servers = new Set<ReturnType<typeof Fastify>>()

afterEach(async () => {
  for (const app of servers) await app.close()
  servers.clear()
})

async function createMockCdpServer(onMessage: (socket: import('@fastify/websocket').WebSocket, raw: string) => void) {
  const app = Fastify()
  servers.add(app)
  await app.register(websocket)
  app.get('/devtools/browser/test-session', { websocket: true }, (socket) => {
    socket.on('message', (data) => onMessage(socket, data.toString()))
  })
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  return { port: Number(new URL(address).port), wsPath: '/devtools/browser/test-session' }
}

describe('BrowserCdpSocket', () => {
  it('connects to loopback DevTools WebSocket, queues pre-open commands and tolerates detached -32001 errors', async () => {
    const server = await createMockCdpServer((socket, raw) => {
      const command = JSON.parse(raw) as { id: number; method: string; sessionId?: string }
      if (command.method === 'Browser.getVersion') {
        socket.send(JSON.stringify({ id: command.id, result: { product: 'Edg/158.0.4370.61' } }))
        socket.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 't1' } } }))
      } else if (command.method === 'Page.getNavigationHistory') {
        socket.send(JSON.stringify({ id: command.id, error: { code: -32001, message: 'Session with given id not found.' } }))
      }
    })
    const url = buildLoopbackCdpUrl(server.port, server.wsPath)
    const socket = new BrowserCdpSocket(url)
    const events: unknown[] = []
    socket.subscribe(event => events.push(event))
    try {
      const version = await socket.send<{ product: string }>('Browser.getVersion')
      expect(version.product).toBe('Edg/158.0.4370.61')
      await vi.waitFor(() => expect(events).toHaveLength(1))
      await expect(socket.send('Page.getNavigationHistory', undefined, 'gone-session')).rejects.toThrow('Chrome 拒绝了调试命令')
      expect(socket.signal.aborted).toBe(false)
      await expect(socket.send<{ product: string }>('Browser.getVersion')).resolves.toEqual({ product: 'Edg/158.0.4370.61' })
    } finally {
      socket.close()
    }
    expect(socket.signal.aborted).toBe(true)
  })

  it('rejects non-loopback hosts, invalid paths and invalid ports', () => {
    expect(() => buildLoopbackCdpUrl(0, '/devtools/browser/abc')).toThrow()
    expect(() => buildLoopbackCdpUrl(9222, '/devtools/page/abc')).toThrow()
    expect(() => new BrowserCdpSocket('ws://example.com:9222/devtools/browser/abc')).toThrow()
    expect(() => new BrowserCdpSocket('wss://127.0.0.1:9222/devtools/browser/abc')).toThrow()
    expect(() => new BrowserCdpSocket('ws://127.0.0.1:9222/devtools/browser/abc?token=1')).toThrow()
  })

  it('fails closed when the remote server replies with an invalid session or malformed JSON', async () => {
    const server = await createMockCdpServer((socket, raw) => {
      const command = JSON.parse(raw) as { id: number }
      socket.send(JSON.stringify({ id: command.id, sessionId: 'wrong-session', result: {} }))
    })
    const socket = new BrowserCdpSocket(buildLoopbackCdpUrl(server.port, server.wsPath))
    try {
      await expect(socket.send('Page.enable', undefined, 'expected-session')).rejects.toThrow('浏览器调试消息无效')
      expect(socket.signal.aborted).toBe(true)
    } finally {
      socket.close()
    }
  })
})
