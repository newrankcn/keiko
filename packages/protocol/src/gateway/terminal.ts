import type { DirectoryAccessContext } from './index.js'

/** 工作区终端仅接受已选目录与初始网格；Shell 和环境由宿主决定。 */
export interface TerminalOpenInput extends DirectoryAccessContext {
  agentId: string
  path: string
  cols: number
  rows: number
}

/** 同一页面重新附着或关闭终端所需的凭据，仅保存在内存中。 */
export interface TerminalSessionAccess {
  terminalId: string
  resumeToken: string
}

/** 使用 xterm 已渲染的最后一个输出序号恢复，0 表示尚未渲染任何输出。 */
export interface TerminalResumeInput extends TerminalSessionAccess {
  afterSeq: number
  cols: number
  rows: number
}

/** 首次申请创建待附着记录，恢复申请必须引用已有记录。 */
export type TerminalTicketInput = TerminalOpenInput | TerminalResumeInput

/** 短时、绑定来源的一次性握手票据，附带同页恢复标识。 */
export interface TerminalTicket extends TerminalSessionAccess { ticket: string }

export const TERMINAL_PROTOCOL = 'keiko.terminal.v1'
export const TERMINAL_TICKET_PREFIX = 'keiko.terminal.ticket.'
export const TERMINAL_INPUT_BYTES = 16 * 1024
export const TERMINAL_MAX_COLS = 500
export const TERMINAL_MAX_ROWS = 250
export const TERMINAL_DETACHED_TTL_MS = 5 * 60_000

/** 二进制帧为用户输入。文本帧用于网格、渲染确认和存活探测。 */
export type TerminalControl =
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ack'; seq: number }
  | { type: 'probe'; id: number }
  | { type: 'attached' }

/** 服务端终止当前连接的业务原因。 */
export const TERMINAL_ERROR_CODES = [
  'TERMINAL_START_FAILED', 'TERMINAL_SESSION_ENDED', 'TERMINAL_PROTOCOL_ERROR',
  'GATEWAY_AUTH_INVALID', 'GATEWAY_NOT_READY', 'PERMISSION_DENIED',
] as const
export type TerminalErrorCode = typeof TERMINAL_ERROR_CODES[number]

/** 输出和缺口可在 ready 前到达。ready 表示补发已发送且允许输入。 */
export type TerminalEvent =
  | { type: 'ready' }
  | { type: 'output'; seq: number; data: string }
  | { type: 'gap'; afterSeq: number }
  | { type: 'pong'; id: number }
  | { type: 'exit'; code: number; signal?: number }
  | { type: 'error'; code: TerminalErrorCode; message: string }
