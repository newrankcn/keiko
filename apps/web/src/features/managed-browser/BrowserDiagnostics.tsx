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
  'virtual-display-missing': 'Gateway 主机缺少可用的图形显示或 Xvfb 虚拟显示服务，安装前无法运行。',
  'sandbox-unavailable': '浏览器沙箱未通过校验（请使用非 root 普通用户运行 Gateway，并确认系统支持 Chrome 沙箱）。',
  'missing-shared-libraries': 'Gateway 主机缺少浏览器运行所需的 Linux 系统共享库，安装完成前无法运行。',
}

const RPM_DISTROS = new Set(['rhel', 'centos', 'rocky', 'almalinux', 'fedora', 'anolis', 'alinux', 'openeuler'])

/**
 * 依据 Linux 发行版与缺失诊断生成一行可复制的系统依赖安装命令。
 * 仅覆盖明确的宿主机前置依赖（Xvfb 与浏览器动态共享库），不做隐式运行时兼容。
 */
export function buildLinuxDependencyCommand(environment: BrowserEnvironmentDiagnostics): string | null {
  if (environment.platform !== 'linux') return null
  const needXvfb = environment.issues.includes('virtual-display-missing')
  const needLibs = environment.issues.includes('missing-shared-libraries')
  if (!needXvfb && !needLibs) return null

  const distroId = environment.distribution?.id?.toLowerCase() ?? ''
  const versionMajor = Number((environment.distribution?.versionId ?? '').split('.')[0])

  if (RPM_DISTROS.has(distroId)) {
    const packages: string[] = []
    if (needXvfb) packages.push('xorg-x11-server-Xvfb')
    if (needLibs) {
      packages.push(
        'nss', 'nspr', 'atk', 'at-spi2-atk', 'cups-libs', 'libdrm', 'libxkbcommon',
        'libXcomposite', 'libXdamage', 'libXfixes', 'libXrandr', 'mesa-libgbm',
        'alsa-lib', 'pango', 'cairo',
      )
    }
    packages.push('google-noto-sans-cjk-ttc-fonts')
    return `sudo dnf install -y ${packages.join(' ')}`
  }

  const packages: string[] = []
  if (needXvfb) packages.push('xvfb')
  if (needLibs) {
    const alsaPkg = (distroId === 'ubuntu' && Number.isFinite(versionMajor) && versionMajor >= 24)
      || (distroId === 'debian' && Number.isFinite(versionMajor) && versionMajor >= 13)
      ? 'libasound2t64'
      : 'libasound2'
    packages.push(
      'libnss3', 'libnspr4', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libcups2',
      'libdrm2', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3',
      'libxrandr2', 'libgbm1', alsaPkg, 'libpango-1.0-0', 'libcairo2',
    )
  }
  packages.push('fonts-noto-cjk', 'ffmpeg')
  return `sudo apt-get update && sudo apt-get install -y ${packages.join(' ')}`
}

/** Linux 宿主机缺少可用 ffmpeg（H.264 加速）时生成可选加速安装命令，提升公网远程操作流畅度。 */
export function buildLinuxVideoAccelerationCommand(environment: BrowserEnvironmentDiagnostics): string | null {
  if (environment.platform !== 'linux') return null
  if (environment.videoCodecs?.includes('h264')) return null
  if (environment.issues.includes('virtual-display-missing')) return null
  const distroId = environment.distribution?.id?.toLowerCase() ?? ''
  if (RPM_DISTROS.has(distroId)) {
    return 'sudo dnf install -y ffmpeg'
  }
  return 'sudo apt-get update && sudo apt-get install -y ffmpeg'
}

/** 展示 Gateway 报告的宿主诊断，区分配置停用、内置安装引导与系统前置依赖提醒。 */
export function BrowserEnvironmentDetails({ state }: { state: BrowserStateView }) {
  const [copied, setCopied] = useState(false)
  const { environment } = state
  if (!environment) return <p>{state.status === 'unavailable'
    ? 'Gateway 已停用浏览器。可检查 browser.enabled 配置。' : '尚未检测 Gateway 主机环境。'}</p>

  const { platform, arch, osVersion, distribution, browser, videoCodecs, missingLibraries, issues } = environment
  const systemLabel = distribution ? `${distribution.id} ${distribution.versionId}`.trim() : osVersion
  const hasH264 = Boolean(videoCodecs?.includes('h264'))
  const supportsManagedInstall = Boolean(state.install?.supported)
  const linuxCommand = buildLinuxDependencyCommand(environment)
  const videoAccelCommand = !linuxCommand ? buildLinuxVideoAccelerationCommand(environment) : null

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
      {hasH264 && ' · H.264 加速'}
    </p>
    {issues.map(issue => <p key={issue}>{issueLabels[issue]}</p>)}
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
    {videoAccelCommand && (
      <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">建议安装 ffmpeg 开启 H.264 视频加速（当前为 JPEG 兼容模式，公网操作会明显偏慢）：</span>
          <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-[11px]" onClick={() => copyCommand(videoAccelCommand)}>
            {copied
              ? <><Check className="mr-1 size-3" aria-hidden="true" />已复制</>
              : <><Copy className="mr-1 size-3" aria-hidden="true" />复制命令</>}
          </Button>
        </div>
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-background/80 p-2 font-mono text-[11px] text-foreground">
          {videoAccelCommand}
        </pre>
      </div>
    )}
    {!supportsManagedInstall && platform === 'darwin' && issues.includes('browser-not-found') && <p>
      请在 Gateway 主机安装 <a className="text-primary underline" href="https://www.google.com/chrome/"
        target="_blank" rel="noreferrer">Google Chrome</a> 或 <a className="text-primary underline" href="https://www.microsoft.com/edge"
        target="_blank" rel="noreferrer">Microsoft Edge</a>（136+），再重新检测。
    </p>}
    {!supportsManagedInstall && platform === 'linux' && issues.includes('browser-not-found') && !linuxCommand && <p>
      请在 Linux（x64）宿主安装 64 位 Google Chrome Stable（136+）及 <code className="text-foreground">xvfb</code>（建议一并安装中文字体 <code className="text-foreground">fonts-noto-cjk</code>），再点击「重新检测」。
    </p>}
  </div>
}
