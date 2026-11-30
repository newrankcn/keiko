import type { JsonValue, JsonSchema } from './common.js'

const encoder = new TextEncoder()
const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
const KEYWORDS = new Set(['$schema', 'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'allOf', 'anyOf', 'oneOf', 'not', 'enum', 'const', 'title', 'description', 'default'])


function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }) }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

/** 纯 JSON 的大小/深度边界在 Schema、配置、调用及存储共享，不执行隐式 toJSON。 */
export function assertJsonValue(value: unknown, maxBytes = 1024 * 1024, maxDepth = 64): asserts value is JsonValue {
  const seen = new Set<object>()
  const walk = (item: unknown, depth: number): void => {
    if (depth > maxDepth) fail('EXTENSION_PAYLOAD_TOO_LARGE', 'JSON 嵌套过深')
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return
    if (typeof item === 'number' && Number.isFinite(item)) return
    if (!Array.isArray(item) && !object(item)) fail('EXTENSION_JSON_INVALID', '仅接受纯 JSON 值')
    if (seen.has(item)) fail('EXTENSION_JSON_INVALID', 'JSON 不允许循环引用')
    seen.add(item)
    if (Reflect.ownKeys(item).some((key) => typeof key !== 'string')) fail('EXTENSION_JSON_INVALID', 'JSON 不接受符号键')
    if (Array.isArray(item)) {
      if (Object.keys(item).length !== item.length) fail('EXTENSION_JSON_INVALID', 'JSON 不接受稀疏数组或额外属性')
      for (const child of item) walk(child, depth + 1)
    } else {
      for (const key of Object.keys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!
        if (!('value' in descriptor)) fail('EXTENSION_JSON_INVALID', 'JSON 不接受访问器')
        walk(descriptor.value, depth + 1)
      }
    }
    seen.delete(item)
  }
  walk(value, 1)
  if (encoder.encode(JSON.stringify(value)).length > maxBytes) fail('EXTENSION_PAYLOAD_TOO_LARGE', 'JSON 超出大小限制')
}

/** 递归排序对象键，生成摘要和整份配置修订的规范表示。 */
export function canonicalJsonValue(value: unknown): string {
  assertJsonValue(value, Number.MAX_SAFE_INTEGER)
  const sorted = (item: JsonValue): JsonValue => Array.isArray(item) ? item.map(sorted)
    : item !== null && typeof item === 'object'
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, sorted(item[key]!)])) : item
  return JSON.stringify(sorted(value))
}

/** 冻结 Draft 7 封闭子集；未知关键字及无效关键字取值在执行代码前拒绝。 */
export function assertJsonSchema(value: unknown, requireObject = false): asserts value is JsonSchema {
  try { assertJsonValue(value, 64 * 1024, 16) } catch { fail('EXTENSION_SCHEMA_UNSUPPORTED', 'Schema 超出 JSON 大小或深度边界') }
  function invalid(): never { return fail('EXTENSION_SCHEMA_UNSUPPORTED', 'Schema 不符合 Draft 7 支持子集') }
  const walk = (schema: unknown): void => {
    if (!object(schema)) invalid()
    for (const [key, item] of Object.entries(schema)) {
      if (!KEYWORDS.has(key)) invalid()
      if (key === '$schema' && item !== 'http://json-schema.org/draft-07/schema#') invalid()
      if (key === 'type' && !TYPES.includes(item as string)) invalid()
      if (['title', 'description', 'pattern'].includes(key) && typeof item !== 'string') invalid()
      if (key === 'pattern') { try { new RegExp(item as string, 'u') } catch { invalid() } }
      if (['minItems', 'maxItems', 'minLength', 'maxLength'].includes(key) && (!Number.isSafeInteger(item) || (item as number) < 0)) invalid()
      if (['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'].includes(key) &&
          (typeof item !== 'number' || !Number.isFinite(item) || (key === 'multipleOf' && item <= 0))) invalid()
      if (key === 'uniqueItems' && typeof item !== 'boolean') invalid()
      if (key === 'required' && (!Array.isArray(item) || item.some((part) => typeof part !== 'string') || new Set(item).size !== item.length)) invalid()
      if (key === 'enum' && (!Array.isArray(item) || item.length === 0 || new Set(item.map(canonicalJsonValue)).size !== item.length)) invalid()
      if (key === 'properties') {
        if (!object(item)) invalid()
        Object.values(item).forEach(walk)
      }
      if (key === 'additionalProperties' && typeof item !== 'boolean') walk(item)
      if (['items', 'not'].includes(key)) walk(item)
      if (['allOf', 'anyOf', 'oneOf'].includes(key)) {
        if (!Array.isArray(item) || !item.length) invalid()
        item.forEach(walk)
      }
    }
  }
  walk(value)
  if (requireObject && (value as JsonSchema).type !== 'object') invalid()
}

/** 不补默认值、不转换类型、不删属性；输入输出使用同一 Schema 判定。 */
export function validateExtensionValue(schema: JsonSchema, value: JsonValue): boolean {
  return getExtensionValueError(schema, value) === undefined
}

/** 返回首个不匹配字段的 JSON 路径和规则；不回显配置值或 Schema 中的枚举、常量正文。 */
export function getExtensionValueError(schema: JsonSchema, value: JsonValue): string | undefined {
  const equal = (a: JsonValue, b: JsonValue) => canonicalJsonValue(a) === canonicalJsonValue(b)
  const propertyPath = (path: string, key: string): string => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
  const check = (s: JsonSchema, v: JsonValue, path: string): string | undefined => {
    const type = s.type
    if (type !== undefined && !(type === 'null' ? v === null : type === 'array' ? Array.isArray(v)
      : type === 'object' ? object(v) : type === 'integer' ? typeof v === 'number' && Number.isInteger(v) : typeof v === type)) {
      const actual = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
      return `${path}：应为 ${type}，实际类型为 ${actual}`
    }
    if ('const' in s && !equal(s.const!, v)) return `${path}：不符合 const 固定值约束`
    if (s.enum && !(s.enum as JsonValue[]).some((candidate) => equal(candidate, v))) return `${path}：不在 enum 允许的取值范围内`
    for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
      if (s[key]) {
        const errors = (s[key] as JsonSchema[]).map((part) => check(part, v, path))
        const count = errors.filter((error) => error === undefined).length
        if (key === 'allOf' && count !== errors.length) return errors.find((error) => error !== undefined)
        if (key === 'anyOf' && count === 0) return `${path}：不满足 anyOf 的任一分支；${errors[0]}`
        if (key === 'oneOf' && count !== 1) return `${path}：oneOf 必须且只能匹配一个分支，当前匹配 ${count} 个${count === 0 ? `；${errors[0]}` : ''}`
      }
    }
    if (s.not && check(s.not as JsonSchema, v, path) === undefined) return `${path}：命中了 not 禁止的规则`
    if (typeof v === 'number') {
      if (typeof s.minimum === 'number' && v < s.minimum) return `${path}：不得小于 ${s.minimum}（minimum）`
      if (typeof s.maximum === 'number' && v > s.maximum) return `${path}：不得大于 ${s.maximum}（maximum）`
      if (typeof s.exclusiveMinimum === 'number' && v <= s.exclusiveMinimum) return `${path}：必须大于 ${s.exclusiveMinimum}（exclusiveMinimum）`
      if (typeof s.exclusiveMaximum === 'number' && v >= s.exclusiveMaximum) return `${path}：必须小于 ${s.exclusiveMaximum}（exclusiveMaximum）`
      if (typeof s.multipleOf === 'number' && Math.abs(v / s.multipleOf - Math.round(v / s.multipleOf)) > 1e-10) return `${path}：必须是 ${s.multipleOf} 的倍数（multipleOf）`
    }
    if (typeof v === 'string') {
      const size = [...v].length
      if (typeof s.minLength === 'number' && size < s.minLength) return `${path}：长度不得少于 ${s.minLength} 个字符（minLength）`
      if (typeof s.maxLength === 'number' && size > s.maxLength) return `${path}：长度不得超过 ${s.maxLength} 个字符（maxLength）`
      if (typeof s.pattern === 'string' && !new RegExp(s.pattern, 'u').test(v)) return `${path}：不符合 pattern 格式要求`
    }
    if (Array.isArray(v)) {
      if (typeof s.minItems === 'number' && v.length < s.minItems) return `${path}：数组项数不得少于 ${s.minItems}（minItems）`
      if (typeof s.maxItems === 'number' && v.length > s.maxItems) return `${path}：数组项数不得超过 ${s.maxItems}（maxItems）`
      if (s.uniqueItems === true && new Set(v.map(canonicalJsonValue)).size !== v.length) return `${path}：数组项不得重复（uniqueItems）`
      if (s.items) {
        for (const [index, item] of v.entries()) {
          const error = check(s.items as JsonSchema, item, `${path}[${index}]`)
          if (error !== undefined) return error
        }
      }
    }
    if (object(v)) {
      const missing = (s.required as string[] | undefined)?.find((key) => !Object.hasOwn(v, key))
      if (missing !== undefined) return `${propertyPath(path, missing)}：缺少必填字段（required）`
      const props = (s.properties ?? {}) as Record<string, JsonSchema>
      for (const [key, item] of Object.entries(v)) {
        const childPath = propertyPath(path, key)
        if (!Object.hasOwn(props, key) && s.additionalProperties === false) return `${childPath}：不允许的配置字段（additionalProperties）`
        const child = Object.hasOwn(props, key) ? props[key] : object(s.additionalProperties) ? s.additionalProperties as JsonSchema : undefined
        if (child) {
          const error = check(child, item as JsonValue, childPath)
          if (error !== undefined) return error
        }
      }
    }
    return undefined
  }
  return check(schema, value, '$')
}

