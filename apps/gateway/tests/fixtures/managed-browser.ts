import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { vi } from 'vitest'
import type { BrowserCandidateView, BrowserEnvironmentDiagnostics, BrowserProduct } from '@keiko/protocol/gateway'
import type { LocalBrowserAttachEndpoint } from '../../src/infrastructure/browser/attach.js'
import { BrowserCdpPipe } from '../../src/infrastructure/browser/cdp-pipe.js'
import type { BrowserDiscovery } from '../../src/infrastructure/browser/environment.js'
import { ManagedBrowser } from '../../src/infrastructure/browser/managed-browser.js'
import { resolveStoragePaths } from '../../src/infrastructure/storage-path.js'

export const fixtureExecutable = '/example/Chrome'
export const fixtureEdgeExecutable = '/example/Edge'
export const fixtureJpeg = Buffer.from([0xff, 0xd8, 0x65, 0x00, 0xff, 0xd9])

const defaultCandidate: BrowserCandidateView = {
  id: 'chrome',
  product: 'chrome',
  name: 'Google Chrome',
  version: '158.0.0.0',
  isSystemDefault: true,
  attachReady: false,
  managedReady: true,
}

const environment: BrowserEnvironmentDiagnostics = {
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '27.0',
  browser: { product: 'chrome', version: '158.0.0.0' },
  browsers: [defaultCandidate],
  issues: [],
}

/** 构造模拟 CDP 管道连接，无需安装或启动真实浏览器。 */
function createMockCdpPipe(commands: Array<{ id: number; method: string; sessionId?: string; params?: unknown }>) {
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
  return new BrowserCdpPipe(outgoing, incoming)
}

/** 用生产 CDP 管道和页面会话收发固定消息，默认托管模式并隔离临时数据根目录。 */
export function createManagedBrowserFixture(
  settings?: ConstructorParameters<typeof ManagedBrowser>[1],
  options?: { readonly dataRoot?: string; readonly discovery?: BrowserDiscovery },
) {
  const ownRoot = options?.dataRoot === undefined
    ? mkdtempSync(path.join(tmpdir(), 'keiko-browser-fixture-'))
    : undefined
  const dataRoot = options?.dataRoot ?? ownRoot!
  const defaultDiscovery: BrowserDiscovery = options?.discovery ?? {
    environment,
    candidates: [{ view: defaultCandidate, executable: fixtureExecutable }],
    baseIssues: [],
    interactive: true,
  }
  const discover = vi.fn(async (): Promise<BrowserDiscovery> => defaultDiscovery)
  const cleanup = vi.fn(async (_cdp: BrowserCdpPipe) => undefined)
  const verify = vi.fn(async (_cdp: BrowserCdpPipe) => undefined)
  const attachCleanup = vi.fn(async (_cdp: BrowserCdpPipe) => undefined)
  const commands: Array<{ id: number; method: string; sessionId?: string; params?: unknown }> = []
  const launch = vi.fn((_paths: unknown, _executable: string, _product?: BrowserProduct) => {
    const cdp = createMockCdpPipe(commands)
    return {
      mode: 'managed' as const,
      cdp,
      verify: () => verify(cdp),
      close: async () => { cdp.close(); await cleanup(cdp) },
    }
  })
  const attach = vi.fn((_endpoint: LocalBrowserAttachEndpoint) => {
    const cdp = createMockCdpPipe(commands)
    return {
      mode: 'attach' as const,
      cdp,
      verify: () => verify(cdp),
      close: async () => { cdp.close(); await attachCleanup(cdp) },
    }
  })
  const effectiveSettings = settings?.mode !== undefined || settings?.executablePath !== undefined
    ? settings
    : { mode: 'managed' as const, ...settings }
  const browser = new ManagedBrowser(resolveStoragePaths({ dataRoot }), effectiveSettings, { discover, launch, attach })
  const dispose = () => {
    if (ownRoot) rmSync(ownRoot, { recursive: true, force: true })
  }
  return { browser, discover, launch, attach, cleanup, attachCleanup, verify, commands, environment, dataRoot, dispose }
}
