import fs from 'node:fs'
import { resolveGatewayPackageJsonPath } from './app-root.js'

/** 读取当前程序随附的包版本，供 CLI 与 Gateway 共用；元数据不可读或缺失时返回 unknown。 */
export function readKeikoVersion(): string {
  try {
    const packageFile = resolveGatewayPackageJsonPath()
    const manifest = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version.trim()
      ? manifest.version
      : 'unknown'
  } catch {
    return 'unknown'
  }
}
