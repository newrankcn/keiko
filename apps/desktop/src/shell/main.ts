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

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  children: (HTMLElement | string)[] = [],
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
  const header = el('div', { className: 'header' }, [
    el('h1', {}, [status.title ?? status.appDisplayName]),
    el('span', { className: 'badge' }, [
      status.environment === 'development' ? `DEV · v${status.appVersion}` : `v${status.appVersion}`,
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
