import { Ajv } from 'ajv'
import { EXTENSION_OPERATION_SCHEMAS } from './operation-schemas.js'
import { KeikoError } from './common.js'
import type { ExtensionOperationId, ExtensionOperationResult } from './host.js'

const validators = new Map<string, import('ajv').ValidateFunction>()
let compiler: import('ajv').Ajv | undefined

/** 在私有传输边界验证实际参数和结果，Schema 由领域类型唯一源码派生。 */
export function validateExtensionOperation(operation: ExtensionOperationId, direction: 'input' | 'output', value: unknown): void {
  const key = `${operation}:${direction}`
  let validate = validators.get(key)
  if (!validate) {
    compiler ??= new Ajv({ strict: false, allErrors: false, validateFormats: false, allowUnionTypes: true })
    const shape = EXTENSION_OPERATION_SCHEMAS.operations[operation][direction]
    validate = compiler.compile({ ...shape, definitions: EXTENSION_OPERATION_SCHEMAS.definitions })
    validators.set(key, validate)
  }
  if (!validate(value)) throw new KeikoError({ code: direction === 'input' ? 'INVALID_ARGUMENTS' : 'EXTENSION_RESULT_INVALID',
    message: direction === 'input' ? '操作参数不符合公开类型' : '操作结果不符合公开类型', outcome: direction === 'input' ? 'not-dispatched' : 'known' })
}

/** 只有通过实际结果 Schema 的值才进入类型化业务出口，不以断言代替验证。 */
export function readExtensionResult<K extends ExtensionOperationId>(operation: K, value: unknown): ExtensionOperationResult<K> {
  validateExtensionOperation(operation, 'output', value)
  return value as ExtensionOperationResult<K>
}
