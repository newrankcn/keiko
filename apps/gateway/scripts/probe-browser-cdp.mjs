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

/** 探针脚本内联的 CDP 输入辅助函数（仅用于本地 CDP 诊断脚本，不属于线上 Selkies Wayland 输入链路）。 */
async function sendBrowserPageInput(cdp, sessionId, action) {
  switch (action.kind) {
    case 'pointer': {
      const type = action.phase === 'move' ? 'mouseMoved' : action.phase === 'down' ? 'mousePressed' : 'mouseReleased'
      let button = action.button ?? 'none'
      if (action.phase === 'move') {
        if (action.buttons & 1) button = 'left'
        else if (action.buttons & 2) button = 'right'
        else if (action.buttons & 4) button = 'middle'
        else button = 'none'
      }
      await cdp.send('Input.dispatchMouseEvent', {
        type, x: action.x, y: action.y, button, buttons: action.buttons,
        force: action.buttons ? 0.5 : 0,
        clickCount: action.phase === 'move' ? undefined : action.clickCount ?? 1, modifiers: action.modifiers,
      }, sessionId)
      return
    }
    case 'wheel':
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: action.x, y: action.y, deltaX: action.deltaX, deltaY: action.deltaY, modifiers: action.modifiers,
      }, sessionId)
      return
    case 'key':
      await cdp.send('Input.dispatchKeyEvent', {
        type: action.phase === 'up' ? 'keyUp' : action.text === undefined ? 'rawKeyDown' : 'keyDown',
        key: action.key, code: action.code, windowsVirtualKeyCode: action.keyCode, modifiers: action.modifiers,
        autoRepeat: action.repeat, text: action.phase === 'down' ? action.text : undefined,
      }, sessionId)
      return
    case 'text':
      await cdp.send('Input.insertText', { text: action.text }, sessionId)
      return
    case 'dialog':
      await cdp.send('Page.handleJavaScriptDialog', { accept: action.accept, promptText: action.promptText }, sessionId)
  }
}

const { platform, arch } = process
const abort = new AbortController()
const fixture = `<!doctype html><meta charset="utf-8"><title>Keiko CDP probe</title>
<style>
  body{min-height:200vh}input{caret-color:transparent}
  #range{width:320px}#selection{font:18px monospace;white-space:pre;user-select:text}
</style>
<h1>Keiko 浏览器探针</h1><button id="change">改变画面</button><p><input id="text"></p>
<p><input id="range" type="range" min="0" max="100" value="50" data-inputs="0"><output id="range-value">50</output></p>
<p><span id="selection">Keiko browser drag selection regression sample.</span></p>
<button id="prompt">打开网页对话框</button>
<a id="popup" href="/popup" target="_blank" rel="opener">打开新标签</a>
<canvas id="ink" width="200" height="80" style="display:block;touch-action:none"></canvas>
<script>
  const ink = document.querySelector('#ink');
  const brush = ink.getContext('2d');
  brush.lineWidth = 6;
  brush.lineCap = 'round';
  ink.onpointerdown = event => {
    ink.dataset.down = String(event.pressure);
    brush.beginPath();
    brush.moveTo(event.offsetX, event.offsetY);
  };
  ink.onpointermove = event => {
    if (!(event.buttons & 1) || event.pressure !== 0.5) return;
    brush.lineTo(event.offsetX, event.offsetY);
    brush.stroke();
  };
  ink.onpointerup = event => { ink.dataset.up = String(event.pressure); };
  const range = document.querySelector('#range');
  range.oninput = () => {
    range.dataset.inputs = String(Number(range.dataset.inputs) + 1);
    document.querySelector('#range-value').value = range.value;
  };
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
    '--disable-infobars', '--test-type=gpu',
    '--window-size=1280,800',
    ...(platform === 'linux' ? ['--disable-dev-shm-usage', '--password-store=basic'] : []),
    'about:blank',
  ], {
    cwd: root, shell: false, windowsHide: false, detached: platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  })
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

/** 按住左键逐点移动，在松开前逐次校验效果，失败或中断时也尝试释放按键。 */
async function dragPage(cdp, sessionId, start, targets, verifyMove) {
  let point = start
  try {
    await sendBrowserPageInput(cdp, sessionId, {
      kind: 'pointer', phase: 'down', button: 'left', buttons: 1, clickCount: 1, modifiers: 0, ...point,
    })
    for (const target of targets) {
      abort.signal.throwIfAborted()
      point = target
      await sendBrowserPageInput(cdp, sessionId, { kind: 'pointer', phase: 'move', buttons: 1, modifiers: 0, ...point })
      await verifyMove(point)
    }
  } finally {
    await sendBrowserPageInput(cdp, sessionId, {
      kind: 'pointer', phase: 'up', button: 'left', buttons: 0, clickCount: 1, modifiers: 0, ...point,
    })
  }
}

/** 在固定本地页断言滑块、文本选区和 Canvas 在松开前持续变化，释放后悬停不再拖动。 */
async function verifyPageDrag(cdp, sessionId) {
  const [range, text, ink] = await evaluate(cdp, sessionId, `['range', 'selection', 'ink'].map(id => {
    const { x, y, width, height } = document.getElementById(id).getBoundingClientRect();
    return { x, y, width, height };
  })`)
  const pointAt = (rect, ratio) => ({ x: rect.x + rect.width * ratio, y: rect.y + rect.height / 2 })
  const readRange = () => evaluate(cdp, sessionId, `(() => {
    const el = document.querySelector('#range');
    return { value: el.valueAsNumber, inputEvents: Number(el.dataset.inputs) };
  })()`)
  let rangeState = await readRange()
  await dragPage(cdp, sessionId, pointAt(range, 0.5), [0.6, 0.7, 0.8].map(ratio => pointAt(range, ratio)), async () => {
    rangeState = await waitFor(async () => {
      const next = await readRange()
      return next.value > rangeState.value && next.inputEvents > rangeState.inputEvents ? next : undefined
    }, '滑块未在松开前持续触发 input 并改变数值', abort.signal)
  })
  await sendBrowserPageInput(cdp, sessionId, {
    kind: 'pointer', phase: 'move', buttons: 0, modifiers: 0, ...pointAt(range, 0.2),
  })
  assert.deepEqual(await readRange(), rangeState, '松开后悬停继续改变了滑块值或 input 事件数')

  const selectionExpression = 'String(window.getSelection() ?? "")'
  let selection = ''
  await dragPage(cdp, sessionId, pointAt(text, 0.01), [0.35, 0.7].map(ratio => pointAt(text, ratio)), async () => {
    selection = await waitFor(async () => {
      const next = await evaluate(cdp, sessionId, selectionExpression)
      return next.length > selection.length ? next : undefined
    }, '文本选区未在松开前持续扩大', abort.signal)
  })
  await sendBrowserPageInput(cdp, sessionId, {
    kind: 'pointer', phase: 'move', buttons: 0, modifiers: 0, ...pointAt(text, 0.95),
  })
  assert.equal(await evaluate(cdp, sessionId, selectionExpression), selection, '松开后悬停继续改变了文本选区')
  // 画折线并逐段查验实际像素，不能只检查 CDP 是否已应答。
  const vertices = [[10, 60], [70, 20], [130, 60], [190, 20]].map(([x, y]) => ({ x: ink.x + x, y: ink.y + y }))
  await dragPage(cdp, sessionId, vertices[0], vertices.slice(1), async point => {
    await waitFor(() => evaluate(cdp, sessionId, `(() => {
      const canvas = document.querySelector('#ink');
      const pixel = canvas.getContext('2d').getImageData(${point.x - ink.x}, ${point.y - ink.y}, 1, 1);
      return canvas.dataset.down === '0.5' && !canvas.dataset.up && pixel.data[3] > 0;
    })()`), '按住移动时 Canvas 未持续落笔或鼠标压力不正确', abort.signal)
  })
  assert.equal(await evaluate(cdp, sessionId, 'document.querySelector("#ink").dataset.up'), '0', '松键后鼠标压力未归零')
  return { rangeDrag: true, rangeInputEvents: rangeState.inputEvents, textSelectionDrag: true, canvasDrag: true, dragRelease: true }
}

/** 在固定本地页验证键盘、Unicode 文本、对话框、持续拖拽和滚轮的实际效果。 */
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

  const drag = await verifyPageDrag(cdp, sessionId)
  await sendBrowserPageInput(cdp, sessionId, { kind: 'wheel', x: 100, y: 200, deltaX: 0, deltaY: 400, modifiers: 0 })
  await waitFor(() => evaluate(cdp, sessionId, 'window.scrollY > 0'), '滚轮未移动页面', abort.signal)
  return { dialogOpenedBeforeClickAck, ...drag }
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

async function probe() {
  const args = process.argv.slice(2)
  if (!['darwin', 'linux', 'win32'].includes(platform) || args.length > 1 || args[0]?.startsWith('--')) {
    throw new Error('用法：node probe-browser-cdp.mjs [Chrome 绝对路径]')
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
      await clickPage(cdp, first.sessionId, '#change')
      assert.equal(await evaluate(cdp, first.sessionId, 'document.body.dataset.clicked'), 'yes')
      const input = await verifyPageInput(cdp, first.sessionId)
      await evaluate(cdp, first.sessionId, 'localStorage.setItem("keiko-probe", "persisted")')
      const second = await openTab(cdp, `${url}/second`)
      const { targetInfos } = await cdp.send('Target.getTargets')
      assert(targetInfos.some(target => target.type === 'page' && target.targetId === second.targetId))
      await cdp.send('Target.activateTarget', { targetId: first.targetId })
      return input
    }, trackChrome)
    await withChrome(executable, root, async cdp => {
      const { sessionId } = await openTab(cdp, url)
      assert.equal(await evaluate(cdp, sessionId, 'localStorage.getItem("keiko-probe")'), 'persisted')
    }, trackChrome)
    abort.signal.throwIfAborted()
    return {
      platform, arch, os: version(), kernel: release(), ...sample, pageInput: true, persisted: true,
      exitCheck: platform === 'win32' ? 'root-process-only' : 'root-and-process-group',
    }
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
