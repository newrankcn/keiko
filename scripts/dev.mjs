import { spawn } from 'node:child_process'
import path from 'node:path'
import {
  GATEWAY_TOKEN_FILE_NAME,
  GatewayCredentialStore,
  expandTilde,
  resolveStoragePaths,
} from '../apps/gateway/dist/infrastructure/index.js'

const environment = 'development'
const paths = resolveStoragePaths({ env: environment })
const configuredTokenFile = process.env.KEIKO_GATEWAY_TOKEN_FILE?.trim()
const tokenFile = path.resolve(
  expandTilde(
    configuredTokenFile || path.join(paths.configPath, GATEWAY_TOKEN_FILE_NAME),
  ),
)
const credentials = new GatewayCredentialStore(tokenFile)
const token =
  process.env.KEIKO_GATEWAY_TOKEN?.trim() ||
  credentials.read() ||
  credentials.ensure()

const childEnvironment = {
  ...process.env,
  KEIKO_ENV: environment,
  KEIKO_GATEWAY_TOKEN: token,
  KEIKO_GATEWAY_TOKEN_FILE: tokenFile,
  VITE_KEIKO_GATEWAY_TOKEN: token,
}
const packageManagerArguments = [
  '--parallel',
  '--stream',
  '--filter',
  'keiko',
  '--filter',
  '@keiko/web',
  'run',
  'dev',
]
let packageManager = process.env.npm_execpath || 'pnpm'
let spawnArguments = packageManagerArguments

// 复用 pnpm 提供的入口：JS 入口由 Node 执行，独立可执行文件直接启动。
if (/\.(?:cjs|mjs|js)$/i.test(packageManager)) {
  spawnArguments = [packageManager, ...packageManagerArguments]
  packageManager = process.execPath
} else if (process.platform === 'win32' && !/\.exe$/i.test(packageManager)) {
  // Windows 的 .cmd/.bat 不能直接 spawn；兜底命令仅包含上述固定参数。
  packageManager = process.env.ComSpec || 'cmd.exe'
  spawnArguments = ['/d', '/s', '/c', `pnpm ${packageManagerArguments.join(' ')}`]
}

const child = spawn(packageManager, spawnArguments, {
  cwd: process.cwd(),
  env: childEnvironment,
  stdio: 'inherit',
})

const forwardSignal = (signal) => child.kill(signal)
const handleSigint = () => forwardSignal('SIGINT')
const handleSigterm = () => forwardSignal('SIGTERM')
process.once('SIGINT', handleSigint)
process.once('SIGTERM', handleSigterm)

child.once('error', (error) => {
  console.error(`Failed to start development processes: ${error.message}`)
  process.exitCode = 1
})

child.once('exit', (code) => {
  process.removeListener('SIGINT', handleSigint)
  process.removeListener('SIGTERM', handleSigterm)
  process.exitCode = code ?? 1
})
