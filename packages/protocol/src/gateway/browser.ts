/** 支持的 Chromium 浏览器产品标识。 */
export type BrowserProduct = 'chrome' | 'edge' | 'chromium'

/** 内置托管浏览器预设下载源：china 为国内镜像，global 为 Google 官方源。 */
export type BrowserDownloadSource = 'china' | 'global'

/** 内置托管浏览器在线安装任务状态。 */
export type BrowserInstallStatus = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'failed'

/** 托管浏览器的可选宿主配置；省略时按系统默认与本机探测自动选择，修改后重启生效。 */
export interface BrowserSettings {
  readonly enabled?: boolean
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
  | 'display-unavailable'
  | 'virtual-display-missing'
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
  /** 宿主机当前可用的画面视频编码（按优先级排序）；缺省按 ['jpeg'] 处理。 */
  readonly videoCodecs?: readonly BrowserStreamCodec[]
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

/** 当前页面的 CSS 像素尺寸，而非 JPEG 或本地画布像素尺寸。 */
export interface BrowserViewport {
  readonly width: number
  readonly height: number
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
  readonly environment: BrowserEnvironmentDiagnostics | null
  /** 当前持久化并生效的默认浏览器选择。 */
  readonly selection: BrowserSelectionView
  readonly owner: BrowserControlOwner
  readonly page: BrowserPageView
  readonly viewerCount: number
  /** 内置托管浏览器安装状态；旧服务端省略时视作未启用在线安装能力。 */
  readonly install?: BrowserInstallStateView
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

/** 画面流支持的视频/图像编码；协商失败自动回退到 jpeg。 */
export type BrowserStreamCodec = 'jpeg' | 'h264'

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

/** 申请一次性流票据；Origin 取自经过校验的请求头，不能由请求体指定。 */
export type BrowserStreamTicketInput =
  | { readonly mode: 'view'; readonly clientId: string; readonly codec?: BrowserStreamCodec }
  | ({ readonly mode: 'control'; readonly codec?: BrowserStreamCodec } & BrowserReleaseInput)

/** 握手固定协商协议；一次性票据放在第二个子协议项，不进入 URL 或协商响应。 */
export const BROWSER_STREAM_PROTOCOL = 'keiko-browser.v1'
export const BROWSER_TICKET_PROTOCOL_PREFIX = 'ticket.'

/** 票据仅用于当前 Gateway 的一次 WebSocket 握手，禁止记录或持久化。 */
export interface BrowserStreamTicket {
  readonly ticket: string
  readonly mode: BrowserStreamMode
  /** 服务端协商确定的实际画面编码；旧服务端缺省时视作 jpeg。 */
  readonly codec?: BrowserStreamCodec
  readonly expiresAt: string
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

/** 服务端经由画面 WebSocket 下发的轻量文本控制消息（错误、光标样式与主动复制结果）。 */
export type BrowserStreamServerMessage =
  | BrowserStreamError
  | { readonly type: 'cursor'; readonly cursor: BrowserCursorStyle }
  | { readonly type: 'clipboard'; readonly text: string }

/** 接管连接单条 JSON 消息与粘贴/复制文本的 UTF-8 字节上限。 */
export const BROWSER_CONTROL_MAX_BYTES = 32 * 1024
export const BROWSER_INPUT_TEXT_MAX_BYTES = 8 * 1024

/** 同一页面代际内的画面顺序与用于坐标映射的 viewport，像素尺寸从解码帧获得。 */
export interface BrowserFrameHeader extends BrowserViewport {
  readonly pageEpoch: number
  readonly sequence: number
}

/** 画面二进制帧的统一解码视图，支持 v1 JPEG 与 v2 H.264（Annex-B Access Unit）。 */
export type BrowserStreamFrame =
  | (BrowserFrameHeader & { readonly codec: 'jpeg'; readonly jpeg: Uint8Array })
  | (BrowserFrameHeader & { readonly codec: 'h264'; readonly keyFrame: boolean; readonly data: Uint8Array })

/** WebSocket 单条画面有效载荷上限；Gateway 与 Web 解码共用。 */
export const BROWSER_FRAME_MAX_JPEG_BYTES = 2 * 1024 * 1024

// v1 数据包：版本 (u8=1)、页面代际 (u32)、序号 (u32)、CSS 宽高 (u16 × 2)，整数为大端，后接 JPEG。
const FRAME_VERSION = 1
const FRAME_HEADER_BYTES = 13
// v2 数据包：版本 (u8=2)、标志位 (u8, bit0=keyFrame)、页面代际 (u32)、序号 (u32)、CSS 宽高 (u16 × 2)，后接 Annex-B H.264 帧。
const VIDEO_FRAME_VERSION = 2
const VIDEO_FRAME_HEADER_BYTES = 14
const VIDEO_FRAME_FLAG_KEYFRAME = 1

function fits(value: number, max: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= max
}

function isFrameHeader(header: BrowserFrameHeader): boolean {
  return fits(header.pageEpoch, 0xffffffff) && fits(header.sequence, 0xffffffff) &&
    fits(header.width, 0xffff) && fits(header.height, 0xffff)
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes.length <= BROWSER_FRAME_MAX_JPEG_BYTES &&
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
}

/** 为一份可复用的 JPEG 帧封装固定二进制头；超限、非 JPEG 或无效元数据时返回 null。 */
export function encodeBrowserFrame(header: BrowserFrameHeader, jpeg: Uint8Array): Uint8Array | null {
  if (!isFrameHeader(header) || !isJpeg(jpeg)) return null
  const bytes = new Uint8Array(FRAME_HEADER_BYTES + jpeg.length)
  const view = new DataView(bytes.buffer)
  view.setUint8(0, FRAME_VERSION)
  view.setUint32(1, header.pageEpoch)
  view.setUint32(5, header.sequence)
  view.setUint16(9, header.width)
  view.setUint16(11, header.height)
  bytes.set(jpeg, FRAME_HEADER_BYTES)
  return bytes
}

/** 为单帧 Annex-B H.264 Access Unit 封装 v2 二进制头；空帧、超限或无效元数据时返回 null。 */
export function encodeBrowserVideoFrame(header: BrowserFrameHeader, data: Uint8Array, keyFrame: boolean): Uint8Array | null {
  if (!isFrameHeader(header) || data.length === 0 || data.length > BROWSER_FRAME_MAX_JPEG_BYTES) return null
  const bytes = new Uint8Array(VIDEO_FRAME_HEADER_BYTES + data.length)
  const view = new DataView(bytes.buffer)
  view.setUint8(0, VIDEO_FRAME_VERSION)
  view.setUint8(1, keyFrame ? VIDEO_FRAME_FLAG_KEYFRAME : 0)
  view.setUint32(2, header.pageEpoch)
  view.setUint32(6, header.sequence)
  view.setUint16(10, header.width)
  view.setUint16(12, header.height)
  bytes.set(data, VIDEO_FRAME_HEADER_BYTES)
  return bytes
}

/** 校验 v1 JPEG 二进制包络；返回原数组的 JPEG 视图，不复制载荷，也不替代图片解码校验。 */
export function decodeBrowserFrame(bytes: Uint8Array): (BrowserFrameHeader & { readonly jpeg: Uint8Array }) | null {
  if (bytes.length < FRAME_HEADER_BYTES + 4 || bytes[0] !== FRAME_VERSION) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, FRAME_HEADER_BYTES)
  const header = { pageEpoch: view.getUint32(1), sequence: view.getUint32(5), width: view.getUint16(9), height: view.getUint16(11) }
  const jpeg = bytes.subarray(FRAME_HEADER_BYTES)
  return isFrameHeader(header) && isJpeg(jpeg) ? { ...header, jpeg } : null
}

/** 统一校验并解码 v1（JPEG）与 v2（H.264）画面二进制包络，均返回原数组零拷贝切片视图。 */
export function decodeBrowserStreamFrame(bytes: Uint8Array): BrowserStreamFrame | null {
  if (bytes.length < FRAME_HEADER_BYTES + 1) return null
  const version = bytes[0]
  if (version === FRAME_VERSION) {
    const frame = decodeBrowserFrame(bytes)
    return frame ? { ...frame, codec: 'jpeg' } : null
  }
  if (version !== VIDEO_FRAME_VERSION || bytes.length < VIDEO_FRAME_HEADER_BYTES + 1) return null
  const flags = bytes[1]!
  if ((flags & ~VIDEO_FRAME_FLAG_KEYFRAME) !== 0) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, VIDEO_FRAME_HEADER_BYTES)
  const header = { pageEpoch: view.getUint32(2), sequence: view.getUint32(6), width: view.getUint16(10), height: view.getUint16(12) }
  const data = bytes.subarray(VIDEO_FRAME_HEADER_BYTES)
  if (!isFrameHeader(header) || data.length === 0 || data.length > BROWSER_FRAME_MAX_JPEG_BYTES) return null
  return { ...header, codec: 'h264', keyFrame: (flags & VIDEO_FRAME_FLAG_KEYFRAME) !== 0, data }
}
