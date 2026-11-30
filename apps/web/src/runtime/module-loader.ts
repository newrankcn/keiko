import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as JSX from 'react/jsx-runtime'
import { resolveExtensionEntry, type ExtensionClientCatalogEntry, type ExtensionModule } from '@keiko/protocol/extension/host'

const registryKey = Symbol.for('keiko.extension.client.modules')
const bindings = new Map<string, Readonly<Record<string, unknown>>>()
Object.defineProperty(globalThis, registryKey, { value: bindings, configurable: false })

/** 资源只从当前认证连接解析，逐次激活使用独立路径以隔离模块缓存。 */
export function clientModuleAddress(entry: ExtensionClientCatalogEntry, baseUrl: string, instanceId: string): { root: string; url: string } {
  const { resource, package: pkg } = entry
  const base = new URL(baseUrl || '/', window.location.href)
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const { digest } = resource.artifact
  const prefix = `v1/extension-assets/${encodeURIComponent(pkg.name)}/${digest}/${resource.activationId}/`
  const relative = resolveExtensionEntry(pkg, 'client')?.slice(2)
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash ||
    !/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{32}$/.test(resource.activationId) ||
    resource.access !== 'public-static-v1' || resource.extensionId !== pkg.name || resource.resourceBasePath !== prefix ||
    !relative || resource.entryPath !== `node_modules/${pkg.name}/${relative}` || !resource.publicFiles.includes(resource.entryPath)) {
    throw new Error('EXTENSION_CLIENT_INCOMPATIBLE')
  }
  const root = new URL(`${prefix.slice(0, -1)}-${instanceId}/`, base)
  const url = new URL(resource.entryPath, root)
  if (url.origin !== base.origin || !url.pathname.startsWith(root.pathname)) throw new Error('EXTENSION_CLIENT_CONTEXT_REQUIRED')
  return { root: root.href, url: url.href }
}

/** import-map 的 React 映射指向宿主已加载的同一对象，插件不另行创建 React 运行时。 */
export function bindClientModule(root: string, id: string): { dispose(): void } {
  if (!HTMLScriptElement.supports?.('importmap')) throw new Error('当前浏览器不支持扩展模块映射')
  const mappings: Record<string, string> = {}
  const modules = { react: React, 'react-dom': ReactDOM, 'react/jsx-runtime': JSX }
  for (const [specifier, exports] of Object.entries(modules)) {
    const key = `${id}:${specifier}`
    bindings.set(key, exports as unknown as Record<string, unknown>)
    const body = `const exports = globalThis[Symbol.for('keiko.extension.client.modules')].get(${JSON.stringify(key)});\n` +
      Object.keys(exports).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name) && name !== 'default')
        .map((name) => `export const ${name} = exports[${JSON.stringify(name)}];`).join('\n') +
      '\nexport default exports.default ?? exports;'
    mappings[specifier] = URL.createObjectURL(new Blob([body], { type: 'text/javascript' }))
  }
  const map = document.createElement('script')
  map.type = 'importmap'
  map.textContent = JSON.stringify({ scopes: { [root]: mappings } })
  document.head.append(map)
  return { dispose: () => {
    map.remove()
    for (const [specifier, url] of Object.entries(mappings)) { bindings.delete(`${id}:${specifier}`); URL.revokeObjectURL(url) }
  } }
}

/** 保留浏览器原生 ESM 加载及缓存语义。 */
export async function importClientModule(url: string): Promise<ExtensionModule> { return import(/* @vite-ignore */ url) }
