import type { BrowserProduct } from '@keiko/protocol/gateway'
import { BrowserAccessError } from './access.js'
import { BrowserCdpSocket, buildLoopbackCdpUrl } from './cdp-socket.js'
import type { OwnedBrowserProcess } from './process.js'

const ATTACH_CONSENT_TIMEOUT_MS = 30_000
const SUPPORTED_PRODUCT = /^(?:Chrome|Edg)\/(\d+)(?:\.\d+){3}$/

/** 已通过本机 DevToolsActivePort 校验的直连端点，不暴露给客户端。 */
export interface LocalBrowserAttachEndpoint {
  readonly product: BrowserProduct
  readonly port: number
  readonly wsPath: string
}

/**
 * 零复制直连宿主机正在运行的 Chromium 浏览器。
 * verify() 为浏览器原生授权弹窗预留 30 秒；close() 仅关闭 WebSocket，绝不结束宿主浏览器进程。
 */
export function attachLocalBrowser(endpoint: LocalBrowserAttachEndpoint): OwnedBrowserProcess {
  let cdp: BrowserCdpSocket
  try {
    cdp = new BrowserCdpSocket(buildLoopbackCdpUrl(endpoint.port, endpoint.wsPath))
  } catch {
    throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
  }
  return {
    mode: 'attach',
    cdp,
    async verify() {
      const info = await cdp.send<{ product?: string }>('Browser.getVersion', undefined, undefined, {
        timeoutMs: ATTACH_CONSENT_TIMEOUT_MS,
      })
      const match = info.product ? SUPPORTED_PRODUCT.exec(info.product) : null
      if (!match || Number(match[1]) < 136) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    },
    async close() {
      // 直连模式严禁发送 Browser.close 或终止系统进程，仅断开本侧调试会话。
      cdp.close()
    },
  }
}
