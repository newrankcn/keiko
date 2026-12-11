import type { BrowserEnvironmentIssue, BrowserProduct, BrowserStateView } from '@keiko/protocol/gateway'

const platformNames = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', other: '其他平台' }

/** 浏览器产品的可读名称。 */
export function browserProductLabel(product: BrowserProduct): string {
  if (product === 'edge') return 'Microsoft Edge'
  if (product === 'chrome') return 'Google Chrome'
  return 'Chromium'
}

/** 设置页与工作台使用相同的浏览器进程状态名称。 */
export const browserProcessLabels: Record<BrowserStateView['status'], string> = {
  unavailable: '环境不可用', stopped: '未启动', starting: '正在启动', running: '运行中', stopping: '正在停止', error: '浏览器进程异常',
}

const issueLabels: Record<BrowserEnvironmentIssue, string> = {
  'unsupported-platform': '当前 Gateway 主机平台无法运行浏览器。',
  'platform-unverified': '当前宿主组合待实机验证。',
  'browser-not-found': 'Gateway 主机上未找到兼容的 Chrome、Microsoft Edge 或 Chromium。',
  'executable-invalid': '请检查 Gateway 的 browser.executablePath。',
  'browser-incompatible': '浏览器版本、签名或安装布局未通过校验（须 136 及以上官方版本）。',
  'interactive-session-required': '请从 Gateway 主机上当前登录用户的图形会话启动 Keiko。',
  'display-unavailable': 'Gateway 主机的图形显示不可用。',
  'virtual-display-missing': 'Gateway 主机缺少可用的图形显示或 Xvfb 虚拟显示服务。',
  'sandbox-unavailable': '浏览器沙箱未通过校验（请使用非 root 普通用户运行 Gateway，并确认系统支持 Chrome 沙箱）。',
}

/** 展示 Gateway 报告的宿主诊断，区分配置停用和首次尚未检测。 */
export function BrowserEnvironmentDetails({ state }: { state: BrowserStateView }) {
  const { environment } = state
  if (!environment) return <p>{state.status === 'unavailable'
    ? 'Gateway 已停用浏览器。可检查 browser.enabled 配置。' : '尚未检测 Gateway 主机环境。'}</p>

  const { platform, arch, osVersion, distribution, browser, videoCodecs, issues } = environment
  const systemLabel = distribution ? `${distribution.id} ${distribution.versionId}`.trim() : osVersion
  const hasH264 = Boolean(videoCodecs?.includes('h264'))
  return <div className="space-y-1.5">
    <p>
      {platformNames[platform]} · {arch}{systemLabel && ` · ${systemLabel}`}
      {browser && ` · ${browserProductLabel(browser.product)} ${browser.version}`}
      {hasH264 && ' · H.264 加速'}
    </p>
    {issues.map(issue => <p key={issue}>{issueLabels[issue]}</p>)}
    {platform === 'darwin' && issues.includes('browser-not-found') && <p>
      请在 Gateway 主机安装 <a className="text-primary underline" href="https://www.google.com/chrome/"
        target="_blank" rel="noreferrer">Google Chrome</a> 或 <a className="text-primary underline" href="https://www.microsoft.com/edge"
        target="_blank" rel="noreferrer">Microsoft Edge</a>（136+），再重新检测。
    </p>}
    {platform === 'linux' && (issues.includes('browser-not-found') || issues.includes('virtual-display-missing')) && <p>
      请在 Linux（x64）宿主安装 64 位 Google Chrome Stable（136+）及 <code className="text-foreground">xvfb</code>（建议一并安装中文字体 <code className="text-foreground">fonts-noto-cjk</code>），再点击「重新检测」。
    </p>}
  </div>
}
