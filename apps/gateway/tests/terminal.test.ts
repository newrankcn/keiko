import { EventEmitter } from 'node:events'
import { Socket } from 'node:net'
import type { WebSocket } from '@fastify/websocket'
import type { FastifyInstance } from 'fastify'
import { afterEach, expect, it, vi } from 'vitest'
import {
  TERMINAL_DETACHED_TTL_MS, TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX,
  type TerminalEvent, type TerminalSessionAccess, type TerminalTicket,
} from '@keiko/protocol/gateway'
import { AuthService, createGatewayTokenPrincipal } from '../src/infrastructure/rbac/auth-service.js'
import { deriveJwtSecret, signJwt } from '../src/infrastructure/rbac/jwt.js'
import type { RbacStore } from '../src/infrastructure/rbac/rbac-store.js'
import { startTerminal, terminalEnvironment } from '../src/infrastructure/terminal.js'
import { buildServer, type ServerDependencies } from '../src/transport/http/server.js'
import { WorkspaceTerminalSession } from '../src/transport/http/terminal-session.js'

vi.mock('../src/infrastructure/terminal.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/infrastructure/terminal.js')>(), startTerminal: vi.fn(),
}))

const apps: FastifyInstance[] = []
const sockets: Socket[] = []
const origin = 'http://127.0.0.1:16270'
const streamPath = '/v1/streams/terminal'
const input = { agentId: 'main', sessionId: 'session', path: '/project', cols: 80, rows: 24 }
const { cols, rows } = input
const gatewayToken = 'test-gateway'
const instanceId = 'terminal-test'
const userId = 'usr_terminaltest'

function ptyStub() {
  let emitData!: (data: string) => void
  let emitExit!: (event: { exitCode: number }) => void
  const pty = {
    write: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn(), resize: vi.fn(),
    onData(listener: typeof emitData) { emitData = listener; return { dispose: vi.fn() } },
    onExit(listener: typeof emitExit) { emitExit = listener; return { dispose: vi.fn() } },
  }
  vi.mocked(startTerminal).mockReturnValue(pty as unknown as ReturnType<typeof startTerminal>)
  return { pty, output: (data: string) => emitData(data), exit: (exitCode: number) => emitExit({ exitCode }) }
}

function accessOf({ terminalId, resumeToken }: TerminalSessionAccess): TerminalSessionAccess {
  return { terminalId, resumeToken }
}

function resumeInput(access: TerminalSessionAccess, afterSeq = 0) {
  return { ...accessOf(access), cols, rows, afterSeq }
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const socket of sockets.splice(0)) socket.destroy()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

/** 使用真实的认证与 Fastify 流路由，只替换存储和原生 PTY。 */
async function fixture() {
  const principal = { ...createGatewayTokenPrincipal(), kind: 'user' as const, userId }
  const user = { id: userId, status: 'active', tokenVersion: 1 }
  const authService = new AuthService({
    gatewayToken, instanceId,
    store: {
      hasUsers: () => true,
      getAuthRecordById: () => user,
      getActivePrincipal: () => principal,
      revokeUserTokens: () => { user.tokenVersion++ },
    } as unknown as RbacStore,
  })
  const secret = deriveJwtSecret(gatewayToken, instanceId)
  const login = (ttl = 3600) => 'Bearer ' + signJwt({ sub: userId, ver: user.tokenVersion }, secret, ttl).token
  const authorization = login()
  const headers = { authorization, origin }
  const session = { agentId: 'main', projectId: 'project', workDirectory: null as string | null, permissionMode: 'auto' }
  const store = { getSession: async () => ({ ...session }), getProject: async () => ({ directory: '/project' }) }
  const workspaceService = { resolveWorkingDirectory: (directory: string) => directory }
  const pty = ptyStub()
  const log = vi.fn()
  const app = await buildServer({
    gatewayToken, authService, logger: { log }, allowLocalBrowserDevelopmentOrigins: true,
    store: store as unknown as ServerDependencies['store'],
    workspaceService: workspaceService as unknown as ServerDependencies['workspaceService'],
    runtime: {} as ServerDependencies['runtime'],
    agentConfig: { id: 'main', workspace: '/agent', accessMode: 'auto' } as ServerDependencies['agentConfig'],
  })
  apps.push(app)
  await app.ready()
  const issue = (payload: object = input, authHeaders: Record<string, string> = headers) => app.inject({
    method: 'POST', url: '/v1/terminal/tickets', headers: authHeaders, payload,
  })
  const ticket = async (payload: object = input, authHeaders = headers) => {
    const response = await issue(payload, authHeaders)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    return response.json().data as TerminalTicket
  }
  const connect = async (value: TerminalTicket, source = origin, path = streamPath) => {
    const events: TerminalEvent[] = []
    const socket = new Socket()
    sockets.push(socket)
    const ws = await app.injectWS(path, { socket, headers: {
      origin: source, 'sec-websocket-protocol': `${TERMINAL_PROTOCOL}, ${TERMINAL_TICKET_PREFIX}${value.ticket}`,
    } }, { onInit(client) { client.on('message', data => events.push(JSON.parse(data.toString()) as TerminalEvent)) } })
    return { ws, events, send: (payload: object) => ws.send(JSON.stringify(payload)) }
  }
  const close = (access: TerminalSessionAccess, authHeaders = headers) => app.inject({
    method: 'POST', url: '/v1/terminal/close', headers: authHeaders, payload: accessOf(access),
  })
  return { app, issue, ticket, connect, close, login, headers, principal, session, log, ...pty }
}

async function attachReady(connection: { events: TerminalEvent[]; send(payload: object): void }) {
  await vi.waitFor(() => expect(connection.events).toContainEqual({ type: 'ready' }))
  connection.send({ type: 'attached' })
}

it('只为有效管理员和受信来源签票，拒绝命令、错误工作目录和异常尺寸', async () => {
  const { issue, headers, principal } = await fixture()
  expect((await issue(input, { origin })).statusCode).toBe(401)
  expect((await issue(input, { authorization: headers.authorization })).statusCode).toBe(403)
  expect((await issue({ ...input, path: '/other' })).statusCode).toBe(403)
  expect((await issue({ ...input, cols: 0 })).statusCode).toBe(400)
  expect((await issue({ ...input, command: 'unexpected' })).statusCode).toBe(400)
  principal.isAdmin = false
  expect((await issue()).statusCode).toBe(403)
  expect(startTerminal).not.toHaveBeenCalled()
})

it('重新校验工作目录、访问模式和管理员身份，不为旧票据启动 Shell', async () => {
  const { ticket, connect, session, principal } = await fixture()
  const first = await ticket()
  session.workDirectory = '/other'
  await expect(connect(first)).rejects.toThrow('Unexpected server response: 403')
  session.workDirectory = null
  const second = await ticket()
  session.permissionMode = 'full'
  await expect(connect(second)).rejects.toThrow('Unexpected server response: 403')
  const third = await ticket()
  principal.isAdmin = false
  await expect(connect(third)).rejects.toThrow('Unexpected server response: 403')
  expect(startTerminal).not.toHaveBeenCalled()
})

it('单次票据绑定来源，移除旧入口，二进制输入和尺寸发往同一个 PTY', async () => {
  const { ticket, connect, pty } = await fixture()
  const value = await ticket()
  expect(startTerminal).not.toHaveBeenCalled()
  await expect(connect(value, origin, '/v1/terminal/stream')).rejects.toThrow('Unexpected server response: 404')
  await expect(connect(value, 'http://localhost:16270')).rejects.toThrow('Unexpected server response: 401')
  const connection = await connect(value)
  await attachReady(connection)
  await expect(connect(value)).rejects.toThrow('Unexpected server response: 401')
  expect(startTerminal).toHaveBeenCalledExactlyOnceWith('/project', cols, rows)
  const data = Buffer.from('中文')
  connection.ws.send(data)
  connection.send({ type: 'resize', cols: 100, rows: 32 })
  await vi.waitFor(() => expect(pty.resize).toHaveBeenCalledWith(100, 32))
  expect(pty.write).toHaveBeenCalledExactlyOnceWith(data)
})

it('断线后保留 Shell，只补发指定序号之后的输出；显式关停幂等', async () => {
  const { ticket, connect, close, log, pty, output } = await fixture()
  const value = await ticket()
  const first = await connect(value)
  await attachReady(first)
  output('已渲染')
  await vi.waitFor(() => expect(first.events.at(-1)).toEqual({ type: 'output', seq: 1, data: '已渲染' }))
  first.send({ type: 'ack', seq: 1 })
  first.ws.terminate()
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'Terminal', 'terminal.lifecycle', expect.objectContaining({
    reason: 'peer_closed', terminalId: value.terminalId,
  })))
  expect(pty.kill).not.toHaveBeenCalled()
  output('离线输出')
  const next = await ticket(resumeInput(value, 1))
  expect(accessOf(next)).toEqual(accessOf(value))
  expect(next.ticket).not.toBe(value.ticket)
  const resumed = await connect(next)
  await attachReady(resumed)
  expect(resumed.events).toEqual([{ type: 'output', seq: 2, data: '离线输出' }, { type: 'ready' }])
  expect(startTerminal).toHaveBeenCalledTimes(1)
  expect((await close(value)).json().data).toBeNull()
  expect((await close(value)).statusCode).toBe(200)
  expect(pty.kill).toHaveBeenCalledTimes(1)
})

it('补发超出缓冲时报告缺口，按渲染序号限流并继续补发至 ready', async () => {
  const { ticket, connect, output, log } = await fixture()
  const value = await ticket()
  const first = await connect(value)
  await attachReady(first)
  first.ws.terminate()
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'Terminal', 'terminal.lifecycle', expect.objectContaining({ reason: 'peer_closed' })))
  const block = 'x'.repeat(8192)
  output(block.repeat(40))
  const resumed = await connect(await ticket(resumeInput(value)))
  await vi.waitFor(() => expect(resumed.events.at(-1)).toEqual({ type: 'output', seq: 24, data: block }))
  expect(resumed.events[0]).toEqual({ type: 'gap', afterSeq: 8 })
  expect(resumed.events).not.toContainEqual({ type: 'ready' })
  resumed.send({ type: 'ack', seq: 24 })
  await attachReady(resumed)
  const outputSeqs = resumed.events.flatMap(event => event.type === 'output' ? [event.seq] : [])
  expect(outputSeqs).toEqual(Array.from({ length: 32 }, (_, i) => i + 9))
})

it('慢客户端 ACK 后恢复读取；重新连接可读取脱连期间的退出状态但不会新建 Shell', async () => {
  const { ticket, connect, pty, output, exit, log } = await fixture()
  const value = await ticket()
  const first = await connect(value)
  await attachReady(first)
  const block = 'x'.repeat(8192)
  output(block.repeat(16))
  expect(pty.pause).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(first.events.at(-1)).toEqual({ type: 'output', seq: 16, data: block }))
  first.send({ type: 'ack', seq: 16 })
  await vi.waitFor(() => expect(pty.resume).toHaveBeenCalledTimes(1))
  first.ws.terminate()
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'Terminal', 'terminal.lifecycle', expect.objectContaining({ reason: 'peer_closed' })))
  output('退出前最后一行')
  exit(7)
  const resumed = await connect(await ticket(resumeInput(value, 16)))
  await vi.waitFor(() => expect(resumed.events.at(-1)).toEqual({ type: 'exit', code: 7 }))
  expect(resumed.events).toEqual([{ type: 'output', seq: 17, data: '退出前最后一行' }, { type: 'exit', code: 7 }])
  expect(pty.kill).not.toHaveBeenCalled()
  expect(startTerminal).toHaveBeenCalledTimes(1)
})

it('重试时未确认 ready 不会延长脱连期限；到期后拒绝恢复并只回收一次', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { ticket, connect, issue, pty, log } = await fixture()
  const value = await ticket()
  const first = await connect(value)
  // 模拟初次 ready 在传输中丢失：不确认附着，仍应找回已创建的 PTY。
  first.ws.terminate()
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'Terminal', 'terminal.lifecycle', expect.objectContaining({ reason: 'peer_closed' })))
  now += TERMINAL_DETACHED_TTL_MS - 10_000
  const resumed = await connect(await ticket(resumeInput(value)))
  await vi.waitFor(() => expect(resumed.events).toContainEqual({ type: 'ready' }))
  expect(startTerminal).toHaveBeenCalledTimes(1)
  now += 10_001
  const ended = await issue(resumeInput(value))
  expect(ended.statusCode).toBe(410)
  expect(ended.json().code).toBe(52503)
  expect(pty.kill).toHaveBeenCalledTimes(1)
})

it('终端归属绑定来源、同一次登录和恢复凭据；正常续期不断开，注销撤销在途票据', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { app, ticket, issue, connect, close, login, pty } = await fixture()
  const original = { authorization: login(60), origin }
  const value = await ticket(input, original)
  const first = await connect(value)
  await attachReady(first)
  expect((await issue(resumeInput(value), { ...original, origin: 'http://localhost:16270' })).statusCode).toBe(403)
  expect((await issue({ ...resumeInput(value), resumeToken: 'i'.repeat(43) }, original)).statusCode).toBe(403)
  const anotherLogin = { authorization: login(), origin }
  expect((await issue(resumeInput(value), anotherLogin)).statusCode).toBe(403)
  expect((await close(value, anotherLogin)).statusCode).toBe(403)
  now += 30_000
  const renew = await app.inject({ method: 'POST', url: '/v1/auth/session/renew', headers: original, payload: {} })
  expect(renew.statusCode).toBe(200)
  const renewed = { authorization: `Bearer ${renew.json().data.token as string}`, origin }
  now += 31_000
  first.send({ type: 'probe', id: 1 })
  await vi.waitFor(() => expect(first.events.at(-1)).toEqual({ type: 'pong', id: 1 }))
  const unused = await ticket(resumeInput(value), renewed)
  const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: renewed, payload: {} })
  expect(logout.statusCode).toBe(200)
  expect(pty.kill).toHaveBeenCalledTimes(1)
  await expect(connect(unused)).rejects.toThrow('Unexpected server response: 401')
})

it('名额用满后仍可为已有终端签恢复票据，关停时回收保留的 PTY', async () => {
  const { app, ticket, issue, connect, pty, log } = await fixture()
  const value = await ticket()
  const connection = await connect(value)
  await attachReady(connection)
  connection.ws.terminate()
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'Terminal', 'terminal.lifecycle', expect.objectContaining({ reason: 'peer_closed' })))
  for (let i = 0; i < 11; i++) await ticket()
  expect((await issue()).statusCode).toBe(429)
  expect((await ticket(resumeInput(value))).terminalId).toBe(value.terminalId)
  expect(pty.kill).not.toHaveBeenCalled()
  await app.close()
  apps.splice(apps.indexOf(app), 1)
  expect(pty.kill).toHaveBeenCalledTimes(1)
})

class SessionSocket extends EventEmitter {
  readonly OPEN = 1
  readyState = this.OPEN
  bufferedAmount = 0
  ping = vi.fn()
  send = vi.fn()
  close = vi.fn()
  terminate = vi.fn()
  get socket(): WebSocket { return this as unknown as WebSocket }
}

it('容忍单次丢 Pong；代次切换后旧连接的消息和关闭不影响新连接', () => {
  const { pty } = ptyStub()
  const log = vi.fn()
  const terminal = new WorkspaceTerminalSession('/project', {
    checkAuthorization: () => undefined, onExit: vi.fn(), onClose: vi.fn(), log,
  }, Date.now() + 60_000)
  const first = new SessionSocket()
  terminal.attach(first.socket, 'first', { cols, rows, afterSeq: 0 })
  terminal.tick(Date.now())
  terminal.tick(Date.now())
  expect(first.terminate).not.toHaveBeenCalled()
  first.emit('pong')
  terminal.tick(Date.now())
  expect(first.ping).toHaveBeenCalledTimes(3)
  const resumed = new SessionSocket()
  terminal.attach(resumed.socket, 'resumed', { cols, rows, afterSeq: 0 })
  expect(first.terminate).toHaveBeenCalledTimes(1)
  first.emit('close')
  first.emit('message', Buffer.from('旧连接'), true)
  resumed.emit('message', Buffer.from('新连接'), true)
  expect(pty.write).toHaveBeenCalledExactlyOnceWith(Buffer.from('新连接'))
  for (let i = 0; i < 4; i++) terminal.tick(Date.now())
  expect(resumed.ping).toHaveBeenCalledTimes(3)
  expect(resumed.terminate).toHaveBeenCalledTimes(1)
  expect(log).toHaveBeenCalledWith('heartbeat_timeout', 'resumed', expect.any(Number))
  expect(pty.kill).not.toHaveBeenCalled()
  terminal.close('shutdown')
  expect(pty.kill).toHaveBeenCalledTimes(1)
})

it('只向 PTY 传递交互环境，替换工作目录并隔离服务凭据', () => {
  const env = terminalEnvironment({ PATH: '/bin', PWD: '/old', KEIKO_GATEWAY_TOKEN: 'test', MODEL_API_KEY: 'test' }, '/project')
  expect(env).toEqual({ PATH: '/bin', PWD: '/project', TERM: 'xterm-256color', COLORTERM: 'truecolor' })
})
