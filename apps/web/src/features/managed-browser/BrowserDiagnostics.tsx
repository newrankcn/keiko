import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { BROWSER_IDLE_SHUTDOWN_MINUTES, resolveLinuxBrowserAptPackages } from '@keiko/protocol/gateway'
import type {
  BrowserEnvironmentDiagnostics, BrowserEnvironmentIssue, BrowserInstallStatus, BrowserProduct, BrowserStateView,
} from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'

/** 判断内置浏览器组件或系统依赖是否正处于安装中。 */
export function isBrowserInstalling(status: BrowserInstallStatus | undefined): boolean {
  return status === 'downloading' || status === 'verifying' || status === 'extracting' || status === 'installing'
}

const platformNames = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', other: '其他平台' }

/** 浏览器产品的可读名称。 */
export function browserProductLabel(product: BrowserProduct): string {
  if (product === 'edge') return 'Microsoft Edge'
  if (product === 'chrome') return 'Google Chrome'
  return 'Chromium'
}

/** 设置页与工作台使用相同的浏览器进程状态名称。 */
export const browserProcessLabels: Record<BrowserStateView['status'] | 'unsupported', string> = {
  unsupported: '当前平台暂不支持托管浏览器',
  unavailable: '环境不可用', stopped: '未启动', starting: '正在启动', running: '运行中', stopping: '正在停止', error: '浏览器进程异常',
}

/** 根据 Gateway 宿主判定，兼容仍向 macOS 提供安装包的旧服务，与访问页面的设备无关。 */
export function isBrowserHostUnsupported(environment: BrowserStateView['environment'] | undefined): boolean {
  return Boolean(environment && (environment.platform !== 'linux' || environment.arch !== 'x64'
    || environment.issues.includes('unsupported-platform') || environment.issues.includes('video-capture-unavailable')))
}

const issueLabels: Record<BrowserEnvironmentIssue, string> = {
  'unsupported-platform': '当前 Gateway 主机平台无法运行浏览器。',
  'platform-unverified': '当前宿主组合待实机验证。',
  'browser-not-found': 'Gateway 主机上未找到兼容的 Chrome、Microsoft Edge 或 Chromium。',
  'executable-invalid': '请检查 Gateway 的 browser.executablePath。',
  'browser-selection-unavailable': '原先选择的浏览器不可用。请检查安装或手动重新选择，未自动切换。',
  'browser-policy-isolation-unavailable': '无法隔离 Chrome 策略。请检查 Gateway 主机上的非特权 bubblewrap 和用户命名空间支持。',
  'browser-policy-conflict': '检测到现有 Chrome 管理配置。为避免覆盖，请使用独立的受管环境。',
  'browser-policy-verification-failed': '本次 Chrome 未通过扩展或管理页限制检查，已停止开放接管。请检查内置版本和宿主环境后重新检测。',
  'browser-restriction-verifier-unavailable': '当前 Gateway 无法验证扩展和管理页限制。即使组件已装齐，也无法启动共享浏览器。',
  'browser-probe-failed': '未能取得浏览器版本，请检查程序能否正常输出版本及系统依赖。',
  'selkies-probe-failed': '已找到 Selkies，但未能确认版本。请检查运行权限及版本输出。',
  'browser-incompatible': '浏览器产品或版本不兼容。请安装并选择当前版本的内置 Chrome。',
  'interactive-session-required': '请从 Gateway 主机上当前登录用户的图形会话启动 Keiko。',
  'selkies-not-found': '未找到可用的 Selkies 2.3.0，请预装或检查 browser.selkies.executablePath。',
  'selkies-version-unsupported': '当前仅支持 Selkies 2.3.0，请检查已安装版本。',
  'selkies-start-failed': 'Selkies 启动或初始化失败，请检查原生 Wayland 运行环境与编码器。',
  'video-capture-unavailable': '当前宿主平台不支持托管浏览器画面采集，请使用 Linux x64 Gateway。',
  'video-capture-failed': 'H.264 采集中断，请停止并重新启动共享浏览器。',
  'sandbox-unavailable': '浏览器沙箱未通过校验（请使用非 root 普通用户运行 Gateway，并确认系统支持 Chrome 沙箱）。',
  'missing-shared-libraries': 'Gateway 主机缺少浏览器运行所需的 Linux 系统共享库，安装完成前无法运行。',
}

const RPM_DISTROS = new Set(['rhel', 'centos', 'rocky', 'almalinux', 'fedora', 'anolis', 'alinux', 'openeuler'])

/**
 * 依据 Linux 发行版与缺失诊断生成一行可复制的系统依赖安装命令。
 * 与 Gateway 自动安装的固定包白名单保持一致，供无自动安装能力时兜底使用。
 */
export function buildLinuxDependencyCommand(environment: BrowserEnvironmentDiagnostics): string | null {
  if (environment.platform !== 'linux') return null
  if (!environment.issues.includes('missing-shared-libraries')) return null

  const distroId = environment.distribution?.id?.toLowerCase() ?? ''

  if (RPM_DISTROS.has(distroId)) {
    const packages = [
      'nss', 'nspr', 'atk', 'at-spi2-atk', 'cups-libs', 'libdrm', 'libxkbcommon',
      'libXcomposite', 'libXdamage', 'libXfixes', 'libXrandr', 'mesa-libgbm',
      'alsa-lib', 'pango', 'cairo', 'google-noto-sans-cjk-ttc-fonts', 'bubblewrap', 'xz',
    ]
    return `sudo dnf install -y ${packages.join(' ')}`
  }

  return `sudo apt-get update && sudo apt-get install -y ${resolveLinuxBrowserAptPackages(environment.distribution).join(' ')}`
}

const versionFailures = { timeout: '版本探测超时', empty: '版本命令无输出', failed: '版本探测失败' } as const

const stopReasons = {
  manual: '主动停止', idle: `已因 ${BROWSER_IDLE_SHUTDOWN_MINUTES} 分钟未操作自动关闭`, gateway: 'Gateway 退出', 'startup-failed': '启动失败',
  'browser-interrupted': '浏览器进程或控制管道中断', 'selkies-interrupted': 'Selkies 显示中断',
  'profile-blocked': '无法确认共享 Profile 的占用状态', 'policy-lost': '共享限制的生效证明已失效',
} as const

/** 工作台只提示影响使用的事项；不根据安装记录、候选版本或旧快照开放接管。 */
export function BrowserNotices({ state, detailed = false }: { state: BrowserStateView; detailed?: boolean }) {
  const { environment, restrictions, lifecycle, runtime } = state
  if (!environment || isBrowserHostUnsupported(environment)) return null
  const interrupted = lifecycle?.reason === 'browser-interrupted' || lifecycle?.reason === 'selkies-interrupted'
  const blocked = state.status === 'unavailable' || state.status === 'running' || lifecycle?.reason === 'policy-lost'
  const autoInstallDeps = Boolean(state.install.supported && (state.install.pending?.includes('dependencies') || state.install.pending?.includes('chrome')))
  const notices: Array<{ readonly key: string; readonly text: string }> = []
  const seen = new Set<string>()
  for (const issue of environment.issues) {
    const autoInstallable = (state.install.pending?.includes('selkies') && (issue === 'selkies-not-found' || issue === 'selkies-version-unsupported'))
      || (autoInstallDeps && (issue === 'missing-shared-libraries' || issue === 'browser-policy-isolation-unavailable'))
    const text = autoInstallable ? '请点击「安装浏览器」自动完成安装。' : issueLabels[issue]
    if (seen.has(text)) continue
    seen.add(text)
    notices.push({ key: issue, text })
  }
  return <>
    {notices.map(item => <p key={item.key}>{item.text}</p>)}
    {environment.browser && !environment.issues.some(issue => issue.startsWith('browser-policy-') || issue === 'browser-restriction-verifier-unavailable') && (restrictions === 'unsupported'
      ? <p>{state.selection.browserId === 'custom'
        ? '自定义路径不支持共享限制。请联系管理员移除 browser.executablePath 配置并重启 Gateway，再选择内置 Chrome。'
        : '此浏览器暂不支持共享限制。请在设置中安装并选择当前版本的内置 Chrome。'}</p>
      : restrictions !== 'verified' && (blocked || !restrictions)
        ? <p>未确认扩展与管理页限制，无法接管。请联系管理员核实隔离环境和策略验证支持，再重新检测。</p>
        : null)}
    {runtime?.sandbox === 'disabled' && <p>本次启动已禁用浏览器沙箱，请联系管理员检查宿主隔离条件。</p>}
    {runtime?.video === 'failed' && <p>Selkies 未能提供首帧。请重新连接，仍无画面时检查显示组件。</p>}
    {lifecycle && (detailed || interrupted || lifecycle.reason === 'idle' || lifecycle.cleanup !== 'complete' || lifecycle.reason === 'policy-lost') && <p>
      {stopReasons[lifecycle.reason]}。{lifecycle.cleanup === 'failed' ? '回收失败，请重试回收，确认退出前不能重启。'
        : lifecycle.cleanup === 'unconfirmed' ? '请管理员检查旧进程和目录权限，再重新检测。'
          : lifecycle.cleanup === 'pending' ? '正在等待进程退出。' : '回收已完成。'}
      {lifecycle.profile === 'retained' && '共享 Profile 已保留，登录是否有效由网站决定。'}
      {interrupted && lifecycle.canRestart && '重新检测后可手动重启。若浏览器提示恢复标签页，请确认后再恢复。'}
    </p>}
  </>
}

/** 将离线快照、进程握手和媒体证据分开显示。不会向网站发送探测请求。 */
function BrowserDiagnosticSummary({ state }: { state: BrowserStateView }) {
  const { environment, runtime, install, selection, restrictions } = state
  const host = environment?.host
  const target = environment?.browsers.find(item => item.id === selection.browserId)
  return <>
    <p>Chrome 安装版本：{install.installedVersion ?? '无'}</p>
    <p>{state.status === 'running' ? '启动候选' : '下次启动目标'}：{target ? target.name + ' ' + target.version : '未选定'}</p>
    {target && <p>共享库检查：{target.libraries === 'checked' ? 'ldd 本次未发现缺失' : target.libraries === 'missing' ? '发现缺失' : '未知'}</p>}
    {host && <>
      {host.rejected.map(item => <p key={item.id}>{item.id} 未入选：{item.reason === 'missing-libraries'
        ? '缺少共享库 ' + (item.missingLibraries ?? []).join(', ') : item.reason === 'version-unknown' ? '版本未知' : '产品或版本不兼容'}
        {item.versionFailure && ' · ' + versionFailures[item.versionFailure]}</p>)}
      <p>Gateway 语言：{host.language ?? '未知'} · 时区：{host.timeZone ?? '未知'}</p>
      <p>主机采样时间：{host.sampledAt}（未校时验证）</p>
      <p>简体中文字体：{host.chineseFonts === 'found' ? '找到匹配字体，页面显示待验证' : host.chineseFonts === 'missing' ? '未找到匹配字体' : '未知'}</p>
      <p>系统信任库：{host.trustStore === 'readable' ? '常用 CA 包可读' : host.trustStore === 'missing' ? '未找到非空 CA 包' : '未知'}。站点证书由浏览器验证。</p>
    </>}
    <p>扩展与管理页限制：{restrictions === 'verified' ? '本次已确认生效' : restrictions === 'unsupported' ? '不支持' : '未确认'}</p>
    <p>自动关闭：{BROWSER_IDLE_SHUTDOWN_MINUTES} 分钟未操作自动关闭</p>
    {runtime && state.status === 'running' && <>
      <p>当前运行：{runtime.source === 'managed' ? '内置' : runtime.source === 'custom' ? '自定义' : '系统'} {browserProductLabel(runtime.product)} {runtime.version}
        {target && target.version !== runtime.version && '（与检测版本不同）'}</p>
      <p>启动语言环境：{runtime.language ?? '未知'}（网页语言未测） · 共享 Profile：{runtime.profile === 'created' ? '新建' : '复用'}</p>
      <p>沙箱：{runtime.sandbox === 'disabled' ? '已禁用' : '未主动禁用，启用状态未确认'}</p>
      <p>页面合成：{runtime.compositing === 'hardware' ? '硬件' : runtime.compositing === 'software' ? '软件' : '未知'}</p>
      <p>Wayland 已初始化 · Selkies H.264：{runtime.video === 'first-frame' ? '已收到首帧' : runtime.video === 'failed' ? '首帧失败' : '等待首帧'}。客户端解码见工作台视频流。</p>
    </>}
  </>
}

/** 展示 Gateway 报告的宿主诊断，区分配置停用、内置安装引导与系统前置依赖提醒。 */
export function BrowserEnvironmentDetails({ state }: { state: BrowserStateView }) {
  const [copied, setCopied] = useState(false)
  const { environment } = state
  if (!environment) return <p>{state.status === 'unavailable'
    ? 'Gateway 已停用浏览器。可检查 browser.enabled 配置。' : '尚未检测 Gateway 主机环境。'}</p>

  const { platform, arch, osVersion, distribution, videoCodecs, missingLibraries, issues } = environment
  const systemLabel = distribution ? `${distribution.id} ${distribution.versionId}`.trim() : osVersion
  if (isBrowserHostUnsupported(environment)) {
    return <div className="space-y-1.5">
      <p>{platformNames[platform]} · {arch}{systemLabel && ` · ${systemLabel}`}</p>
      <p>请连接运行在 Linux x64 主机上的 Gateway。</p>
    </div>
  }
  const hasH264 = videoCodecs.includes('h264')
  const supportsManagedInstall = state.install.supported
  const canAutoInstallDeps = Boolean(supportsManagedInstall && (state.install.pending?.includes('dependencies') || state.install.pending?.includes('chrome')))
  const linuxCommand = buildLinuxDependencyCommand(environment)

  const copyCommand = (command: string | null) => {
    if (!command || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(command).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }).catch(() => undefined)
  }

  return <div className="space-y-1.5 text-left">
    <p>
      {platformNames[platform]} · {arch}{systemLabel && ` · ${systemLabel}`}
      {hasH264 && ' · H.264 可尝试连接'}
    </p>
    <BrowserDiagnosticSummary state={state} />
    {environment.selkies && <p>
      Selkies {environment.selkies.version ?? (environment.selkies.versionFailure
        ? versionFailures[environment.selkies.versionFailure] : issues.includes('selkies-probe-failed') ? '版本未知' : '未检测到')} · WebSocket · 总出口预算 {(environment.selkies.maxBitrateKbps / 1000).toFixed(1)} Mbps
    </p>}
    <BrowserNotices state={state} detailed />
    {missingLibraries && missingLibraries.length > 0 && (
      <p className="break-all">
        缺失共享库：<code className="text-foreground">{missingLibraries.join(', ')}</code>
      </p>
    )}
    {linuxCommand && !canAutoInstallDeps && (
      <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">请在 Gateway 主机安装以下必需系统依赖后点击「重新检测」：</span>
          <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-[11px]" onClick={() => copyCommand(linuxCommand)}>
            {copied
              ? <><Check className="mr-1 size-3" aria-hidden="true" />已复制</>
              : <><Copy className="mr-1 size-3" aria-hidden="true" />复制命令</>}
          </Button>
        </div>
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-background/80 p-2 font-mono text-[11px] text-foreground">
          {linuxCommand}
        </pre>
      </div>
    )}
    {!supportsManagedInstall && platform === 'linux' && issues.includes('browser-not-found') && !linuxCommand && <p>
      请联系管理员检查 Gateway 的内置 Chrome 安装条件。补齐后点击「重新检测」。
    </p>}
  </div>
}
