import { satisfiesExtensionVersion } from './manifest-validation.js'
import type { ExtensionPackage } from './manifest.js'
import type { ExtensionDiagnostic } from './runtime.js'

/** 预检一个运行域的候选。必需依赖按提供者优先排序，可选依赖在访问时匹配当前版本。 */
export function planExtensionServices(packages: readonly ExtensionPackage[], domain: 'host' | 'client'): {
  order: string[]
  blocked: Map<string, ExtensionDiagnostic>
  dependencies: Map<string, readonly string[]>
} {
  const providers = new Map<string, { pkg: ExtensionPackage; version: string }[]>()
  const blocked = new Map<string, ExtensionDiagnostic>()
  const dependencies = new Map<string, readonly string[]>()
  const report = (id: string, code: string, message: string) => { if (!blocked.has(id)) blocked.set(id, { code, message }) }
  for (const pkg of packages) {
    for (const [id, service] of Object.entries(pkg.keiko.services?.[domain]?.provides ?? {})) {
      const entries = providers.get(id) ?? []
      entries.push({ pkg, version: service.version })
      providers.set(id, entries)
    }
  }
  for (const [id, entries] of providers) if (entries.length > 1) {
    for (const { pkg } of entries) report(pkg.name, 'EXTENSION_SERVICE_CONFLICT', `服务 ${id} 有多个提供方`)
  }
  for (const pkg of packages) {
    const required = new Set<string>()
    for (const [id, spec] of Object.entries(pkg.keiko.services?.[domain]?.requires ?? {})) {
      if (spec.optional) continue
      const matches = providers.get(id)
      const provider = matches?.length === 1 ? matches[0] : undefined
      if (!provider || !satisfiesExtensionVersion(provider.version, spec.version)) {
        report(pkg.name, 'EXTENSION_SERVICE_UNAVAILABLE', `缺少满足 ${spec.version} 的服务 ${id}`)
      } else required.add(provider.pkg.name)
    }
    dependencies.set(pkg.name, [...required].sort())
  }
  const order: string[] = [], visiting = new Set<string>(), visited = new Set<string>()
  function visit(id: string): void {
    if (visited.has(id) || blocked.has(id)) return
    if (visiting.has(id)) {
      report(id, 'EXTENSION_SERVICE_CYCLE', '必需服务存在依赖环')
      return
    }
    visiting.add(id)
    for (const dependency of dependencies.get(id) ?? []) {
      visit(dependency)
      if (blocked.has(dependency)) report(id, blocked.get(dependency)!.code, `必需服务提供方 ${dependency} 不可用`)
    }
    visiting.delete(id)
    visited.add(id)
    if (!blocked.has(id)) order.push(id)
  }
  for (const id of [...dependencies.keys()].sort()) visit(id)
  return { order, blocked, dependencies }
}
