import type { BrowserEnvironmentIssue, BrowserStateView } from '@keiko/protocol/gateway'

const platformNames = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', other: '其他平台' }

/** 设置页与工作台使用相同的浏览器进程状态名称。 */
export const browserProcessLabels: Record<BrowserStateView['status'], string> = {
  unavailable: '环境不可用', stopped: '未启动', starting: '正在启动', running: '运行中', stopping: '正在停止', error: '浏览器进程异常',
}

const issueLabels: Record<BrowserEnvironmentIssue, string> = {
  'unsupported-platform': '当前 Gateway 主机平台无法运行浏览器。',
  'platform-unverified': '当前宿主组合待实机验证。',
  'browser-not-found': 'Gateway 主机上未找到 Chrome。',
  'executable-invalid': '请检查 Gateway 的 browser.executablePath。',
  'browser-incompatible': 'Chrome 版本、签名或安装布局未通过校验。',
  'interactive-session-required': '请从 Gateway 主机上当前登录用户的图形会话启动 Keiko。',
  'display-unavailable': 'Gateway 主机的图形显示不可用。',
  'virtual-display-missing': 'Gateway 主机缺少虚拟显示服务。',
  'sandbox-unavailable': 'Chrome 沙箱未通过校验。',
}

/** 展示 Gateway 报告的宿主诊断，区分配置停用和首次尚未检测。 */
export function BrowserEnvironmentDetails({ state }: { state: BrowserStateView }) {
  const { environment } = state
  if (!environment) return <p>{state.status === 'unavailable'
    ? 'Gateway 已停用浏览器。可检查 browser.enabled 配置。' : '尚未检测 Gateway 主机环境。'}</p>

  const { platform, arch, osVersion, browser, issues } = environment
  return <div className="space-y-1.5">
    <p>
      {platformNames[platform]} · {arch}{osVersion && ` · ${osVersion}`}
      {browser && ` · ${browser.product === 'chrome' ? 'Chrome' : 'Chromium'} ${browser.version}`}
    </p>
    {issues.map(issue => <p key={issue}>{issueLabels[issue]}</p>)}
    {platform === 'darwin' && issues.includes('browser-not-found') && <p>
      请在 Gateway 主机上从 <a className="text-primary underline" href="https://www.google.com/chrome/"
        target="_blank" rel="noreferrer">Chrome 官方网站</a>下载安装 Chrome，再重新检测。
    </p>}
  </div>
}
