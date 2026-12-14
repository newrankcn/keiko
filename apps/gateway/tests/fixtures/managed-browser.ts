import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { vi } from 'vitest'
import type {
  BrowserCandidateView, BrowserEnvironmentDiagnostics, BrowserEnvironmentIssue,
  BrowserProduct, BrowserViewport,
} from '@keiko/protocol/gateway'
import { BrowserCdpPipe } from '../../src/infrastructure/browser/cdp-pipe.js'
import type { BrowserDiscovery } from '../../src/infrastructure/browser/environment.js'
import { ManagedBrowser, type ManagedBrowserHost } from '../../src/infrastructure/browser/managed-browser.js'
import type { LaunchManagedBrowserOptions } from '../../src/infrastructure/browser/process.js'
import type { BrowserMedia } from '../../src/infrastructure/browser/selkies-signaling.js'
import { resolveStoragePaths } from '../../src/infrastructure/storage-path.js'

export const fixtureExecutable = '/example/Chrome'
export const fixtureEdgeExecutable = '/example/Edge'

const defaultCandidate: BrowserCandidateView = {
  id: 'chrome',
  product: 'chrome',
  name: 'Google Chrome',
  version: '158.0.0.0',
  isSystemDefault: true,
}

const environment: BrowserEnvironmentDiagnostics = {
  platform: 'linux',
  arch: 'x64',
  osVersion: '6.8.0',
  videoCodecs: ['h264'],
  selkies: { version: '2.3.0', udpPort: 21000, publicPort: 443 },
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
    queueMicrotask(() => send({ id, sessionId, result }))
  })
  return new BrowserCdpPipe(outgoing, incoming)
}

/** 构造默认 Selkies 原生 Wayland 媒体替身，支持启动视口与动态 resize。 */
export function createMockBrowserMedia(initialViewport: BrowserViewport): BrowserMedia {
  let viewport = { width: initialViewport.width, height: initialViewport.height }
  return {
    async start() {
      return {
        runtimeDir: '/tmp/keiko-rtc-fixture',
        waylandDisplay: 'wayland-0',
        width: viewport.width,
        height: viewport.height,
      }
    },
    connect() {
      return { receive: () => undefined, close: () => undefined }
    },
    async resize(next) {
      viewport = { width: next.width, height: next.height }
      return viewport
    },
    async close() {
      return undefined
    },
  }
}

/** 用生产 CDP 管道、模拟 Selkies 原生 Wayland 媒体和页面会话收发固定消息，隔离临时数据根目录。 */
export function createManagedBrowserFixture(
  settings?: ConstructorParameters<typeof ManagedBrowser>[1],
  options?: {
    readonly dataRoot?: string
    readonly discovery?: BrowserDiscovery
    readonly createMedia?: ManagedBrowserHost['createMedia']
    readonly listeningPort?: () => number
  },
) {
  const ownRoot = options?.dataRoot === undefined
    ? mkdtempSync(path.join(tmpdir(), 'keiko-browser-fixture-'))
    : undefined
  const dataRoot = options?.dataRoot ?? ownRoot!
  const defaultDiscovery: BrowserDiscovery = options?.discovery ?? {
    environment,
    selkies: { executable: '/example/selkies', udpPort: 21000, publicIp: '203.0.113.10', publicPort: 443 },
    candidates: [{ view: defaultCandidate, executable: fixtureExecutable }],
    baseIssues: [],
    interactive: true,
  }
  const discover = vi.fn(async (): Promise<BrowserDiscovery> => defaultDiscovery)
  const cleanup = vi.fn(async (_cdp: BrowserCdpPipe) => undefined)
  const verify = vi.fn(async (_cdp: BrowserCdpPipe) => undefined)
  const commands: Array<{ id: number; method: string; sessionId?: string; params?: unknown }> = []
  const launch = vi.fn((
    _paths: unknown,
    _executable: string,
    _product: BrowserProduct,
    _launchOptions?: LaunchManagedBrowserOptions,
  ) => {
    const cdp = createMockCdpPipe(commands)
    return {
      cdp,
      verify: () => verify(cdp),
      close: async () => { cdp.close(); await cleanup(cdp) },
    }
  })
  let failMedia: ((issue?: BrowserEnvironmentIssue) => void) | undefined
  const createMedia: NonNullable<ManagedBrowserHost['createMedia']> = (target, initialViewport, failed) => {
    failMedia = (issue = 'video-capture-failed') => failed(issue)
    return options?.createMedia
      ? options.createMedia(target, initialViewport, failed)
      : createMockBrowserMedia(initialViewport)
  }
  const browser = new ManagedBrowser(resolveStoragePaths({ dataRoot }), settings, {
    discover, launch, createMedia,
  }, undefined, options?.listeningPort)
  const dispose = () => {
    if (ownRoot) rmSync(ownRoot, { recursive: true, force: true })
  }
  return {
    browser, discover, launch, cleanup, verify, commands, environment, dataRoot, dispose,
    failVideo: (issue?: BrowserEnvironmentIssue) => failMedia?.(issue),
  }
}
