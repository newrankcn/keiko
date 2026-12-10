import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, release, tmpdir, version } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserCdpPipe } from '../src/infrastructure/browser/cdp-pipe.ts'
import { sendBrowserPageInput } from '../src/infrastructure/browser/cdp-input.ts'

const { platform, arch } = process
const abort = new AbortController()
const fixture = `<!doctype html><meta charset="utf-8"><title>Keiko CDP probe</title>
<style>body{min-height:200vh}input{caret-color:transparent}</style>
<h1>Keiko 浏览器探针</h1><button id="change">改变画面</button><p><input id="text"></p>
<button id="prompt">打开网页对话框</button>
<a id="popup" href="/popup" target="_blank" rel="opener">打开新标签</a>
<script>
  document.querySelector('#change').onclick = () => {
    document.body.dataset.clicked = 'yes'; document.body.style.background = '#9adfa4';
  };
  document.querySelector('#prompt').onclick = () => {
    document.body.dataset.prompt = prompt('网页输入测试', '默认值');
  };
</script>`

/** 仅用于技术门槛：默认查标准安装位置，特定测试镜像可传入 Chrome 绝对路径。 */
async function findChrome(override) {
  if (override !== undefined && !path.isAbsolute(override)) throw new Error('请传入 Chrome 可执行文件的绝对路径')
  const apps = ['Google Chrome.app', 'Chromium.app']
  const candidates = override !== undefined ? [override] : platform === 'darwin'
    ? apps.flatMap(app => ['/Applications', path.join(homedir(), 'Applications')]
      .map(root => path.join(root, app, 'Contents', 'MacOS', path.basename(app, '.app'))))
    : platform === 'win32'
      ? [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
        .filter(root => root && path.isAbsolute(root)).map(root => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium']
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return candidate
    } catch { /* 尝试同平台的下一候选项。 */ }
  }
  throw new Error('未找到可执行的 Chrome；安装后再运行，或传入兼容浏览器的绝对路径')
}

async function waitFor(read, message, signal) {
  const deadline = performance.now() + 5_000
  do {
    signal?.throwIfAborted()
    const value = await read()
    if (value) return value
    await sleep(20, undefined, { signal })
  } while (performance.now() < deadline)
  throw new Error(message)
}

function groupExists(pid) {
  if (platform === 'win32' || !pid) return false
  try { process.kill(-pid, 0); return true }
  catch (error) { if (error.code === 'ESRCH') return false; throw error }
}

/** Chrome 可能关闭管道而未回复 Browser.close；必须独立确认进程退出。 */
async function closeChrome(child, cdp, hasExited, onCleanup) {
  await cdp.send('Browser.close').catch(() => undefined)
  cdp.close()
  let forced = false
  try { await waitFor(hasExited, 'Chrome 未在宽限期内退出') }
  catch {
    forced = true
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      try {
        if (platform === 'win32') child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
      } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    await waitFor(hasExited, '未确认探针 Chrome 退出')
  }
  if (platform !== 'win32') await waitFor(() => !groupExists(child.pid), '探针 Chrome 进程组仍有残留')
  onCleanup(true)
  if (forced) throw new Error('探针 Chrome 需要强制结束，未通过优雅退出验证')
}

/** 每次只运行本探针创建的浏览器，等待退出；无法确认退出时保留临时 Profile 以便诊断。 */
async function withChrome(executable, root, verify, onCleanup) {
  abort.signal.throwIfAborted()
  const child = spawn(executable, [
    `--user-data-dir=${path.join(root, 'profile')}`, '--remote-debugging-pipe',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-breakpad', '--disable-background-mode',
    '--window-size=1280,800',
    ...(platform === 'linux' ? ['--window-position=0,0', '--ozone-platform=x11', '--disable-dev-shm-usage', '--password-store=basic'] : []),
    'about:blank',
  ], { cwd: root, shell: false, windowsHide: false, detached: platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  onCleanup(false)
  let exited = false
  child.once('close', () => { exited = true })
  child.on('error', () => { /* 以 CDP 管道是否就绪及子进程关闭为准，不打印命令行。 */ })
  const cdp = new BrowserCdpPipe(child.stdio[3], child.stdio[4])
  try {
    const { product } = await cdp.send('Browser.getVersion')
    assert.match(product, /^(Chrome|Edg|Chromium)\/\d+(?:\.\d+){3}$/)
    return { browser: product, ...await verify(cdp) }
  } finally {
    await closeChrome(child, cdp, () => exited, onCleanup)
  }
}

/** 脚本求值仅用于读取固定本地测试页的断言，不属于 Gateway 或 Web 的浏览器接口。 */
async function evaluate(cdp, sessionId, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
  if (exceptionDetails) throw new Error('探针测试页面求值失败')
  return result.value
}

/** 将测试控件的中心转换为页面坐标，再沿用实际的 CDP 按下和释放命令。 */
async function clickPage(cdp, sessionId, selector, send = action => sendBrowserPageInput(cdp, sessionId, action)) {
  const point = await evaluate(cdp, sessionId, `(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`)
  const click = { kind: 'pointer', button: 'left', clickCount: 1, modifiers: 0, ...point }
  await send({ ...click, phase: 'down', buttons: 1 })
  await send({ ...click, phase: 'up', buttons: 0 })
}

/** 在固定本地页验证键盘、Unicode 文本、对话框和滚轮的实际效果。 */
async function verifyPageInput(cdp, sessionId) {
  await clickPage(cdp, sessionId, '#text')
  const key = { kind: 'key', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 }
  await sendBrowserPageInput(cdp, sessionId, { ...key, phase: 'down', text: 'a' })
  await sendBrowserPageInput(cdp, sessionId, { ...key, phase: 'up' })
  for (const text of ['中文', '粘贴文本']) await sendBrowserPageInput(cdp, sessionId, { kind: 'text', text })
  assert.equal(await evaluate(cdp, sessionId, 'document.querySelector("#text").value'), 'a中文粘贴文本')

  let opened
  let clickAcknowledged = false
  const unsubscribe = cdp.subscribe(event => {
    if (event.method === 'Page.javascriptDialogOpening' && event.sessionId === sessionId) opened = event.params
  })
  let dialogOpenedBeforeClickAck = false
  try {
    const respond = async () => {
      const dialog = await waitFor(() => opened, '未发现网页对话框', abort.signal)
      assert.equal(dialog.type, 'prompt')
      await sleep(100, undefined, { signal: abort.signal })
      dialogOpenedBeforeClickAck = !clickAcknowledged
      await sendBrowserPageInput(cdp, sessionId, { kind: 'dialog', accept: true, promptText: '已接管' })
    }
    await Promise.all([
      clickPage(cdp, sessionId, '#prompt').then(() => { clickAcknowledged = true }),
      respond(),
    ])
    await waitFor(() => evaluate(cdp, sessionId, 'document.body.dataset.prompt === "已接管"'), '网页未收到对话框响应', abort.signal)
  } finally {
    unsubscribe()
  }

  await sendBrowserPageInput(cdp, sessionId, { kind: 'wheel', x: 100, y: 200, deltaX: 0, deltaY: 400, modifiers: 0 })
  await waitFor(() => evaluate(cdp, sessionId, 'window.scrollY > 0'), '滚轮未移动页面', abort.signal)
  return { dialogOpenedBeforeClickAck }
}

async function openTab(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  await cdp.send('Target.activateTarget', { targetId })
  await cdp.send('Page.enable', undefined, sessionId)
  const navigation = await cdp.send('Page.navigate', { url }, sessionId)
  assert.equal(navigation.errorText, undefined, '测试页面未完成导航')
  await waitFor(() => evaluate(cdp, sessionId, 'Boolean(document.querySelector("#change"))'), '测试页面未就绪', abort.signal)
  return { targetId, sessionId }
}

/** 用固定的本地按钮采样首帧和画面反馈；不把本机 CDP 时间算作端到端延迟。 */
async function sampleFrames(cdp, sessionId, click) {
  let latest
  let error
  const unsubscribe = cdp.subscribe(event => {
    if (event.method !== 'Page.screencastFrame' || event.sessionId !== sessionId) return
    const { data, metadata, sessionId: frameId } = event.params
    if (typeof data !== 'string' || !Number.isInteger(frameId) || !metadata?.deviceWidth || !metadata?.deviceHeight) return
    latest = { data, time: performance.now() }
    void cdp.send('Page.screencastFrameAck', { sessionId: frameId }, sessionId).catch(failure => { error = failure })
  })
  const read = () => {
    if (error) throw error
    return latest
  }
  try {
    const begin = performance.now()
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800 }, sessionId)
    const first = await waitFor(read, '未收到当前标签的 CDP 画面', abort.signal)
    const jpeg = Buffer.from(first.data, 'base64')
    assert.equal(jpeg.readUInt16BE(0), 0xffd8, '首帧不是 JPEG')
    const sample = { firstFrameMs: Math.round(first.time - begin), firstFrameBytes: jpeg.length }
    if (click) {
      const start = performance.now()
      await clickPage(cdp, sessionId, '#change')
      assert.equal(await evaluate(cdp, sessionId, 'document.body.dataset.clicked'), 'yes')
      const changed = await waitFor(() => read()?.data !== first.data && latest?.time >= start ? latest : undefined,
        '点击后画面未更新', abort.signal)
      sample.clickToFrameMs = Math.round(changed.time - start)
    }
    return sample
  } finally {
    await cdp.send('Page.stopScreencast', undefined, sessionId).catch(() => undefined)
    unsubscribe()
  }
}

/** 用已构建的页面服务验证真实 Chrome 上的票据、帧和接管。默认单机探针仍可直接执行源码。 */
async function verifyGatewaySession(cdp, url) {
  const { BrowserPageSession } = await import('../dist/infrastructure/browser/page-session.js')
  const { parseBrowserControlInput } = await import('../dist/infrastructure/browser/control-input.js')
  const { decodeBrowserFrame } = await import('@keiko/protocol/gateway')
  const session = new BrowserPageSession(cdp, () => undefined, () => { frameError = true })
  const origin = new URL(url).origin
  const operator = { userId: 'operator', label: '探针操作者', authenticationId: 'probe', permits: () => true }
  const viewer = { userId: 'viewer', label: '探针观察者', authenticationId: 'probe-viewer', permits: mode => mode === 'view' }
  let frameError = false
  let latest
  try {
    await session.start()
    const first = session.page.activeTabId
    assert(first, '页面服务未接入首个标签')
    const { ticket: viewTicket } = session.access.issue(viewer, { clientId: 'viewer', mode: 'view' }, origin)
    const view = session.access.connect(viewTicket, origin, () => undefined)
    session.frames.subscribe({ bufferedAmount: 0, send: packet => { latest = decodeBrowserFrame(packet) }, close: () => undefined })
    const frame = () => {
      if (frameError) throw new Error('页面服务未能确认 Chrome 的画面')
      return latest?.pageEpoch === session.page.epoch && latest
    }
    await waitFor(frame, '页面服务未收到首帧', abort.signal)
    const controller = async (clientId, force = false) => {
      const { leaseEpoch } = await session.access.takeover(operator, { clientId, force })
      const { ticket } = session.access.issue(operator, { clientId, mode: 'control', leaseEpoch }, origin)
      const control = session.access.connect(ticket, origin, () => undefined)
      return (action, pageEpoch = session.page.epoch) => session.control(control.id, parseBrowserControlInput(JSON.stringify({ action, pageEpoch })))
    }
    const send = await controller('control-one')
    await assert.rejects(session.control(view.id, { pageEpoch: session.page.epoch, action: { kind: 'new-tab' } }), { code: 'BROWSER_TAKEOVER_REQUIRED' })
    const oldEpoch = session.page.epoch
    await send({ kind: 'navigate', url })
    await assert.rejects(send({ kind: 'text', text: '过期输入' }, oldEpoch), { code: 'BROWSER_PAGE_CHANGED' })
    const { sessionId: inspector } = await cdp.send('Target.attachToTarget', { targetId: first, flatten: true })
    await waitFor(() => evaluate(cdp, inspector, 'Boolean(document.querySelector("#prompt"))'), '页面服务测试页未就绪', abort.signal)
    await waitFor(frame, '页面服务导航后未收到画面', abort.signal)
    await clickPage(cdp, inspector, '#text', send)
    await send({ kind: 'text', text: '中文页面服务' })
    assert.equal(await evaluate(cdp, inspector, 'document.querySelector("#text").value'), '中文页面服务')

    await Promise.all([
      clickPage(cdp, inspector, '#prompt', send),
      (async () => {
        await waitFor(() => session.page.dialog?.type === 'prompt', '页面服务未收到提示框', abort.signal)
        await send({ kind: 'dialog', accept: true, promptText: '手工确认' })
      })(),
    ])
    assert.equal(await evaluate(cdp, inspector, 'document.body.dataset.prompt'), '手工确认')
    await waitFor(frame, '关闭对话框后未收到画面', abort.signal)
    const [, next] = await Promise.all([
      clickPage(cdp, inspector, '#prompt', send),
      (async () => {
        await waitFor(() => session.page.dialog?.type === 'prompt', '抢占前未收到提示框', abort.signal)
        return controller('control-two', true)
      })(),
    ])
    assert.equal(await evaluate(cdp, inspector, 'document.body.dataset.prompt'), 'null')
    await assert.rejects(send({ kind: 'text', text: '过期控制者' }), { code: 'BROWSER_TAKEOVER_REQUIRED' })
    await next({ kind: 'new-tab' })
    const secondTab = session.page.activeTabId
    assert(secondTab && secondTab !== first)
    await waitFor(frame, '新标签未出帧', abort.signal)
    await next({ kind: 'activate-tab', tabId: first })
    assert.equal(session.page.activeTabId, first)
    await waitFor(frame, '切回原标签后未出帧', abort.signal)

    // 验证导航历史后退、前进、刷新与关闭标签（含关闭最后标签自动补空白页）。
    const secondUrl = `${url}/page-2`
    await next({ kind: 'navigate', url: secondUrl })
    await waitFor(() => session.page.tabs.find(tab => tab.id === first)?.url === secondUrl && session.page.canGoBack, '二次导航后未更新可后退状态', abort.signal)
    await waitFor(frame, '二次导航后未出帧', abort.signal)
    await next({ kind: 'go-back' })
    await waitFor(() => session.page.tabs.find(tab => tab.id === first)?.url === `${url}/` && session.page.canGoForward, '后退后未恢复原页与可前进状态', abort.signal)
    await waitFor(frame, '后退后未出帧', abort.signal)
    await next({ kind: 'go-forward' })
    await waitFor(() => session.page.tabs.find(tab => tab.id === first)?.url === secondUrl, '前进后未到达目标页', abort.signal)
    await waitFor(frame, '前进后未出帧', abort.signal)
    await next({ kind: 'reload' })
    await waitFor(() => evaluate(cdp, inspector, 'Boolean(document.querySelector("#popup"))'), '刷新后页面未就绪', abort.signal)
    await waitFor(frame, '刷新后未出帧', abort.signal)

    // 验证 target="_blank" 打开新标签时自动跟随。
    await clickPage(cdp, inspector, '#popup', next)
    await waitFor(() => session.page.activeTabId !== first && session.page.activeTabId !== secondTab &&
      session.page.tabs.find(tab => tab.id === session.page.activeTabId)?.url === `${url}/popup`, '新窗口链接未自动跟随', abort.signal)
    const popupTab = session.page.activeTabId
    await waitFor(frame, '新窗口标签未出帧', abort.signal)

    // 关闭多余标签，并验证关闭最后一个标签后自动创建并切换空白页。
    await next({ kind: 'close-tab', tabId: popupTab })
    await waitFor(frame, '关闭弹窗标签后相邻标签未出帧', abort.signal)
    await next({ kind: 'close-tab', tabId: secondTab })
    await waitFor(frame, '关闭第二标签后原标签未出帧', abort.signal)
    assert.deepEqual(session.page.tabs.map(tab => tab.id), [first])
    await next({ kind: 'close-tab', tabId: first })
    assert.equal(session.page.tabs.length, 1)
    assert.notEqual(session.page.activeTabId, first)
    assert.equal(session.page.tabs[0].url, 'about:blank')
    await waitFor(frame, '关闭最后一个标签后新空白页未出帧', abort.signal)
  } finally {
    await session.close()
  }
}

async function probe() {
  const args = process.argv.slice(2)
  const gatewaySession = args[0] === '--gateway-session'
  if (gatewaySession) args.shift()
  if (!['darwin', 'linux', 'win32'].includes(platform) || args.length > 1 || args[0]?.startsWith('--')) {
    throw new Error('用法：node probe-browser-cdp.mjs [--gateway-session] [Chrome 绝对路径]')
  }
  if (platform === 'linux' && process.getuid() === 0) throw new Error('请使用非 root 用户运行；探针不会关闭 Chrome 沙箱')
  const executable = await findChrome(args[0])
  const root = await mkdtemp(path.join(tmpdir(), 'keiko-browser-probe-'))
  let safeToClean = true
  const trackChrome = (stopped) => { safeToClean = stopped }
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(fixture)
  })
  try {
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    const url = `http://127.0.0.1:${server.address().port}`
    const sample = await withChrome(executable, root, async cdp => {
      const first = await openTab(cdp, url)
      const frame = await sampleFrames(cdp, first.sessionId, true)
      const input = await verifyPageInput(cdp, first.sessionId)
      await evaluate(cdp, first.sessionId, 'localStorage.setItem("keiko-probe", "persisted")')
      const second = await openTab(cdp, `${url}/second`)
      const { targetInfos } = await cdp.send('Target.getTargets')
      assert(targetInfos.some(target => target.type === 'page' && target.targetId === second.targetId))
      const secondFrame = await sampleFrames(cdp, second.sessionId, false)
      await cdp.send('Target.activateTarget', { targetId: first.targetId })
      return { ...frame, ...input, secondTabFirstFrameMs: secondFrame.firstFrameMs }
    }, trackChrome)
    await withChrome(executable, root, async cdp => {
      const { sessionId } = await openTab(cdp, url)
      assert.equal(await evaluate(cdp, sessionId, 'localStorage.getItem("keiko-probe")'), 'persisted')
    }, trackChrome)
    if (gatewaySession) await withChrome(executable, root, cdp => verifyGatewaySession(cdp, url), trackChrome)
    abort.signal.throwIfAborted()
    return { platform, arch, os: version(), kernel: release(), ...sample, pageInput: true, persisted: true,
      ...(gatewaySession ? { gatewaySession: true } : {}),
      exitCheck: platform === 'win32' ? 'root-process-only' : 'root-and-process-group' }
  } finally {
    try {
      if (server.listening) {
        const closing = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await closing
      }
    } finally {
      if (safeToClean) await rm(root, { recursive: true, force: true, maxRetries: 3 })
      else console.error(`未确认退出，保留本次探针临时目录：${root}`)
    }
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort.abort(new Error('探针已被中断')))
try { console.log(JSON.stringify(await probe(), null, 2)) }
catch (error) {
  console.error(`浏览器技术探针失败：${error.message}`)
  process.exitCode = 1
}
