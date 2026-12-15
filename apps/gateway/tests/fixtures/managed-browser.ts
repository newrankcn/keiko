import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'
import type {
  BrowserCandidateView, BrowserEnvironmentDiagnostics, BrowserEnvironmentIssue,
  BrowserProduct, BrowserViewport,
} from '@keiko/protocol/gateway'
import type { BrowserDiscovery } from '../../src/infrastructure/browser/environment.js'
import { ManagedBrowser, type ManagedBrowserHost } from '../../src/infrastructure/browser/managed-browser.js'
import type { LaunchManagedBrowserOptions, OwnedBrowserProcess } from '../../src/infrastructure/browser/process.js'
import type { BrowserMedia, MediaControlEventCallbacks } from '../../src/infrastructure/browser/selkies-stream.js'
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
  selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
  browser: { product: 'chrome', version: '158.0.0.0' },
  browsers: [defaultCandidate],
  issues: [],
}

/** 仅测试使用：每次验证独立签发信号，不能用同一代信号恢复后续实例。 */
export const mockRestrictionVerifier: NonNullable<ManagedBrowserHost['restrictionVerifier']> =
  () => async () => new AbortController().signal

/** 测试用可触发退出的托管浏览器进程句柄。 */
export interface MockOwnedBrowserProcess extends OwnedBrowserProcess {
  readonly abort: (reason?: unknown, detail?: Readonly<Record<string, unknown>>) => void
}

/** 构造默认 Selkies 原生 Wayland 媒体替身，支持启动视口、输入收集、事件回调与动态 resize。 */
export function createMockBrowserMedia(
  initialViewport: BrowserViewport,
  inputCommands: string[] = [],
  onControlCallbacks?: (callbacks?: MediaControlEventCallbacks) => void,
): BrowserMedia {
  let viewport = { width: initialViewport.width, height: initialViewport.height }
  return {
    async start() {
      return {
        runtimeDir: '/tmp/keiko-ws-fixture',
        waylandDisplay: 'wayland-0',
        width: viewport.width,
        height: viewport.height,
      }
    },
    attachViewer(callbacks) {
      callbacks.onStats?.({ type: 'stats', targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 1 })
      return { ackFrame: () => undefined, close: () => undefined }
    },
    setControlEventCallbacks(callbacks) {
      onControlCallbacks?.(callbacks)
    },
    async sendInput(commands) {
      inputCommands.push(...commands)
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

/** 构造模拟浏览器进程与 Selkies 原生 Wayland 媒体替身，隔离临时数据根目录。 */
export function createManagedBrowserFixture(
  settings?: ConstructorParameters<typeof ManagedBrowser>[1],
  options?: {
    readonly dataRoot?: string
    readonly discovery?: BrowserDiscovery
    readonly createMedia?: ManagedBrowserHost['createMedia']
    readonly restrictionVerifier?: ManagedBrowserHost['restrictionVerifier']
  },
) {
  const ownRoot = options?.dataRoot === undefined
    ? mkdtempSync(path.join(tmpdir(), 'keiko-browser-fixture-'))
    : undefined
  const dataRoot = options?.dataRoot ?? ownRoot!
  const defaultDiscovery: BrowserDiscovery = options?.discovery ?? {
    environment,
    selkies: { executable: '/example/selkies' },
    candidates: [{ view: defaultCandidate, executable: fixtureExecutable }],
    baseIssues: [],
    interactive: true,
  }
  const discover = vi.fn(async (): Promise<BrowserDiscovery> => defaultDiscovery)
  const cleanup = vi.fn(async () => undefined)
  const verify = vi.fn<OwnedBrowserProcess['verify']>(async () => ({
    version: '158.0.0.0', language: 'zh_CN.UTF-8', profile: 'reused', sandbox: 'unconfirmed',
  }))
  const readCompositing = vi.fn<NonNullable<OwnedBrowserProcess['readCompositing']>>(async () => 'unknown')
  const inputCommands: string[] = []
  let controlCallbacks: MediaControlEventCallbacks | undefined
  const launch = vi.fn((
    _paths: unknown,
    _executable: string,
    _product: BrowserProduct,
    _launchOptions?: LaunchManagedBrowserOptions,
  ): MockOwnedBrowserProcess => {
    const controller = new AbortController()
    let failureDetail: Readonly<Record<string, unknown>> | undefined
    return {
      signal: controller.signal,
      get failureDetail() { return failureDetail },
      abort(reason = new Error('Chrome 调试管道已关闭'), detail: Readonly<Record<string, unknown>> = { stage: 'closed' }) {
        failureDetail = detail
        if (!controller.signal.aborted) controller.abort(reason)
      },
      verify: () => verify(), readCompositing,
      close: async () => {
        if (!controller.signal.aborted) controller.abort(new Error('closed'))
        await cleanup()
      },
    }
  })
  let failMedia: ((issue?: BrowserEnvironmentIssue) => void) | undefined
  const createMedia: NonNullable<ManagedBrowserHost['createMedia']> = (target, initialViewport, failed) => {
    failMedia = (issue = 'video-capture-failed') => failed(issue)
    return options?.createMedia
      ? options.createMedia(target, initialViewport, failed)
      : createMockBrowserMedia(initialViewport, inputCommands, callbacks => { controlCallbacks = callbacks })
  }
  const browser = new ManagedBrowser(resolveStoragePaths({ dataRoot }), settings, {
    discover, launch, createMedia, restrictionVerifier: options?.restrictionVerifier ?? mockRestrictionVerifier,
  })
  const dispose = () => {
    if (ownRoot) rmSync(ownRoot, { recursive: true, force: true })
  }
  return {
    browser, discover, launch, cleanup, verify, readCompositing, inputCommands, environment, dataRoot, dispose,
    failVideo: (issue?: BrowserEnvironmentIssue) => failMedia?.(issue),
    emitCursor: (cursor: Parameters<NonNullable<MediaControlEventCallbacks['onCursor']>>[0]) => controlCallbacks?.onCursor?.(cursor),
    emitClipboard: (text: string) => controlCallbacks?.onClipboard?.(text),
  }
}
