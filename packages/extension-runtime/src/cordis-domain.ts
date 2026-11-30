import { Context, type Fiber } from 'cordis'
import { KeikoError, satisfiesExtensionVersion, type ExtensionServiceRegistry, type ExtensionDomainServicesDeclaration } from '@keiko/protocol/extension/host'

const serviceKey = (id: string) => `keiko.extension.service.${id}`

/** 单个运行域拥有一个 Cordis 根。业务清理由外部实例资源作用域显式等待。 */
export class ExtensionCordisDomain {
  private readonly context = new Context()
  private readonly versions = new Map<string, string>()

  /** 创建实例需要的声明门面。只有 fiber 真正激活后才允许访问服务。 */
  scope(id: string, declaration: ExtensionDomainServicesDeclaration = {}) {
    let context: Context | undefined
    let fiber: (Fiber & PromiseLike<Fiber>) | undefined
    let disposed = false, registering = false
    let disposal: Promise<void> | undefined
    const provided = new Set<string>()
    const get = <T>(serviceId: string): T | undefined => {
      if (!context || disposed) throw failure('EXTENSION_ACTIVATION_STALE')
      const spec = Object.hasOwn(declaration.requires ?? {}, serviceId) ? declaration.requires?.[serviceId] : undefined
      if (!spec) throw failure('EXTENSION_SERVICE_UNDECLARED')
      const version = this.versions.get(serviceId)
      if (version && satisfiesExtensionVersion(version, spec.version)) return context.get(serviceKey(serviceId)) as T | undefined
      return undefined
    }
    const services: ExtensionServiceRegistry = Object.freeze({
      get,
      require: <T>(serviceId: string): T => {
        const service = get<T>(serviceId)
        if (service === undefined) throw failure('EXTENSION_SERVICE_UNAVAILABLE')
        return service
      },
      provide: (serviceId: string, service: unknown) => {
        const spec = Object.hasOwn(declaration.provides ?? {}, serviceId) ? declaration.provides?.[serviceId] : undefined
        if (!context || disposed || !registering || !spec || service === undefined || service === null || this.versions.has(serviceId)) {
          throw failure('EXTENSION_SERVICE_REGISTRATION_INVALID')
        }
        context.provide(serviceKey(serviceId), service)
        this.versions.set(serviceId, spec.version)
        provided.add(serviceId)
      },
    })
    return {
      services,
      activate: async (apply: () => void | Promise<void>, config?: unknown) => {
        if (fiber || disposed) throw failure('EXTENSION_ACTIVATION_STALE')
        const required = Object.entries(declaration.requires ?? {}).filter(([, spec]) => !spec.optional)
        for (const [key, spec] of required) {
          const version = this.versions.get(key)
          if (!version || !satisfiesExtensionVersion(version, spec.version) || this.context.get(serviceKey(key)) === undefined) throw failure('EXTENSION_SERVICE_UNAVAILABLE')
        }
        fiber = this.context.registry.use({ name: id, inject: required.map(([key]) => serviceKey(key)),
          apply: async (ctx: Context) => {
            if (disposed) throw failure('EXTENSION_ACTIVATION_STALE')
            context = ctx
            registering = true
            try {
              await apply()
              if (disposed) throw failure('EXTENSION_ACTIVATION_STALE')
              for (const key of Object.keys(declaration.provides ?? {})) if (!provided.has(key)) throw failure('EXTENSION_SERVICE_REGISTRATION_INVALID')
            } finally { registering = false }
          } }, config)
        await fiber
        if (!context || disposed) throw failure('EXTENSION_ACTIVATION_STALE')
      },
      dispose: () => {
        disposed = true
        return disposal ??= Promise.resolve().then(async () => {
          try { await fiber?.dispose() }
          finally { for (const key of provided) this.versions.delete(key); provided.clear() }
        })
      },
    }
  }
}
function failure(code: string): KeikoError { return new KeikoError({ code, message: code, outcome: 'not-dispatched' }) }
