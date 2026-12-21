import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import path from 'node:path'
import type { IPty } from '@lydell/node-pty'

const requireNative = createRequire(import.meta.url)
const allowed = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'PSMODULEPATH', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA',
  'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'PUBLIC', 'ALLUSERSPROFILE', 'COMPUTERNAME',
])

/** 只传递交互式 Shell 所需的宿主环境；不向子进程复制 Gateway、模型或渠道的凭据。 */
export function terminalEnvironment(source: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(key.toUpperCase())) env[key] = value
  }
  return { ...env, PWD: cwd, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
}

/** 首次打开时才加载目标平台 PTY；Shell 和参数由宿主固定，不从工作目录搜索可执行文件。 */
export function startTerminal(cwd: string, cols: number, rows: number): IPty {
  const pty = requireNative('@lydell/node-pty') as typeof import('@lydell/node-pty')
  const windows = process.platform === 'win32'
  const env = terminalEnvironment(process.env, cwd)
  const shell = windows
    ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : process.env.SHELL || userInfo().shell || '/bin/sh'
  if (!path.isAbsolute(shell)) throw new Error('无效的默认 Shell 路径')
  if (!windows) env.SHELL = shell
  return pty.spawn(shell, windows ? ['-NoLogo'] : [], { cwd, cols, rows, env, name: 'xterm-256color', encoding: 'utf8' })
}
