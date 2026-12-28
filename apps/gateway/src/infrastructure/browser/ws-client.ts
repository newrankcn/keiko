import { createRequire } from 'node:module'
import type WebSocket from 'ws'

/** 加载与 @fastify/websocket 同源的 ws 客户端；服务包打包态由构建插件直接内联同一模块。 */
export function loadWsClient(): typeof WebSocket {
  const plugin = createRequire(import.meta.url).resolve('@fastify/websocket')
  return createRequire(plugin)('ws') as typeof WebSocket
}
