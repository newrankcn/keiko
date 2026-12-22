import { Socket } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, expect, it, vi } from 'vitest'
import { TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX, type TerminalEvent } from '@keiko/protocol/gateway'
import { createGatewayTokenPrincipal } from '../src/infrastructure/rbac/auth-service.js'
import { startTerminal, terminalEnvironment } from '../src/infrastructure/terminal.js'
import { buildServer, type ServerDependencies } from '../src/transport/http/server.js'

vi.mock('../src/infrastructure/terminal.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/infrastructure/terminal.js')>(), startTerminal: vi.fn(),
}))

const apps: FastifyInstance[] = []
const sockets: Socket[] = []
const origin = 'http://127.0.0.1:16270'
const authorization = 'Bearer test-admin'
const input = { agentId: 'main', sessionId: 'session', path: '/project', cols: 80, rows: 24 }

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const app of apps.splice(0)) await app.close()
  vi.resetAllMocks()
})

/** 只替换身份、目录存储和原生 PTY；经真实 Fastify 认证钩子及内存 WebSocket 通道交互。 */
async function fixture() {
  const principal = createGatewayTokenPrincipal()
  const session = { agentId: 'main', projectId: 'project', workDirectory: null as string | null, permissionMode: 'auto' }
  const authService = {
    authenticateBearerToken: (token: string) => token === 'test-admin' ? principal : null,
    logout: vi.fn(),
  }
  const store = { getSession: async () => ({ ...session }), getProject: async () => ({ directory: '/project' }) }
  const workspaceService = { resolveWorkingDirectory: (directory: string) => directory }
  let emitData!: (data: string) => void
  let emitExit!: (event: { exitCode: number }) => void
  const pty = {
    write: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn(), resize: vi.fn(),
    onData(listener: typeof emitData) { emitData = listener; return { dispose: vi.fn() } },
    onExit(listener: typeof emitExit) { emitExit = listener; return { dispose: vi.fn() } },
  }
  vi.mocked(startTerminal).mockReturnValue(pty as unknown as ReturnType<typeof startTerminal>)
  const app = await buildServer({
    gatewayToken: 'test-admin', allowLocalBrowserDevelopmentOrigins: true,
    authService: authService as unknown as ServerDependencies['authService'],
    store: store as unknown as ServerDependencies['store'],
    workspaceService: workspaceService as unknown as ServerDependencies['workspaceService'],
    runtime: {} as ServerDependencies['runtime'],
    agentConfig: { id: 'main', workspace: '/agent', accessMode: 'auto' } as ServerDependencies['agentConfig'],
  })
  apps.push(app)
  const issue = (payload = input, headers: Record<string, string> = { authorization, origin }) => app.inject({
    method: 'POST', url: '/v1/terminal/tickets', headers, payload,
  })
  const ticket = async () => {
    const response = await issue()
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    return response.json().data.ticket as string
  }
  const events: TerminalEvent[] = []
  const connect = (value: string, source = origin) => {
    const socket = new Socket()
    sockets.push(socket)
    return app.injectWS('/v1/terminal/stream', { socket, headers: {
      origin: source, 'sec-websocket-protocol': TERMINAL_PROTOCOL + ', ' + TERMINAL_TICKET_PREFIX + value,
    } }, { onInit(ws) { ws.on('message', data => events.push(JSON.parse(data.toString()))) } })
  }
  return { app, issue, ticket, connect, principal, session, pty, events,
    output: (data: string) => emitData(data), exit: (exitCode: number) => emitExit({ exitCode }) }
}

it('只为已认证管理员和受信来源签发票据，不接受附带命令、伪造目录或异常尺寸', async () => {
  const { issue, principal } = await fixture()
  expect((await issue(input, { origin })).statusCode).toBe(401)
  expect((await issue(input, { authorization })).statusCode).toBe(403)
  expect((await issue({ ...input, path: '/other' })).statusCode).toBe(403)
  expect((await issue({ ...input, cols: 0 })).statusCode).toBe(400)
  const unexpected = { ...input, command: 'unexpected' }
  expect((await issue(unexpected)).statusCode).toBe(400)
  principal.isAdmin = false
  expect((await issue()).statusCode).toBe(403)
  expect(startTerminal).not.toHaveBeenCalled()
})

it('签发后切换会话目录、访问模式或撤销管理员身份，旧票据不能创建进程', async () => {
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

it('票据绑定来源且只消费一次，二进制输入和尺寸发往独占 PTY，断开只回收一次', async () => {
  const { ticket, connect, pty, events } = await fixture()
  const value = await ticket()
  await expect(connect(value, 'http://localhost:16270')).rejects.toThrow('Unexpected server response: 401')
  const ws = await connect(value)
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'ready' }))
  await expect(connect(value)).rejects.toThrow('Unexpected server response: 401')
  expect(startTerminal).toHaveBeenCalledExactlyOnceWith('/project', 80, 24)
  const data = Buffer.from('中文')
  ws.send(data)
  ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 32 }))
  await vi.waitFor(() => expect(pty.resize).toHaveBeenCalledWith(100, 32))
  expect(pty.write).toHaveBeenCalledExactlyOnceWith(data)
  ws.terminate()
  await vi.waitFor(() => expect(pty.kill).toHaveBeenCalledTimes(1))
})

it('慢客户端在确认渲染后恢复输出，正常退出保留退出码且不会重复终止 Shell', async () => {
  const { ticket, connect, pty, output, exit, events } = await fixture()
  const ws = await connect(await ticket())
  const data = 'x'.repeat(128 * 1024)
  output(data)
  expect(pty.pause).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: 'output', data }))
  ws.send(JSON.stringify({ type: 'ack', length: data.length }))
  await vi.waitFor(() => expect(pty.resume).toHaveBeenCalledTimes(1))
  exit(7)
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: 'exit', code: 7 }))
  expect(pty.kill).not.toHaveBeenCalled()
})

it('当前凭据注销时同时关闭已打开的终端并撤销未使用票据', async () => {
  const { app, ticket, connect, pty } = await fixture()
  await connect(await ticket())
  const unused = await ticket()
  const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { authorization }, payload: {} })
  expect(logout.statusCode).toBe(200)
  await vi.waitFor(() => expect(pty.kill).toHaveBeenCalledTimes(1))
  await expect(connect(unused)).rejects.toThrow('Unexpected server response: 401')
})

it('只向 PTY 传递交互环境，替换旧工作目录并隔离服务凭据', () => {
  const env = terminalEnvironment({ PATH: '/bin', PWD: '/old', KEIKO_GATEWAY_TOKEN: 'test', MODEL_API_KEY: 'test' }, '/project')
  expect(env).toEqual({ PATH: '/bin', PWD: '/project', TERM: 'xterm-256color', COLORTERM: 'truecolor' })
})

it('统一流式前缀 /v1/streams/terminal 与旧路径共享相同票据与鉴权行为', async () => {
  const { app, ticket, pty } = await fixture()
  const value = await ticket()
  const socket = new Socket()
  sockets.push(socket)
  const events: TerminalEvent[] = []
  const ws = await app.injectWS('/v1/streams/terminal', {
    socket,
    headers: { origin, 'sec-websocket-protocol': TERMINAL_PROTOCOL + ', ' + TERMINAL_TICKET_PREFIX + value },
  }, { onInit(conn) { conn.on('message', data => events.push(JSON.parse(data.toString()))) } })
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'ready' }))
  ws.terminate()
  await vi.waitFor(() => expect(pty.kill).toHaveBeenCalledTimes(1))
})
