import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import type {
  BrowserEnvironmentDiagnostics, BrowserEnvironmentIssue, BrowserProduct, BrowserStateView,
} from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'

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
  'browser-incompatible': '浏览器版本、签名或安装布局未通过校验（须 136 及以上官方版本）。',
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
 * 仅覆盖明确的宿主机前置依赖（浏览器动态共享库与中文字体），不做隐式运行时兼容。
 */
export function buildLinuxDependencyCommand(environment: BrowserEnvironmentDiagnostics): string | null {
  if (environment.platform !== 'linux') return null
  if (!environment.issues.includes('missing-shared-libraries')) return null

  const distroId = environment.distribution?.id?.toLowerCase() ?? ''
  const versionMajor = Number((environment.distribution?.versionId ?? '').split('.')[0])

  if (RPM_DISTROS.has(distroId)) {
    const packages = [
      'nss', 'nspr', 'atk', 'at-spi2-atk', 'cups-libs', 'libdrm', 'libxkbcommon',
      'libXcomposite', 'libXdamage', 'libXfixes', 'libXrandr', 'mesa-libgbm',
      'alsa-lib', 'pango', 'cairo', 'google-noto-sans-cjk-ttc-fonts',
    ]
    return `sudo dnf install -y ${packages.join(' ')}`
  }

  const alsaPkg = (distroId === 'ubuntu' && Number.isFinite(versionMajor) && versionMajor >= 24)
    || (distroId === 'debian' && Number.isFinite(versionMajor) && versionMajor >= 13)
    ? 'libasound2t64'
    : 'libasound2'
  const packages = [
    'libnss3', 'libnspr4', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libcups2',
    'libdrm2', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3',
    'libxrandr2', 'libgbm1', alsaPkg, 'libpango-1.0-0', 'libcairo2', 'fonts-noto-cjk',
  ]
  return `sudo apt-get update && sudo apt-get install -y ${packages.join(' ')}`
}

/** 展示 Gateway 报告的宿主诊断，区分配置停用、内置安装引导与系统前置依赖提醒。 */
export function BrowserEnvironmentDetails({ state }: { state: BrowserStateView }) {
  const [copied, setCopied] = useState(false)
  const { environment } = state
  if (!environment) return <p>{state.status === 'unavailable'
    ? 'Gateway 已停用浏览器。可检查 browser.enabled 配置。' : '尚未检测 Gateway 主机环境。'}</p>

  const { platform, arch, osVersion, distribution, browser, videoCodecs, missingLibraries, issues } = environment
  const systemLabel = distribution ? `${distribution.id} ${distribution.versionId}`.trim() : osVersion
  if (isBrowserHostUnsupported(environment)) {
    return <div className="space-y-1.5">
      <p>{platformNames[platform]} · {arch}{systemLabel && ` · ${systemLabel}`}</p>
      <p>请连接运行在 Linux x64 主机上的 Gateway。</p>
    </div>
  }
  const hasH264 = videoCodecs.includes('h264')
  const supportsManagedInstall = state.install.supported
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
      {browser && ` · ${browserProductLabel(browser.product)} ${browser.version}`}
      {hasH264 && ' · H.264'}
    </p>
    {environment.selkies && <p>
      Selkies {environment.selkies.version ?? '未检测到'} · WebSocket · 总出口预算 {(environment.selkies.maxBitrateKbps / 1000).toFixed(1)} Mbps
    </p>}
    {issues.map(issue => <p key={issue}>{state.install.pending?.includes('selkies') && (issue === 'selkies-not-found' || issue === 'selkies-version-unsupported')
      ? '缺少显示组件，可通过下方的浏览器安装入口自动补齐。'
      : issueLabels[issue]}</p>)}
    {missingLibraries && missingLibraries.length > 0 && (
      <p className="break-all">
        缺失共享库：<code className="text-foreground">{missingLibraries.join(', ')}</code>
      </p>
    )}
    {linuxCommand && (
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
      请在 Linux（x64）宿主安装 64 位 Google Chrome Stable（136+）（建议一并安装中文字体 <code className="text-foreground">fonts-noto-cjk</code>），再点击「重新检测」。
    </p>}
  </div>
}
