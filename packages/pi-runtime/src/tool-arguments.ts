import { compile, type CoercingValidator, type ValidationError } from '@earendil-works/pi-schema'
import { formats } from '@earendil-works/pi-schema/formats'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

/** 一次执行内固定的 Pi 参数声明；预处理仅在新调用登记前使用。 */
export type ToolArgumentDefinition = Pick<ToolDefinition<any, any>, 'parameters' | 'prepareArguments'>

const validators = new WeakMap<object, CoercingValidator>()
const MAX_ERRORS = 8
const MAX_PATH_LENGTH = 160
const MAX_MESSAGE_LENGTH = 240

/** 编译工具 Schema；未知类型、损坏声明和未解析引用不能进入 MCP 目录。 */
export function assertToolSchemaSupported(schema: Record<string, unknown>): void {
  getValidator(schema)
}

/** 复用 Pi 的预处理顺序与 JSON Schema 转换；不修改模型原始参数，失败不包含完整入参。 */
export function prepareToolArguments(definition: ToolArgumentDefinition, input: unknown): unknown {
  let prepared: unknown
  try {
    const copy: unknown = structuredClone(input)
    prepared = definition.prepareArguments ? definition.prepareArguments(copy) : copy
  } catch {
    throw invalidArguments('Tool parameter preprocessing failed')
  }
  const parsed = getArgumentValidator(definition.parameters).parse(prepared)
  if (!parsed.ok) throw invalidArguments(formatErrors(parsed.errors))
  return parsed.value
}

/** 严格检查已经登记的执行参数；不转换类型、不填充默认值，也不改变审批身份。 */
export function assertToolArgumentsValid(schema: Record<string, unknown>, input: unknown): void {
  const validated = getArgumentValidator(schema).validate(input)
  if (!validated.ok) throw invalidArguments(formatErrors(validated.errors))
}

/** 仅返回受控校验错误；第三方预处理或编译异常不向结果与诊断复制参数正文。 */
export function toolArgumentErrorMessage(error: unknown): string {
  return error instanceof Error && (error as { code?: string }).code === 'TOOL_ARGUMENT_INVALID'
    ? error.message
    : 'TOOL_ARGUMENT_INVALID: Tool arguments cannot be validated against the schema'
}

function getArgumentValidator(schema: Record<string, unknown>): CoercingValidator {
  try { return getValidator(schema) }
  catch { throw invalidArguments('Tool schema cannot be compiled') }
}

/** 同一个不可变 Schema 复用编译结果；parse 与 validate 分别用于准备和登记后的严格检查。 */
function getValidator(schema: Record<string, unknown>): CoercingValidator {
  const cached = validators.get(schema)
  if (cached) return cached
  assertJsonSchemaTypes(schema)
  // Pi 使用相同的 formats 与 coerce；宿主准入仍拒绝悬空引用，不降级为调用时局部拒绝。
  const validator = compile(schema, { formats, coerce: true })
  validators.set(schema, validator)
  return validator
}

/** 有界输出 JSON Pointer 与失败规则；保留转义后的路径，避免点号键及控制字符产生歧义。 */
function formatErrors(errors: readonly ValidationError[]): string {
  const lines = errors.slice(0, MAX_ERRORS).map((error) => {
    const path = JSON.stringify((error.path || '/').slice(0, MAX_PATH_LENGTH))
    const message = error.message.replace(/[\r\n\t]/g, ' ').slice(0, MAX_MESSAGE_LENGTH)
    return `- ${path} (${error.keyword}): ${message}`
  })
  if (errors.length > MAX_ERRORS) lines.push(`- ${errors.length - MAX_ERRORS} more validation errors`)
  return `Tool arguments do not match the schema:\n${lines.join('\n')}`
}

function invalidArguments(message: string): Error & { code: string } {
  return Object.assign(new Error(`TOOL_ARGUMENT_INVALID: ${message}`), { code: 'TOOL_ARGUMENT_INVALID' })
}

const JSON_SCHEMA_TYPES = new Set(['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'])
const DIRECT_SCHEMA_KEYS = [
  'additionalItems', 'additionalProperties', 'contains', 'else', 'if', 'items', 'not',
  'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties',
] as const
const SCHEMA_ARRAY_KEYS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const
const SCHEMA_MAP_KEYS = ['$defs', 'definitions', 'dependentSchemas', 'patternProperties', 'properties'] as const

/** 沿用 MCP 准入的递归类型检查，避免未知声明被当作无约束 Schema 接受。 */
function assertJsonSchemaTypes(schema: unknown): void {
  if (typeof schema === 'boolean') return
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('Tool schema must be an object or boolean')
  }
  const object = schema as Record<string, unknown>
  if (object.type !== undefined) {
    const types = Array.isArray(object.type) ? object.type : [object.type]
    if (types.length === 0 || types.some((type) => typeof type !== 'string' || !JSON_SCHEMA_TYPES.has(type))) {
      throw new Error('Tool schema contains an unsupported type')
    }
  }
  for (const key of DIRECT_SCHEMA_KEYS) {
    if (object[key] !== undefined) assertJsonSchemaTypes(object[key])
  }
  for (const key of SCHEMA_ARRAY_KEYS) {
    const children = object[key]
    if (Array.isArray(children)) children.forEach(assertJsonSchemaTypes)
  }
  for (const key of SCHEMA_MAP_KEYS) {
    const children = object[key]
    if (!children || typeof children !== 'object' || Array.isArray(children)) continue
    Object.values(children).forEach(assertJsonSchemaTypes)
  }
}
