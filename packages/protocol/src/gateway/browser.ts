/** 支持的 Chromium 浏览器产品标识。 */
export type BrowserProduct = 'chrome' | 'edge' | 'chromium'

/** 浏览器接入方式：attach 零复制直连本机运行浏览器；managed 启动独立隔离实例。 */
export type BrowserConnectionMode = 'attach' | 'managed'

/** 托管浏览器的可选宿主配置；省略时按系统默认与本机探测自动选择，修改后重启生效。 */
export interface BrowserSettings {
  readonly enabled?: boolean
  /** 兼容浏览器的宿主机绝对路径；显式值不可用时不自动改选其他程序。 */
  readonly executablePath?: string
  /** 预设首选浏览器产品；省略时优先匹配系统默认 Chromium 浏览器。 */
  readonly product?: BrowserProduct
  /** 预设接入模式；省略时 macOS 默认 attach（零复制直连），Linux 默认 managed（有头托管 + 默认持久 Profile）。 */
  readonly mode?: BrowserConnectionMode
  /** 无画面连接及租约时的回收等待分钟数；默认 30，0 禁用空闲回收。 */
  readonly idleShutdownMinutes?: number
}

/** 托管实例的进程状态；环境就绪只表示可尝试启动或连接，不代表已运行。 */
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
  | 'remote-debugging-not-enabled'
  | 'remote-debugging-permission-denied'

/** 宿主机已发现的兼容浏览器候选；不暴露可执行文件路径、用户目录或调试端口。 */
export interface BrowserCandidateView {
  /** 稳定候选标识，如 edge / chrome / custom。 */
  readonly id: string
  readonly product: BrowserProduct
  /** 面向控制台的展示名称，如 Microsoft Edge / Google Chrome。 */
  readonly name: string
  readonly version: string
  /** 是否为宿主机操作系统当前的默认浏览器。 */
  readonly isSystemDefault: boolean
  /** 是否已检测到本机可用的远程调试入口（DevToolsActivePort 已就绪）。 */
  readonly attachReady: boolean
  /** 直连不可用时的细化原因：未开启远程调试，或宿主系统拒绝读取浏览器调试文件（如 macOS 应用数据保护）。 */
  readonly attachIssue?: 'not-enabled' | 'permission-denied'
  /** 是否允许以独立隔离模式启动受管实例。 */
  readonly managedReady: boolean
}

/** 当前持久化并生效的默认浏览器与接入模式选择。 */
export interface BrowserSelectionView {
  /** 当前选中的浏览器候选 ID；尚未探测或无可用候选时为 null。 */
  readonly browserId: string | null
  readonly mode: BrowserConnectionMode
}

/** 在线切换默认浏览器或接入模式；仅在未运行态允许修改。 */
export interface UpdateBrowserSelectionInput {
  readonly browserId?: string
  readonly mode?: BrowserConnectionMode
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
  readonly issues: readonly BrowserEnvironmentIssue[]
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
  /** 当前持久化并生效的默认浏览器与接入模式选择。 */
  readonly selection: BrowserSelectionView
  /** 运行中实例实际使用的接入模式（未运行时为 null）；用于区分断开连接与停止托管进程。 */
  readonly activeMode: BrowserConnectionMode | null
  readonly owner: BrowserControlOwner
  readonly page: BrowserPageView
  readonly viewerCount: number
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

/** 申请一次性流票据；Origin 取自经过校验的请求头，不能由请求体指定。 */
export type BrowserStreamTicketInput =
  | { readonly mode: 'view'; readonly clientId: string }
  | ({ readonly mode: 'control' } & BrowserReleaseInput)

/** 握手固定协商协议；一次性票据放在第二个子协议项，不进入 URL 或协商响应。 */
export const BROWSER_STREAM_PROTOCOL = 'keiko-browser.v1'
export const BROWSER_TICKET_PROTOCOL_PREFIX = 'ticket.'

/** 票据仅用于当前 Gateway 的一次 WebSocket 握手，禁止记录或持久化。 */
export interface BrowserStreamTicket {
  readonly ticket: string
  readonly mode: BrowserStreamMode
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

/** 接管连接单条 JSON 消息与粘贴文本的 UTF-8 字节上限。 */
export const BROWSER_CONTROL_MAX_BYTES = 32 * 1024
export const BROWSER_INPUT_TEXT_MAX_BYTES = 8 * 1024

/** 同一页面代际内的画面顺序与用于坐标映射的 viewport，JPEG 像素尺寸从图片解码获得。 */
export interface BrowserFrameHeader extends BrowserViewport {
  readonly pageEpoch: number
  readonly sequence: number
}

/** WebSocket 单条 JPEG 画面有效载荷上限；Gateway 与 Web 解码共用。 */
export const BROWSER_FRAME_MAX_JPEG_BYTES = 2 * 1024 * 1024

// v1 数据包：版本 (u8)、页面代际 (u32)、序号 (u32)、CSS 宽高 (u16 × 2)，整数为大端，后接 JPEG。
const FRAME_VERSION = 1
const FRAME_HEADER_BYTES = 13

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

/** 校验二进制包络；返回原数组的 JPEG 视图，不复制载荷，也不替代图片解码校验。 */
export function decodeBrowserFrame(bytes: Uint8Array): (BrowserFrameHeader & { readonly jpeg: Uint8Array }) | null {
  if (bytes.length < FRAME_HEADER_BYTES + 4 || bytes[0] !== FRAME_VERSION) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, FRAME_HEADER_BYTES)
  const header = { pageEpoch: view.getUint32(1), sequence: view.getUint32(5), width: view.getUint16(9), height: view.getUint16(11) }
  const jpeg = bytes.subarray(FRAME_HEADER_BYTES)
  return isFrameHeader(header) && isJpeg(jpeg) ? { ...header, jpeg } : null
}
