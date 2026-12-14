/** 支持的 Chromium 浏览器产品标识。 */
export type BrowserProduct = 'chrome' | 'edge' | 'chromium'

/** 内置托管浏览器预设下载源：china 为国内镜像，global 为 Google 官方源。 */
export type BrowserDownloadSource = 'china' | 'global'

/** 内置托管浏览器在线安装任务状态。 */
export type BrowserInstallStatus = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'failed'

/** 托管浏览器使用 Selkies 原生 Wayland + WebSocket 推流；保留字段以便协议版本校验与历史配置兼容。 */
export type BrowserVideoBackend = 'selkies'

/** 托管浏览器默认总出口带宽硬上限（kbps，对应 5 Mbps）及允许配置区间。 */
export const BROWSER_SELKIES_DEFAULT_MAX_BITRATE_KBPS = 5000
export const BROWSER_SELKIES_MIN_BITRATE_KBPS = 500
export const BROWSER_SELKIES_MAX_BITRATE_KBPS = 20_000

/** Selkies 原生 Wayland + WebSocket 可选宿主配置；省略整段即可零配置启动。 */
export interface BrowserSelkiesSettings {
  readonly executablePath?: string
  /** 托管浏览器总公网出口带宽硬上限（kbps），默认 5000（5 Mbps）；多人观看时自动均分视频上限。 */
  readonly maxBitrateKbps?: number
}

/** 托管浏览器的可选宿主配置；省略时按系统默认与本机探测自动选择，修改后重启生效。 */
export interface BrowserSettings {
  readonly enabled?: boolean
  readonly videoBackend?: BrowserVideoBackend
  readonly selkies?: BrowserSelkiesSettings
  /** 兼容浏览器的宿主机绝对路径；显式值不可用时不自动改选其他程序。 */
  readonly executablePath?: string
  /** 预设首选浏览器产品；省略时优先匹配系统默认 Chromium 浏览器。 */
  readonly product?: BrowserProduct
  /** 无画面连接及租约时的回收等待分钟数；默认 30，0 禁用空闲回收。 */
  readonly idleShutdownMinutes?: number
  /** 内置托管浏览器默认下载源预设；省略时默认启用国内镜像，界面开关可在线覆盖。 */
  readonly downloadSource?: BrowserDownloadSource
  /** 可选自定义下载镜像根（仅允许 HTTPS，无凭据）；设置后覆盖预设源地址。 */
  readonly downloadBaseUrl?: string
}

/** 托管实例的进程状态；环境就绪只表示可尝试启动，不代表已运行。 */
export type BrowserProcessStatus = 'unavailable' | 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

/** 面向控制台的环境诊断原因，不包含命令行、任意宿主路径或原始浏览器错误。 */
export type BrowserEnvironmentIssue =
  | 'unsupported-platform'
  | 'platform-unverified'
  | 'browser-not-found'
  | 'executable-invalid'
  | 'browser-incompatible'
  | 'interactive-session-required'
  | 'selkies-not-found'
  | 'selkies-version-unsupported'
  | 'selkies-start-failed'
  | 'video-capture-unavailable'
  | 'video-capture-failed'
  | 'sandbox-unavailable'
  | 'missing-shared-libraries'

/** 宿主机已发现的兼容浏览器候选；不暴露可执行文件路径或用户目录。 */
export interface BrowserCandidateView {
  /** 稳定候选标识，如 edge / chrome / managed-chrome / custom。 */
  readonly id: string
  readonly product: BrowserProduct
  /** 面向控制台的展示名称，如 Microsoft Edge / Google Chrome。 */
  readonly name: string
  readonly version: string
  /** 是否为宿主机操作系统当前的默认浏览器。 */
  readonly isSystemDefault: boolean
  /** 是否为 Keiko 内置在线安装托管的独立浏览器。 */
  readonly managed?: boolean
}

/** 当前持久化并生效的默认浏览器选择。 */
export interface BrowserSelectionView {
  /** 当前选中的浏览器候选 ID；尚未探测或无可用候选时为 null。 */
  readonly browserId: string | null
}

/** 在线切换默认浏览器；仅在未运行态允许修改。 */
export interface UpdateBrowserSelectionInput {
  readonly browserId: string
}

/** Gateway 主机的探测快照；Linux 安装文案须同时匹配发行版、版本和架构。 */
export interface BrowserEnvironmentDiagnostics {
  readonly platform: 'win32' | 'darwin' | 'linux' | 'other'
  readonly arch: string
  readonly osVersion: string | null
  readonly distribution?: { readonly id: string; readonly versionId: string }
  readonly browser: { readonly product: BrowserProduct; readonly version: string } | null
  /** 宿主机已探测到的全部兼容 Chromium 浏览器（按系统默认优先排序）。 */
  readonly browsers: readonly BrowserCandidateView[]
  /** 宿主支持的画面编码。空数组表示当前无法确认 H.264 采集能力。 */
  readonly videoCodecs: readonly BrowserStreamCodec[]
  /** 仅暴露部署诊断所需的版本与总带宽硬上限。 */
  readonly selkies?: { readonly version: string | null; readonly maxBitrateKbps: number }
  /** Linux 探测到缺失的系统共享库名称列表（脱敏，不含宿主路径）。 */
  readonly missingLibraries?: readonly string[]
  readonly issues: readonly BrowserEnvironmentIssue[]
}

/** 内置托管浏览器（Chrome for Testing Stable）的安装状态与进度快照；不暴露宿主路径或私有镜像 URL。 */
export interface BrowserInstallStateView {
  readonly status: BrowserInstallStatus
  /** 当前安装中或已保存的预设下载源。 */
  readonly source: BrowserDownloadSource
  /** Gateway 是否通过配置指定了自定义下载镜像根。 */
  readonly customSourceConfigured: boolean
  /** 当前宿主平台是否支持内置托管浏览器安装。 */
  readonly supported: boolean
  /** 锁定目标版本号；当前平台不支持时为 null。 */
  readonly targetVersion: string | null
  /** 锁定目标安装包字节大小；当前平台不支持时为 null。 */
  readonly targetBytes: number | null
  /** 当前已安装的内置托管浏览器版本；未安装时为 null。 */
  readonly installedVersion: string | null
  /** 下载进度百分比（0–100）；非下载阶段为 null。 */
  readonly progress: number | null
  readonly downloadedBytes: number | null
  readonly totalBytes: number | null
  /** 最近一次安装失败的稳定错误码。 */
  readonly errorCode: string | null
}

/** 触发内置托管浏览器安装的可选输入；省略 source 时沿用当前偏好或配置默认源。 */
export interface InstallManagedBrowserInput {
  readonly source?: BrowserDownloadSource
}

/** 对观察者公开的控制权视图；不暴露认证会话、连接或客户端身份。 */
export type BrowserControlOwner =
  | { readonly kind: 'idle'; readonly epoch: number }
  | { readonly kind: 'user'; readonly epoch: number; readonly userId: string; readonly label: string; readonly acquiredAt: string }

/** 受管浏览器内的网页标签；ID 在浏览器代际内有效，不是可连接的调试地址。 */
export interface BrowserTabView {
  readonly id: string
  readonly title: string
  readonly url: string
}

/** 输入坐标使用的远端网页 CSS 像素尺寸。 */
export interface BrowserViewport {
  readonly width: number
  readonly height: number
}

/** 托管浏览器默认初始视口与自适应边界；宽高按偶数对齐以满足 H.264 编码约束。 */
export const BROWSER_VIEWPORT_DEFAULT: BrowserViewport = { width: 1280, height: 800 }
export const BROWSER_VIEWPORT_MIN_WIDTH = 320
export const BROWSER_VIEWPORT_MIN_HEIGHT = 240
export const BROWSER_VIEWPORT_MAX_WIDTH = 1920
export const BROWSER_VIEWPORT_MAX_HEIGHT = 1200

function alignBrowserViewportAxis(value: number, min: number, max: number): number {
  const clamped = Math.min(max, Math.max(min, Math.round(value)))
  const even = clamped - (clamped % 2)
  return Math.max(min, even)
}

/** 将目标尺寸规范化为受控偶数视口；超出上限时按比例缩放以保持宽高比，非法尺寸返回 null。 */
export function normalizeBrowserViewport(viewport: BrowserViewport): BrowserViewport | null {
  const { width, height } = viewport
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const scale = Math.min(1, BROWSER_VIEWPORT_MAX_WIDTH / width, BROWSER_VIEWPORT_MAX_HEIGHT / height)
  return {
    width: alignBrowserViewportAxis(width * scale, BROWSER_VIEWPORT_MIN_WIDTH, BROWSER_VIEWPORT_MAX_WIDTH),
    height: alignBrowserViewportAxis(height * scale, BROWSER_VIEWPORT_MIN_HEIGHT, BROWSER_VIEWPORT_MAX_HEIGHT),
  }
}

/** 启动共享浏览器时的可选初始视口；省略时按默认 1280×800 初始化。 */
export interface BrowserOpenInput {
  readonly viewport?: BrowserViewport
}

/** 网页脚本对话框，不包含浏览器或系统原生窗口。 */
export interface BrowserPageDialogView {
  readonly type: 'alert' | 'confirm' | 'prompt' | 'beforeunload'
  readonly message: string
  readonly defaultPrompt?: string
}

/** 多个观察者共享同一活跃页；切页、导航或 viewport 变化使旧输入代际失效。 */
export interface BrowserPageView {
  readonly epoch: number
  readonly activeTabId: string | null
  readonly tabs: readonly BrowserTabView[]
  readonly viewport: BrowserViewport | null
  readonly dialog: BrowserPageDialogView | null
  /** 当前活跃页是否正在加载主文档。 */
  readonly loading: boolean
  /** 当前活跃页能否沿会话历史后退。 */
  readonly canGoBack: boolean
  /** 当前活跃页能否沿会话历史前进。 */
  readonly canGoForward: boolean
}

/** HTTP 与 SSE 共用的实例状态；只允许具备 browser:view 的主体读取。 */
export interface BrowserStateView {
  readonly status: BrowserProcessStatus
  /** Gateway 解析后的实际后端，客户端不得根据编码推断传输方式。 */
  readonly videoBackend: BrowserVideoBackend
  readonly environment: BrowserEnvironmentDiagnostics | null
  /** 当前持久化并生效的默认浏览器选择。 */
  readonly selection: BrowserSelectionView
  readonly owner: BrowserControlOwner
  readonly page: BrowserPageView
  readonly viewerCount: number
  /** 内置浏览器安装状态，是否可安装由 supported 指示。 */
  readonly install: BrowserInstallStateView
}

/** 申请接管的页面实例标识，不是凭据；同账号不同 Web 标签不能共享写连接。 */
export interface BrowserTakeoverInput {
  readonly clientId: string
  readonly force?: boolean
}

/** 服务端授予的租约代际，用于签发写票据与释放，不能当作权限证明。 */
export interface BrowserTakeoverResult {
  readonly leaseEpoch: number
}

/** 精确释放指定 Web 页面持有的租约，避免迟到请求释放新的接管。 */
export interface BrowserReleaseInput extends BrowserTakeoverResult {
  readonly clientId: string
}

/** 画面连接默认只读，写模式还须通过实时权限及租约校验。 */
export type BrowserStreamMode = 'view' | 'control'

/** 托管浏览器仅传输 H.264 视频。 */
export type BrowserStreamCodec = 'h264'

/** 允许通过控制流同步到前端 Canvas 的 CSS 光标样式白名单。 */
export const BROWSER_CURSOR_STYLES = [
  'default', 'pointer', 'text', 'move', 'grab', 'grabbing', 'not-allowed',
  'wait', 'progress', 'crosshair', 'ew-resize', 'ns-resize', 'nesw-resize',
  'nwse-resize', 'col-resize', 'row-resize', 'zoom-in', 'zoom-out', 'help', 'copy', 'none',
] as const

/** 远端页面同步给前端 Canvas 的光标样式。 */
export type BrowserCursorStyle = (typeof BROWSER_CURSOR_STYLES)[number]

const browserCursorStyleSet = new Set<string>(BROWSER_CURSOR_STYLES)

/** 校验并收窄 CSS 光标值，防止任意自定义字符串进入前端样式属性。 */
export function isBrowserCursorStyle(value: unknown): value is BrowserCursorStyle {
  return typeof value === 'string' && browserCursorStyleSet.has(value)
}

/** 页面连接可以只读或接管，接管必须绑定当前租约。 */
export type BrowserStreamInput =
  | { readonly mode: 'view'; readonly clientId: string; readonly codec?: BrowserStreamCodec }
  | ({ readonly mode: 'control'; readonly codec?: BrowserStreamCodec } & BrowserReleaseInput)

/** 取票必须指定用途，Origin 取自经过校验的请求头。 */
export type BrowserStreamTicketInput = { readonly purpose: 'stream' } & BrowserStreamInput

/** 握手固定协商协议；一次性票据放在第二个子协议项，不进入 URL 或协商响应。 */
export const BROWSER_STREAM_PROTOCOL = 'keiko-browser.v1'
export const BROWSER_TICKET_PROTOCOL_PREFIX = 'ticket.'

/** 二进制画面帧首字节类型：0x04 为 H.264 视频帧，0x07 为 Selkies 链路探速填充包。 */
export const BROWSER_BINARY_FRAME_VIDEO = 0x04
export const BROWSER_BINARY_FRAME_PADDING = 0x07
/** Keiko 二进制视频帧固定大端头长度（字节）：type(1)+flags(1)+frameId(2)+pageEpoch(4)+width(2)+height(2)+stripeY(2)+reserved(2)。 */
export const BROWSER_VIDEO_FRAME_HEADER_BYTES = 16
/** 单帧二进制视频载荷最大字节数（2 MiB）。 */
export const BROWSER_VIDEO_FRAME_MAX_BYTES = 2 * 1024 * 1024

/** 随二进制视频帧原子携带的帧元数据，保证前端绘制与点击坐标页代际精确对齐。 */
export interface BrowserVideoFrameHeader {
  readonly codec: BrowserStreamCodec
  readonly keyFrame: boolean
  readonly frameId: number
  readonly pageEpoch: number
  readonly width: number
  readonly height: number
  readonly stripeY: number
}

/** 票据仅用于当前 Gateway 的一次 WebSocket 握手，禁止记录或持久化。 */
export interface BrowserStreamTicket {
  readonly ticket: string
  readonly purpose: 'stream'
  readonly mode: BrowserStreamMode
  /** 签发票据时已确认的画面编码。 */
  readonly codec: BrowserStreamCodec
  readonly expiresAt: string
}

/** 观看端与控制端均可发送的帧确认，供 Selkies 原生拥塞控制追踪真实公网往返与队列深度。 */
export interface BrowserStreamFrameAck {
  readonly type: 'ack'
  readonly frameId: number
  readonly heldMs?: number
}

type BrowserMouseButton = 'left' | 'middle' | 'right'

/** 接管态允许的网页动作；不会将任意 CDP 方法或宿主键鼠事件交给客户端。 */
export type BrowserControlAction =
  | { readonly kind: 'pointer'; readonly phase: 'move' | 'down' | 'up'; readonly x: number; readonly y: number;
      readonly button?: BrowserMouseButton; readonly buttons: number; readonly clickCount?: number; readonly modifiers: number }
  | { readonly kind: 'wheel'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number; readonly modifiers: number }
  | { readonly kind: 'key'; readonly phase: 'down' | 'up'; readonly key: string; readonly code: string;
      readonly keyCode: number; readonly modifiers: number; readonly repeat?: boolean; readonly text?: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'copy' }
  | { readonly kind: 'navigate'; readonly url: string }
  | { readonly kind: 'activate-tab'; readonly tabId: string }
  | { readonly kind: 'new-tab' }
  | { readonly kind: 'close-tab'; readonly tabId: string }
  | { readonly kind: 'go-back' }
  | { readonly kind: 'go-forward' }
  | { readonly kind: 'reload' }
  | { readonly kind: 'stop-loading' }
  | { readonly kind: 'resize'; readonly width: number; readonly height: number }
  | { readonly kind: 'dialog'; readonly accept: boolean; readonly promptText?: string }

/** 坐标以当前页面 CSS 像素计；修饰符掩码依次为 Alt=1、Ctrl=2、Meta=4、Shift=8。 */
export interface BrowserControlInput {
  readonly pageEpoch: number
  readonly action: BrowserControlAction
}

/** 画面连接的固定业务错误；不回显输入、网址或调试错误。 */
export interface BrowserStreamError {
  readonly type: 'error'
  readonly code: string
}

/** 服务端下发的视频带宽上限与观众数摘要，供前端诊断面板展示。 */
export interface BrowserStreamStats {
  readonly type: 'stats'
  readonly targetBitrateKbps: number
  readonly maxBitrateKbps: number
  readonly viewerCount: number
}

/** 服务端经由画面 WebSocket 下发的轻量文本控制消息（错误、光标样式、主动复制与带宽摘要）。 */
export type BrowserStreamServerMessage =
  | BrowserStreamError
  | { readonly type: 'cursor'; readonly cursor: BrowserCursorStyle }
  | { readonly type: 'clipboard'; readonly text: string }
  | BrowserStreamStats

/** 接管连接单条 JSON 消息与粘贴/复制文本的 UTF-8 字节上限。 */
export const BROWSER_CONTROL_MAX_BYTES = 32 * 1024
export const BROWSER_INPUT_TEXT_MAX_BYTES = 8 * 1024
