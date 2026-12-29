interface ShellStatus {
  appDisplayName: string
  appVersion: string
  environment: 'production' | 'development'
  dataRoot: string
  signingMode: 'signed' | 'unsigned'
  phase: 'idle' | 'starting' | 'external-detected' | 'ready' | 'stopping' | 'error'
  message?: string
  title?: string
  canRetryStop?: boolean
  recentLogs?: string[]
  external?: {
    url: string
    port: number
    version: string
    pid: number
  }
}

interface KeikoShellApi {
  getStatus(): Promise<ShellStatus>
  retryStart(): Promise<void>
  attachExternal(): Promise<void>
  retryStop(): Promise<void>
  forceQuit(): Promise<void>
  openLogs(): Promise<void>
  openDataRoot(): Promise<void>
  onStatusChange(listener: (status: ShellStatus) => void): () => void
}

const shellApi = (window as unknown as { keikoShell?: KeikoShellApi }).keikoShell
const root = document.getElementById('root')!
const SVG_NS = 'http://www.w3.org/2000/svg'
const KEIKO_FIN_PATH =
  'M179 772C242 764 273 720 304 650C348 548 398 426 486 322C551 250 621 216 691 217C713 218 719 237 704 262C660 340 632 437 634 522C637 616 668 710 730 751C749 763 769 769 795 772Z'

function svgEl(tag: string, attrs: Record<string, string>, children: SVGElement[] = []): SVGElement {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  for (const child of children) node.append(child)
  return node
}

/** 以安全 DOM API 构造同源破冰一鳍品牌图标，开发态切换为琥珀橙配色以与正式版区分，遵守壳层页面严格 CSP。 */
function createBrandBadge(isDev = false): SVGSVGElement {
  const skyStops = isDev
    ? [
        svgEl('stop', { offset: '0%', 'stop-color': '#F98418' }),
        svgEl('stop', { offset: '52%', 'stop-color': '#E8580C' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#A6300A' }),
      ]
    : [
        svgEl('stop', { offset: '0%', 'stop-color': '#222C36' }),
        svgEl('stop', { offset: '56%', 'stop-color': '#111A21' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#080B10' }),
      ]
  const waterStops = isDev
    ? [
        svgEl('stop', { offset: '0%', 'stop-color': '#FB923C', 'stop-opacity': '0.46' }),
        svgEl('stop', { offset: '48%', 'stop-color': '#C2410C', 'stop-opacity': '0.2' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#160903', 'stop-opacity': '0' }),
      ]
    : [
        svgEl('stop', { offset: '0%', 'stop-color': '#38BDF8', 'stop-opacity': '0.42' }),
        svgEl('stop', { offset: '48%', 'stop-color': '#305366', 'stop-opacity': '0.18' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#090C11', 'stop-opacity': '0' }),
      ]
  const reflStops = isDev
    ? [
        svgEl('stop', { offset: '0%', 'stop-color': '#FDBA74', 'stop-opacity': '0.42' }),
        svgEl('stop', { offset: '48%', 'stop-color': '#C2410C', 'stop-opacity': '0.18' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#160903', 'stop-opacity': '0' }),
      ]
    : [
        svgEl('stop', { offset: '0%', 'stop-color': '#8FD8F8', 'stop-opacity': '0.46' }),
        svgEl('stop', { offset: '48%', 'stop-color': '#305366', 'stop-opacity': '0.2' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#090C11', 'stop-opacity': '0' }),
      ]
  const lineStops = isDev
    ? [
        svgEl('stop', { offset: '0%', 'stop-color': '#FDBA74', 'stop-opacity': '0' }),
        svgEl('stop', { offset: '18%', 'stop-color': '#FED7AA', 'stop-opacity': '0.72' }),
        svgEl('stop', { offset: '50%', 'stop-color': '#FFFFFF' }),
        svgEl('stop', { offset: '82%', 'stop-color': '#FED7AA', 'stop-opacity': '0.72' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#FDBA74', 'stop-opacity': '0' }),
      ]
    : [
        svgEl('stop', { offset: '0%', 'stop-color': '#7DD3FC', 'stop-opacity': '0' }),
        svgEl('stop', { offset: '18%', 'stop-color': '#B8D4E3', 'stop-opacity': '0.62' }),
        svgEl('stop', { offset: '50%', 'stop-color': '#FFFFFF' }),
        svgEl('stop', { offset: '82%', 'stop-color': '#B8D4E3', 'stop-opacity': '0.62' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#7DD3FC', 'stop-opacity': '0' }),
      ]

  const defs = svgEl('defs', {}, [
    svgEl('radialGradient', { id: 'ksSky', cx: '50%', cy: '14%', r: '84%' }, skyStops),
    svgEl('radialGradient', { id: 'ksWater', cx: '50%', cy: '0%', r: '58%' }, waterStops),
    svgEl('linearGradient', { id: 'ksRefl', gradientUnits: 'userSpaceOnUse', x1: '512', y1: '772', x2: '512', y2: '210' }, reflStops),
    svgEl('linearGradient', { id: 'ksLine', x1: '0%', y1: '0%', x2: '100%', y2: '0%' }, lineStops),
  ])

  return svgEl('svg', { class: 'brand-mark', viewBox: '0 0 1024 1024', 'aria-hidden': 'true' }, [
    defs,
    svgEl('rect', { width: '1024', height: '1024', fill: 'url(#ksSky)' }),
    svgEl('rect', { y: '772', width: '1024', height: '252', fill: isDev ? '#1D0C04' : '#070A0F' }),
    svgEl('ellipse', { cx: '512', cy: '780', rx: '380', ry: '165', fill: 'url(#ksWater)' }),
    svgEl('g', { transform: 'translate(0 1251) scale(1 -0.62)' }, [
      svgEl('path', { d: KEIKO_FIN_PATH, fill: 'url(#ksRefl)' }),
    ]),
    svgEl('path', { d: KEIKO_FIN_PATH, fill: '#FFFFFF' }),
    svgEl('rect', { x: '64', y: '765', width: '896', height: '14', rx: '7', fill: 'url(#ksLine)' }),
  ]) as SVGSVGElement
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  children: (Element | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'className') node.className = value
    else node.setAttribute(key, value)
  }
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function render(status: ShellStatus): void {
  root.replaceChildren()
  const isDev = status.environment === 'development'
  const header = el('div', { className: 'header' }, [
    el('div', { className: 'brand' }, [
      createBrandBadge(isDev),
      el('h1', {}, [status.title ?? status.appDisplayName]),
    ]),
    el('span', { className: 'badge' }, [
      isDev ? `DEV · v${status.appVersion}` : `v${status.appVersion}`,
    ]),
  ])
  root.append(header)

  if (status.phase === 'starting' || status.phase === 'stopping' || status.phase === 'idle') {
    const line = el('p', {}, [
      el('span', { className: 'spinner' }),
      status.message ?? '正在启动本地 Keiko 服务…',
    ])
    root.append(line)
    root.append(el('div', { className: 'meta' }, [`数据目录：${status.dataRoot}`]))
    return
  }

  if (status.phase === 'external-detected' && status.external) {
    root.append(
      el('p', {}, [
        `检测到同一数据目录已有运行中的本机 Keiko 服务（版本 v${status.external.version}，端口 ${status.external.port}，PID ${status.external.pid}）。`,
      ]),
      el('p', {}, [
        '你可以直接用桌面窗口连接该服务；连接后退出 Keiko Desktop 不会停止该外部服务。',
      ]),
      el('div', { className: 'meta' }, [`数据目录：${status.dataRoot}\n服务地址：${status.external.url}`]),
    )
    const connectBtn = el('button', { className: 'primary' }, ['连接现有服务'])
    connectBtn.onclick = () => {
      connectBtn.disabled = true
      void shellApi?.attachExternal()
    }
    const retryBtn = el('button', {}, ['重新检测'])
    retryBtn.onclick = () => { void shellApi?.retryStart() }
    root.append(el('div', { className: 'actions' }, [connectBtn, retryBtn]))
    return
  }

  if (status.phase === 'error') {
    root.append(el('p', {}, [status.message ?? '本地服务启动或停机遇到异常。']))
    root.append(el('div', { className: 'meta' }, [`数据目录：${status.dataRoot}`]))
    if (status.recentLogs && status.recentLogs.length > 0) {
      root.append(el('pre', { className: 'logs' }, [status.recentLogs.slice(-25).join('\n')]))
    }
    const buttons: HTMLElement[] = []
    if (status.canRetryStop) {
      const retryStopBtn = el('button', { className: 'primary' }, ['重试优雅退出'])
      retryStopBtn.onclick = () => { void shellApi?.retryStop() }
      const forceQuitBtn = el('button', { className: 'danger' }, ['强制退出'])
      forceQuitBtn.onclick = () => { void shellApi?.forceQuit() }
      buttons.push(retryStopBtn, forceQuitBtn)
    } else {
      const retryBtn = el('button', { className: 'primary' }, ['重新启动服务'])
      retryBtn.onclick = () => { void shellApi?.retryStart() }
      buttons.push(retryBtn)
    }
    const logsBtn = el('button', {}, ['打开日志目录'])
    logsBtn.onclick = () => { void shellApi?.openLogs() }
    const dataBtn = el('button', {}, ['打开数据目录'])
    dataBtn.onclick = () => { void shellApi?.openDataRoot() }
    buttons.push(logsBtn, dataBtn)
    root.append(el('div', { className: 'actions' }, buttons))
  }
}

if (shellApi) {
  shellApi.onStatusChange(render)
  void shellApi.getStatus().then(render)
}
