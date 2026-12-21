/** 支持的 Chromium 浏览器产品标识。 */
export type BrowserProduct = 'chrome' | 'edge' | 'chromium'

/** 内置托管浏览器预设下载源：china 为国内镜像，global 为 Google 官方源。 */
export type BrowserDownloadSource = 'china' | 'global'

/** 内置托管浏览器在线安装任务状态。 */
export type BrowserInstallStatus = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'installing' | 'failed'

/** 托管浏览器使用 Selkies 原生 Wayland + WebSocket 推流；保留字段以便协议版本校验与历史配置兼容。 */
export type BrowserVideoBackend = 'selkies'

/** 应用统一管理的总出口预算（kbps），含协议预留，不接受宿主配置覆盖。 */
export const BROWSER_SELKIES_TOTAL_BUDGET_KBPS = 5000
/** 单路视频编码上限（kbps），多人共享预算或网络拥塞时可进一步降低。 */
export const BROWSER_SELKIES_PER_VIEWER_MAX_KBPS = 2000
/** 应用统一管理的托管浏览器空闲自动关闭时长（分钟），暂不接受宿主配置覆盖。 */
export const BROWSER_IDLE_SHUTDOWN_MINUTES = 10
/** 托管浏览器连续无有效操作触发静默自动关闭的时长（毫秒）。 */
export const BROWSER_IDLE_SHUTDOWN_MS = BROWSER_IDLE_SHUTDOWN_MINUTES * 60_000

/** Selkies 原生 Wayland + WebSocket 可选宿主配置；省略整段即可零配置启动。 */
export interface BrowserSelkiesSettings {
  readonly executablePath?: string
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
  | 'browser-selection-unavailable'
  /** 当前 Gateway 没有实例级原生策略验证能力；安装和重新检测不能代替验证。 */
  | 'browser-restriction-verifier-unavailable'
  | 'browser-policy-isolation-unavailable'
  | 'browser-policy-conflict'
  | 'browser-policy-verification-failed'
  | 'browser-probe-failed'
  | 'selkies-probe-failed'
  | 'interactive-session-required'
  | 'selkies-not-found'
  | 'selkies-version-unsupported'
  | 'selkies-start-failed'
  | 'video-capture-unavailable'
  | 'video-capture-failed'
  | 'sandbox-unavailable'
  | 'missing-shared-libraries'

/** checked 只表示本次 ldd 未见缺失，不保证全部运行依赖可用。 */
export type BrowserLibraryCheck = 'checked' | 'missing' | 'unknown'

/** 版本探测的有限失败原因；原始输出、进程参数和错误只在宿主处理。 */
export type BrowserVersionProbeFailure = 'timeout' | 'empty' | 'failed'

/** 离线宿主快照；时间是主机读数，不代表已与可信时间源同步。 */
export interface BrowserHostDiagnostics {
  readonly sampledAt: string
  readonly language: string | null
  readonly timeZone: string | null
  readonly chineseFonts: 'found' | 'missing' | 'unknown'
  readonly trustStore: 'readable' | 'missing' | 'unknown'
  /** 只投影固定来源及失败原因，不返回命令输出。 */
  readonly rejected: readonly {
    readonly id: string
    readonly reason: 'version-unknown' | 'incompatible' | 'missing-libraries'
    readonly versionFailure?: BrowserVersionProbeFailure
    readonly missingLibraries?: readonly string[]
  }[]
}

/** 本次已通过校验的实例。合成状态来自浏览器，首帧来自服务端，均不能证明客户端已解码。 */
export interface BrowserRuntimeDiagnostics {
  readonly source: 'system' | 'managed' | 'custom'
  readonly product: BrowserProduct
  readonly version: string
  readonly language: string | null
  readonly profile: 'created' | 'reused'
  readonly sandbox: 'disabled' | 'unconfirmed'
  readonly compositing: 'hardware' | 'software' | 'unknown'
  readonly wayland: 'ready'
  readonly video: 'waiting' | 'first-frame' | 'failed'
}

/** 只有当前代际验证隔离和全部限制后才能返回 verified，不能从安装记录推断。 */
export type BrowserRestrictionStatus = 'unconfirmed' | 'unsupported' | 'verified'

/** 当前 Gateway 内的停止原因及回收结果。保留目录不保证网站继续登录。 */
export interface BrowserLifecycleView {
  readonly reason: 'manual' | 'idle' | 'gateway' | 'browser-interrupted' | 'selkies-interrupted' | 'startup-failed' | 'profile-blocked' | 'policy-lost'
  readonly cleanup: 'pending' | 'complete' | 'failed' | 'unconfirmed'
  readonly profile: 'retained' | 'unknown'
  /** 只说明旧实例是否已释放；启动仍须检查环境和策略。 */
  readonly canRestart: boolean
}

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
  readonly libraries?: BrowserLibraryCheck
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
  readonly host?: BrowserHostDiagnostics
  readonly platform: 'win32' | 'darwin' | 'linux' | 'other'
  readonly arch: string
  readonly osVersion: string | null
  readonly distribution?: { readonly id: string; readonly versionId: string }
  readonly browser: { readonly product: BrowserProduct; readonly version: string } | null
  /** 宿主机已探测到的全部兼容 Chromium 浏览器（按系统默认优先排序）。 */
  readonly browsers: readonly BrowserCandidateView[]
  /** 宿主支持的画面编码。空数组表示当前无法确认 H.264 采集能力。 */
  readonly videoCodecs: readonly BrowserStreamCodec[]
  /** 仅暴露部署诊断所需的版本与应用总出口预算。 */
  readonly selkies?: {
    readonly version: string | null
    readonly versionFailure?: BrowserVersionProbeFailure
    readonly maxBitrateKbps: number
  }
  /** Linux 探测到缺失的系统共享库名称列表（脱敏，不含宿主路径）。 */
  readonly missingLibraries?: readonly string[]
  readonly issues: readonly BrowserEnvironmentIssue[]
}

/** 浏览器安装任务中的执行步骤；客户端不单独选择或安装各步骤。 */
export type BrowserInstallComponent = 'dependencies' | 'chrome' | 'selkies'

/**
 * 按 Linux 发行版返回托管 Chrome 所需的固定 APT 系统依赖白名单（含共享库、中文字体、bwrap 与 xz）。
 * Ubuntu 24+ 与 Debian 13+ 使用 64 位 time_t 过渡后的 t64 包名。
 */
export function resolveLinuxBrowserAptPackages(
  distribution?: { readonly id: string; readonly versionId: string },
): readonly string[] {
  const distroId = distribution?.id?.toLowerCase() ?? ''
  const versionMajor = Number((distribution?.versionId ?? '').split('.')[0])
  const useT64 = (distroId === 'ubuntu' && Number.isFinite(versionMajor) && versionMajor >= 24)
    || (distroId === 'debian' && Number.isFinite(versionMajor) && versionMajor >= 13)
  return [
    'libnss3',
    'libnspr4',
    useT64 ? 'libatk1.0-0t64' : 'libatk1.0-0',
    useT64 ? 'libatk-bridge2.0-0t64' : 'libatk-bridge2.0-0',
    useT64 ? 'libatspi2.0-0t64' : 'libatspi2.0-0',
    useT64 ? 'libcups2t64' : 'libcups2',
    'libdrm2',
    'libxkbcommon0',
    'libxcomposite1',
    'libxdamage1',
    'libxfixes3',
    'libxrandr2',
    'libgbm1',
    useT64 ? 'libasound2t64' : 'libasound2',
    'libpango-1.0-0',
    'libcairo2',
    'libwayland-client0',
    'fontconfig',
    'fonts-noto-cjk',
    'bubblewrap',
    'xz-utils',
    'ca-certificates',
  ]
}

/** 浏览器组件的统一安装状态；不暴露宿主路径或私有镜像 URL。 */
export interface BrowserInstallStateView {
  readonly status: BrowserInstallStatus
  /** 当前步骤或失败步骤；空闲时省略。 */
  readonly component?: BrowserInstallComponent
  /** 由宿主决定需要下载的步骤，空数组表示无需安装；旧网关可省略。 */
  readonly pending?: readonly BrowserInstallComponent[]
  /** 是否存在由 Keiko 管理的文件，不包含宿主已安装的程序。 */
  readonly managed?: boolean
  /** 当前安装中或已保存的预设下载源。 */
  readonly source: BrowserDownloadSource
  /** Gateway 是否通过配置指定了自定义下载镜像根。 */
  readonly customSourceConfigured: boolean
  /** 当前宿主平台是否支持内置托管浏览器安装。 */
  readonly supported: boolean
  /** 锁定目标版本号；当前平台不支持时为 null。 */
  readonly targetVersion: string | null
  /** 本次所需的下载总字节数，无需下载时为 null。 */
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

/** 输入坐标使用的远端合成器逻辑像素尺寸。 */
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

/**
 * 多个观察者共享的受管浏览器画面代际与视口。
 * 原生浏览器模式下标签、地址栏与弹窗全部在远端 Chrome 画面内呈现，viewport 变化时推进 epoch 使旧坐标失效。
 */
export interface BrowserPageView {
  readonly epoch: number
  readonly viewport: BrowserViewport | null
}

/** HTTP 与 SSE 共用的实例状态；只允许具备 browser:view 的主体读取。 */
export interface BrowserStateView {
  readonly status: BrowserProcessStatus
  /** Gateway 解析后的实际后端，客户端不得根据编码推断传输方式。 */
  readonly videoBackend: BrowserVideoBackend
  /** 仅显式为 true 时，工作台才可用 text.deleteBefore 实时替换输入法组字。 */
  readonly supportsTextReplacement?: boolean
  readonly environment: BrowserEnvironmentDiagnostics | null
  /** 只有当前运行中的实例可以携带该摘要。旧 Gateway 可省略全部附加诊断字段。 */
  readonly runtime?: BrowserRuntimeDiagnostics
  readonly restrictions?: BrowserRestrictionStatus
  readonly lifecycle?: BrowserLifecycleView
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

/** Selkies 下发给当前控制者的 PNG 光标位图尺寸与 Base64 长度上限。 */
export const BROWSER_CURSOR_MAX_SIZE = 128
export const BROWSER_CURSOR_MAX_BASE64_CHARS = 96 * 1024

/**
 * 远端 Wayland 合成器实时推送的光标位图载荷。
 * `handle === 0` 或 `pngBase64 === ''` 表示隐藏远端光标（前端回退 `none` 或 `default`）。
 */
export interface BrowserCursorImage {
  /** Base64 编码的 PNG 光标位图；空字符串表示无自定义光标。 */
  readonly pngBase64: string
  readonly width: number
  readonly height: number
  readonly hotX: number
  readonly hotY: number
  /** 内容哈希句柄，用于前端缓存与去重；0 表示隐藏光标。 */
  readonly handle: number
}

/** 校验服务端/客户端光标位图载荷的字段边界，拒绝非法尺寸或非 Base64 载荷。 */
export function isBrowserCursorImage(value: unknown): value is BrowserCursorImage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const { pngBase64, width, height, hotX, hotY, handle } = record
  if (typeof pngBase64 !== 'string' || pngBase64.length > BROWSER_CURSOR_MAX_BASE64_CHARS) return false
  if (pngBase64.length > 0 && !/^[A-Za-z0-9+/]+={0,2}$/.test(pngBase64)) return false
  if (typeof width !== 'number' || !Number.isInteger(width) || width < 0 || width > BROWSER_CURSOR_MAX_SIZE) return false
  if (typeof height !== 'number' || !Number.isInteger(height) || height < 0 || height > BROWSER_CURSOR_MAX_SIZE) return false
  if (typeof hotX !== 'number' || !Number.isInteger(hotX) || hotX < 0 || hotX > BROWSER_CURSOR_MAX_SIZE) return false
  if (typeof hotY !== 'number' || !Number.isInteger(hotY) || hotY < 0 || hotY > BROWSER_CURSOR_MAX_SIZE) return false
  if (typeof handle !== 'number' || !Number.isInteger(handle) || handle < 0 || handle > 0xffffffff) return false
  return true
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

/** 接管态允许的原生 Wayland 交互动作；由 Gateway 校验租约后翻译为 Selkies 输入/剪贴板指令。 */
export type BrowserControlAction =
  | { readonly kind: 'pointer'; readonly phase: 'move' | 'down' | 'up'; readonly x: number; readonly y: number;
      readonly button?: BrowserMouseButton; readonly buttons: number; readonly clickCount?: number; readonly modifiers: number }
  | { readonly kind: 'wheel'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number; readonly modifiers: number }
  | { readonly kind: 'key'; readonly phase: 'down' | 'up'; readonly key: string; readonly code: string;
      readonly keyCode: number; readonly modifiers: number; readonly repeat?: boolean; readonly text?: string }
  /** 同一队列项内先退格 deleteBefore 次，再输入 text。只有回删时允许空串。 */
  | { readonly kind: 'text'; readonly text: string; readonly deleteBefore?: number }
  | { readonly kind: 'clipboard-write'; readonly text: string }
  | { readonly kind: 'copy' }
  | { readonly kind: 'resize'; readonly width: number; readonly height: number }

/** 坐标以当前合成器视口逻辑像素计；修饰符掩码依次为 Alt=1、Ctrl=2、Meta=4、Shift=8。 */
export interface BrowserControlInput {
  readonly pageEpoch: number
  readonly action: BrowserControlAction
}

/** 画面连接的固定业务错误；不回显输入、网址或调试错误。 */
export interface BrowserStreamError {
  readonly type: 'error'
  readonly code: string
}

/** 单路画面连接的采样；耗时单位为毫秒，无有效样本时为 null，不代表输入到屏幕的延迟。 */
export interface BrowserStreamDiagnostics {
  /** 从 Gateway 投递到收到真实绘制确认，包含客户端处理时间。 */
  readonly frameAckMs: number | null
  /** 同一确认扣除客户端上报的持帧时间，仍包含发送排队与代理开销。 */
  readonly transportMs: number | null
  /** 最近一次确认之后仍在跟踪的帧数；合并绘制允许跳号。 */
  readonly pendingFrames: number
  /** 上次成功采样后观察到的 Gateway 发送缓冲峰值，拥塞期间延后报告。 */
  readonly bufferedBytes: number
  /** 控制输入从入队到出队复核通过的最大等待时间，含尚未出队的等待；观看端为 null。 */
  readonly inputQueueMs: number | null
  /** 单次写权限复核的峰值，含凭据和维护状态检查；仅当前控制连接上报。 */
  readonly writerCheckMs?: number | null
  /** Gateway 事件循环采样间隔超出预定周期的最大毫秒数；仅当前控制连接上报。 */
  readonly eventLoopLagMs?: number | null
  /** 当前连接累计的服务端丢帧数与进入等待关键帧的次数。 */
  readonly droppedFrames: number
  readonly keyframeWaits: number
}

/** 服务端下发的视频带宽上限、观众数与可选的单路诊断。 */
export interface BrowserStreamStats {
  readonly type: 'stats'
  /** 按观看人数分配后的单路编码上限，不是实测接收码率。 */
  readonly targetBitrateKbps: number
  /** 含协议预留的总出口预算，不代表瞬时流量硬限制。 */
  readonly maxBitrateKbps: number
  readonly viewerCount: number
  readonly diagnostics?: BrowserStreamDiagnostics
}

/** 服务端经由画面 WebSocket 下发的轻量文本控制消息（错误、原生光标位图、纯文本剪贴板与带宽摘要）。 */
export type BrowserStreamServerMessage =
  | BrowserStreamError
  | { readonly type: 'cursor'; readonly cursor: BrowserCursorImage }
  | { readonly type: 'clipboard'; readonly text: string }
  | BrowserStreamStats

/** 接管连接单条 JSON 消息与粘贴/复制文本的 UTF-8 字节上限。 */
export const BROWSER_CONTROL_MAX_BYTES = 32 * 1024
export const BROWSER_INPUT_TEXT_MAX_BYTES = 8 * 1024
/** 单条 text 动作可触发的最大退格次数，限制组字预览长度和单次指令放大倍数。 */
export const BROWSER_INPUT_MAX_DELETE_BEFORE = 64
