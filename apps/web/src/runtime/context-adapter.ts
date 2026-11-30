import { ExtensionInstance } from '@keiko/extension-runtime/extension'
import { KeikoError, isKeikoError, type ExtensionClientCatalogEntry, type ExtensionLogger,
  type ExtensionOperationPort, type ExtensionServiceRegistry, type ExtensionUiApi } from '@keiko/protocol/extension/host'
import type { KeikoGatewayClient } from '@keiko/gateway-client'
import { createUuid } from '../ui/uuid.js'

const notSupported = (): never => { throw failure('FEATURE_UNSUPPORTED') }
const operations: ExtensionOperationPort = { invoke: notSupported, watchRun: notSupported, watchInputs: notSupported }
const logger: ExtensionLogger = {
  info: (message) => console.info('[Extension]', message),
  warn: (message) => console.warn('[Extension]', message),
  error: (message) => console.error('[Extension]', message),
}

/** 每条调用绑定当前目录公布的 Host 身份。失效时同步目录，保持提交身份与结果语义。 */
export function createClientExtension(identity: string, initial: ExtensionClientCatalogEntry,
  linkedHost: () => ExtensionClientCatalogEntry | undefined, client: KeikoGatewayClient,
  refresh: () => void, services: ExtensionServiceRegistry, ui: ExtensionUiApi): ExtensionInstance {
  const pkg = initial.package
  return new ExtensionInstance({ runtime: 'client', extension: { name: pkg.name, version: pkg.version,
    api: pkg.keiko.api, activationId: identity }, manifest: pkg.keiko, configuration: initial.configuration.values,
    approvedPermissions: [], logger, operations, services, ui,
    call: async (localId, input, options) => {
      const host = linkedHost()
      if (!host?.hostActivationId || host.resource.activationId !== initial.resource.activationId) throw failure('EXTENSION_UNAVAILABLE')
      const callId = createUuid()
      try {
        return (await client.callExtension(pkg.name, localId,
          { expectedActivationId: host.hostActivationId, callId, input }, options?.signal)).output
      } catch (cause) {
        const error = cause as { code?: string; extensionError?: unknown } | undefined
        const structured = isKeikoError(error?.extensionError) ? error.extensionError : undefined
        if (['EXTENSION_ACTIVATION_STALE', 'EXTENSION_UNAVAILABLE', 'EXTENSION_STARTING', 'EXTENSION_DRAINING'].includes(structured?.code ?? error?.code ?? '')) refresh()
        if (structured) throw new KeikoError(structured)
        const rejected = ['EXTENSION_ACTIVATION_STALE', 'EXTENSION_UNAVAILABLE', 'EXTENSION_STARTING', 'EXTENSION_DRAINING',
          'EXTENSION_METHOD_NOT_FOUND', 'EXTENSION_CALL_INPUT_INVALID', 'EXTENSION_CALL_CONFLICT'].includes(error?.code ?? '')
        throw new KeikoError({ code: error?.code ?? 'EXTENSION_CALL_FAILED', message: cause instanceof Error ? cause.message : '扩展调用未完成',
          operationId: callId, outcome: rejected ? 'not-dispatched' : 'unknown' })
      }
    },
  })
}
function failure(code: string): KeikoError { return new KeikoError({ code, message: code, outcome: 'not-dispatched' }) }
