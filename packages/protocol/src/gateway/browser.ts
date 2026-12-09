/** 托管浏览器的可选宿主配置；省略时探测，修改后重启生效。 */
export interface BrowserSettings {
  readonly enabled?: boolean
  /** 兼容浏览器的宿主机绝对路径；显式值不可用时不自动改选其他程序。 */
  readonly executablePath?: string
  /** 无画面连接及租约时的回收等待分钟数；默认 30，0 禁用空闲回收。 */
  readonly idleShutdownMinutes?: number
}

/** 托管实例的进程状态；环境就绪只表示可尝试启动，不代表已运行。 */
export type BrowserProcessStatus = 'unavailable' | 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

/** 面向控制台的环境诊断原因，不包含命令行、任意宿主路径或原始 Chrome 错误。 */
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

/** Gateway 主机的探测快照；Linux 安装文案须同时匹配发行版、版本和架构。 */
export interface BrowserEnvironmentDiagnostics {
  readonly platform: 'win32' | 'darwin' | 'linux' | 'other'
  readonly arch: string
  readonly osVersion: string | null
  readonly distribution?: { readonly id: string; readonly versionId: string }
  readonly browser: { readonly product: 'chrome' | 'chromium'; readonly version: string } | null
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
}

/** HTTP 与 SSE 共用的实例状态；只允许具备 browser:view 的主体读取。 */
export interface BrowserStateView {
  readonly status: BrowserProcessStatus
  readonly environment: BrowserEnvironmentDiagnostics | null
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
