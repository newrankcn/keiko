import { PassThrough } from 'node:stream'
import { vi } from 'vitest'
import type { BrowserEnvironmentDiagnostics } from '@keiko/protocol/gateway'
import { BrowserCdpPipe } from '../../src/infrastructure/browser/cdp-pipe.js'
import type { BrowserDiscovery } from '../../src/infrastructure/browser/environment.js'
import { ManagedBrowser } from '../../src/infrastructure/browser/managed-browser.js'
import { resolveStoragePaths } from '../../src/infrastructure/storage-path.js'

const environment: BrowserEnvironmentDiagnostics = {
  platform: 'darwin', arch: 'arm64', osVersion: '27.0', browser: { product: 'chrome', version: '158.0.0.0' }, issues: [],
}
export const fixtureExecutable = '/example/Chrome'
export const fixtureJpeg = Buffer.from([0xff, 0xd8, 0x65, 0x00, 0xff, 0xd9])

/** 用生产 CDP 管道和页面会话收发固定消息，无需安装或启动 Chrome。 */
export function createManagedBrowserFixture(settings?: ConstructorParameters<typeof ManagedBrowser>[1]) {
  const discover = vi.fn(async (): Promise<BrowserDiscovery> => ({ environment, executable: fixtureExecutable }))
  const cleanup = vi.fn(async (_cdp: BrowserCdpPipe) => undefined)
  const verify = vi.fn(async (_cdp: BrowserCdpPipe) => undefined)
  const commands: Array<{ id: number; method: string; sessionId?: string; params?: unknown }> = []
  const launch = vi.fn(() => {
    const outgoing = new PassThrough()
    const incoming = new PassThrough()
    const send = (value: object) => incoming.write(Buffer.from(JSON.stringify(value) + '\0'))
    outgoing.on('data', (raw: Buffer) => {
      const command = JSON.parse(raw.subarray(0, -1).toString()) as (typeof commands)[number]
      commands.push(command)
      const { id, method, sessionId } = command
      const result = method === 'Target.getTargets'
        ? { targetInfos: [{ type: 'page', targetId: 'page', url: 'about:blank' }] }
        : method === 'Target.attachToTarget' ? { sessionId: 'page-session' } : {}
      queueMicrotask(() => {
        send({ id, sessionId, result })
        if (method === 'Page.startScreencast') {
          send({ method: 'Page.screencastFrame', sessionId, params: {
            sessionId: 1, data: fixtureJpeg.toString('base64'), metadata: { timestamp: 100, deviceWidth: 640, deviceHeight: 480 },
          } })
        }
      })
    })
    const cdp = new BrowserCdpPipe(outgoing, incoming)
    return { cdp, verify: () => verify(cdp), close: async () => { cdp.close(); await cleanup(cdp) } }
  })
  const browser = new ManagedBrowser(resolveStoragePaths(), settings, { discover, launch })
  return { browser, discover, launch, cleanup, verify, commands, environment }
}
