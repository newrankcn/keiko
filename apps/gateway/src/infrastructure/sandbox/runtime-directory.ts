import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { SANDBOX_PYTHON_WORKER_SOURCE } from './python-worker-script.js'

/** 只处理服务账号自己的真实目录；仅修复旧版递归创建留下的 0500 父目录。 */
function ensurePrivateDirectory(directory: string, mode: 0o700 | 0o500): void {
  try { fs.mkdirSync(directory, { mode }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isDirectory() || stat.uid !== process.geteuid?.()) throw new Error('invalid owner')
    const actual = stat.mode & 0o7777
    if (mode === 0o700 && actual === 0o500) fs.fchmodSync(fd, mode)
    else if (actual !== mode) throw new Error('invalid permissions')
  } finally { fs.closeSync(fd) }
}

/** 不原地改写旧文件，避免修改链接目标或让并发读取者看到半份脚本。 */
function ensureWorkerScript(script: string): void {
  const existing = fs.lstatSync(script, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isFile() || existing.uid !== process.geteuid?.() || existing.nlink !== 1) throw new Error('invalid worker')
    if ((existing.mode & 0o7777) === 0o444 && existing.size === Buffer.byteLength(SANDBOX_PYTHON_WORKER_SOURCE) &&
        fs.readFileSync(script, 'utf8') === SANDBOX_PYTHON_WORKER_SOURCE) return
  }
  const temporary = `${script}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, SANDBOX_PYTHON_WORKER_SOURCE)
      fs.fchmodSync(fd, 0o444)
    } finally { fs.closeSync(fd) }
    fs.renameSync(temporary, script)
  } finally { fs.rmSync(temporary, { force: true }) }
}

/** 自检和实际执行共用初始化；空目录绝不携带业务文件，失败不向客户端透出宿主路径。 */
export function prepareSandboxRuntime(runtimeRoot: string) {
  try {
    if (!fs.lstatSync(runtimeRoot).isDirectory()) throw new Error('invalid runtime root')
    const directory = path.join(runtimeRoot, 'sandbox')
    const emptyCwd = path.join(directory, 'empty-cwd')
    const workerScript = path.join(directory, 'worker.py')
    ensurePrivateDirectory(directory, 0o700)
    ensurePrivateDirectory(emptyCwd, 0o500)
    if (fs.readdirSync(emptyCwd).length) throw new Error('unexpected working directory contents')
    ensureWorkerScript(workerScript)
    return { emptyCwd, workerScript }
  } catch (error) {
    throw Object.assign(new Error('无法准备沙盒工作目录，请检查运行账号的目录权限和可用空间后重新自检。'), {
      code: 'SANDBOX_UNAVAILABLE', systemCode: (error as NodeJS.ErrnoException).code,
    })
  }
}
