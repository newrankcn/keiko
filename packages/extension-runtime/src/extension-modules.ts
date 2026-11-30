import * as nodeModule from 'node:module'
import { createRequire, findPackageJSON, isBuiltin, registerHooks, type ModuleHooks } from 'node:module'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { KeikoError, type ExtensionModule } from '@keiko/protocol/extension/host'

interface Binding { key: string; valid: boolean }
interface OwnedModule { binding: Binding; original: string }
const bindings = new Map<string, Binding>()
const modules = new Map<string, OwnedModule>()
const registryUrl = import.meta.url
let hooks: ModuleHooks | undefined
let resolvingCommonJs = false
let loaderCount = 0

/**
 * 模块缓存按作用域隔离，配置入口和业务激活分别取得独立的顶层状态。
 * 静态、动态 import 和 require 采用相同的归属规则。
 */
export function createExtensionModuleLoader(): {
  load(entryPath: string): Promise<ExtensionModule>
  dispose(): void
} {
  if (loaderCount >= 64) throw failure('EXTENSION_HOST_RESTART_REQUIRED')
  loaderCount++
  installHooks()
  const key = randomUUID(), binding: Binding = { key, valid: true }
  bindings.set(key, binding)
  return {
    load: async (entryPath) => {
      if (!binding.valid) throw failure('EXTENSION_ACTIVATION_STALE')
      const entry = scopedUrl(pathToFileURL(path.resolve(entryPath)).href, key, binding, 'module')
      return await import(entry) as ExtensionModule
    },
    dispose: () => {
      // Node 本身保留 ESM 缓存到宿主退出；墓碑使旧模块的后续动态导入确定失败。
      binding.valid = false
      bindings.delete(key)
    },
  }
}

/** createRequire 保留调用模块的激活归属，实际文件寻址仍由同一 resolve hook 完成。 */
export function extensionCreateRequire(key: string, filename: string | URL): NodeJS.Require {
  const binding = bindings.get(key)
  if (!binding?.valid) throw failure('EXTENSION_ACTIVATION_STALE')
  const input = filename instanceof URL ? filename : filename.startsWith('file:') ? new URL(filename) : pathToFileURL(filename)
  if (input.protocol !== 'file:') throw failure('FEATURE_UNSUPPORTED')
  // createRequire 会去掉查询键；为它提供独立虚拟文件名，避免恢复成全局真实路径归属。
  const scoped = scopedUrl(input.href, key, binding, 'commonjs')
  return createRequire(scoped)
}

function installHooks(): void {
  hooks ??= registerHooks({
    resolve(specifier, context, nextResolve) {
      if (resolvingCommonJs) return nextResolve(specifier, context)
      const owner = context.parentURL ? modules.get(context.parentURL) : undefined
      // createRequire 虚拟模块须访问原注册表。
      if (specifier === registryUrl && context.parentURL?.startsWith('keiko-extension-module:')) return nextResolve(specifier, context)
      if (!owner) return nextResolve(specifier, context)
      if (!owner.binding.valid) throw failure('EXTENSION_ACTIVATION_STALE')
      const key = owner.binding.key
      if (specifier === '@keiko/extension-api' || specifier.startsWith('@keiko/extension-api/')) {
        throw new KeikoError({ code: 'EXTENSION_MODULE_INVALID', message: '请用 import type 引用 @keiko/extension-api，并通过 activate(ctx) 获取运行能力', outcome: 'not-dispatched' })
      }
      if (['node:module', 'module'].includes(specifier) && !context.parentURL?.startsWith('keiko-extension-module:')) {
        const url = `keiko-extension-module:${key}`
        modules.set(url, { binding: owner.binding, original: url })
        return { url, format: 'module', shortCircuit: true }
      }
      if (isBuiltin(specifier)) return nextResolve(specifier, context)
      let resolved
      if (context.conditions.includes('require')) {
        // CJS 默认解析器捕获 parent 对象，不能只替换 context.parentURL；先按原文件寻址。
        resolvingCommonJs = true
        let filename: string
        try { filename = createRequire(owner.original).resolve(specifier) }
        finally { resolvingCommonJs = false }
        resolved = nextResolve(pathToFileURL(filename).href, { ...context, parentURL: owner.original })
      } else resolved = nextResolve(specifier, { ...context, parentURL: owner.original })
      if (!resolved.url.startsWith('file:')) throw failure('FEATURE_UNSUPPORTED')
      // 原生 addon 按真实路径交由 Node 装载，JS 依赖保留各作用域的模块身份。
      if (new URL(resolved.url).pathname.endsWith('.node')) return resolved
      return { ...resolved, url: scopedUrl(resolved.url, key, owner.binding, resolved.format ?? moduleFormat(resolved.url)), shortCircuit: true }
    },
    load(url, context, nextLoad) {
      const owner = modules.get(url)
      if (!owner) return nextLoad(url, context)
      if (!owner.binding.valid) throw failure('EXTENSION_ACTIVATION_STALE')
      if (url.startsWith('keiko-extension-module:')) {
        return { format: 'module', shortCircuit: true, source:
          `import module from 'node:module';\nimport { extensionCreateRequire } from ${JSON.stringify(registryUrl)};\n` +
          `const createRequire = (filename) => extensionCreateRequire(${JSON.stringify(owner.binding.key)}, filename);\n` +
          `export { createRequire }; export default new Proxy(module, { get: (target, property) => property === 'createRequire' ? createRequire : Reflect.get(target, property) });\n` +
          Object.keys(nodeModule).filter((name) => !['createRequire', 'default'].includes(name) && /^[a-zA-Z_$][\w$]*$/.test(name))
            .map((name) => `export const ${name} = module[${JSON.stringify(name)}];`).join('\n') }
      }
      const loaded = nextLoad(owner.original, context)
      if (loaded.format === 'commonjs') {
        const filename = fileURLToPath(owner.original), directory = path.dirname(filename)
        // 私有 CJS URL 用于缓存，文件路径语义仍保留真实路径。
        return { ...loaded, shortCircuit: true, source:
          `__filename=${JSON.stringify(filename)};__dirname=${JSON.stringify(directory)};\n` +
          sourceText(loaded.source).replace(/^#![^\n]*(?:\n|$)/, '') }
      }
      return { ...loaded, shortCircuit: true }
    },
  })
}

function scopedUrl(original: string, key: string, binding: Binding, format?: string | null): string {
  const value = new URL(original)
  value.searchParams.delete('keiko-extension')
  const clean = value.href
  const url = format === 'commonjs' || format === 'json'
    ? pathToFileURL(path.join(path.parse(fileURLToPath(clean)).root, '.keiko-extension-modules', key, `${Buffer.from(clean).toString('base64url')}.${format === 'json' ? 'json' : 'cjs'}`)).href
    : (() => { value.searchParams.set('keiko-extension', key); return value.href })()
  const previous = modules.get(url)
  if (previous && previous.binding !== binding) throw failure('EXTENSION_ACTIVATION_STALE')
  modules.set(url, { binding, original: clean })
  return url
}
function moduleFormat(url: string): string | undefined {
  const extension = path.extname(new URL(url).pathname)
  if (extension === '.cjs') return 'commonjs'
  if (extension === '.mjs') return 'module'
  if (extension !== '.js') return undefined
  const packageJson = findPackageJSON(url)
  return packageJson && JSON.parse(readFileSync(packageJson, 'utf8')).type === 'module' ? 'module' : 'commonjs'
}
function sourceText(source: string | ArrayBuffer | ArrayBufferView | null | undefined): string {
  if (typeof source === 'string') return source
  if (!source) return ''
  return ArrayBuffer.isView(source) ? Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('utf8') : Buffer.from(source).toString('utf8')
}
function failure(code: string): KeikoError { return new KeikoError({ code, message: code, outcome: 'not-dispatched' }) }
