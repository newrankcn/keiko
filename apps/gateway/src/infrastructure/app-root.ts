import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let cachedAppRoot: string | undefined

/**
 * 向上查找当前运行的 keiko 包根目录（包含 name === "keiko" 的 package.json）。
 * 兼容开发态源码目录、npm 标准 tsc 产物及完整服务包 esbuild 打包产物，
 * 避免各模块硬编码相对 import.meta.url 的目录层级。
 */
export function resolveGatewayAppRoot(fromUrl: string = import.meta.url): string {
  if (fromUrl === import.meta.url && cachedAppRoot) return cachedAppRoot
  let current = path.dirname(fileURLToPath(fromUrl))
  for (;;) {
    const manifestPath = path.join(current, 'package.json')
    if (fs.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { name?: unknown }
        if (manifest.name === 'keiko') {
          if (fromUrl === import.meta.url) cachedAppRoot = current
          return current
        }
      } catch {
        // 忽略不可解析的中间清单，继续向上查找。
      }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  const fallback = path.resolve(path.dirname(fileURLToPath(fromUrl)), '../..')
  if (fromUrl === import.meta.url) cachedAppRoot = fallback
  return fallback
}

/** 返回 Gateway 编译产物目录（app/dist）下指定相对路径的绝对路径。 */
export function resolveGatewayDistPath(...segments: string[]): string {
  return path.join(resolveGatewayAppRoot(), 'dist', ...segments)
}

/** 返回指定数据库角色对应的 Drizzle SQL 迁移目录。 */
export function resolveGatewayDrizzleDir(role: 'global' | 'agent' | 'telemetry'): string {
  return path.join(resolveGatewayAppRoot(), 'drizzle', role)
}

/** 返回 Gateway 随附内置 Skill 目录的真实路径。 */
export function resolveGatewaySkillsDir(): string {
  return path.join(fs.realpathSync(resolveGatewayAppRoot()), 'skills')
}

/** 返回 Gateway package.json 路径。 */
export function resolveGatewayPackageJsonPath(): string {
  return path.join(resolveGatewayAppRoot(), 'package.json')
}

/**
 * 返回完整服务包根目录（app/ 的上一级目录）。
 * 在普通源码或 npm 安装下该目录不含 keiko-service.json，调用方据此按非服务包处理。
 */
export function resolveGatewayServiceBundleRoot(): string {
  return path.dirname(resolveGatewayAppRoot())
}
