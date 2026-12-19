import type { DirectoryAccessContext } from './index.js'

/** 工作区终端仅接受已选目录与初始网格；Shell 和环境由宿主决定。 */
export interface TerminalOpenInput extends DirectoryAccessContext {
  agentId: string
  path: string
  cols: number
  rows: number
}

/** 仅用于一次同源 WebSocket 握手，不应写入 URL 或持久化。 */
export interface TerminalTicket { ticket: string }

export const TERMINAL_PROTOCOL = 'keiko.terminal.v1'
export const TERMINAL_TICKET_PREFIX = 'keiko.terminal.ticket.'
export const TERMINAL_INPUT_BYTES = 16 * 1024
export const TERMINAL_MAX_COLS = 500
export const TERMINAL_MAX_ROWS = 250

/** 二进制帧为用户输入；文本帧仅允许调整网格和确认已渲染的 UTF-16 长度。 */
export type TerminalControl =
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ack'; length: number }

/** 每条连接独占一个 PTY。退出后保留客户端滚动区，不自动重启或重放输入。 */
export type TerminalEvent =
  | { type: 'ready' }
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number; signal?: number }
  | { type: 'error'; message: string }
