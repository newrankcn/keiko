import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const entry = path.join(root, 'src/extension/business.ts')
const program = ts.createProgram([entry], { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext, skipLibCheck: true, noEmit: true })
const checker = program.getTypeChecker()
const source = program.getSourceFile(entry)
const declaration = source.statements.find((node) => ts.isInterfaceDeclaration(node) && node.name.text === 'ExtensionBusinessApi')
const definitions = {}, cache = new Map(), operations = {}

/** 固定长度元组只允许对应数量的项；Draft-07 不接受 items: []，空元组改用 false。 */
function tupleSchema(items) {
  return { type: 'array', items: items.length ? items : false, minItems: items.length, maxItems: items.length }
}

/** 从 Protocol 唯一类型源派生 JSON Schema；对象默认封闭，保留原索引签名。 */
function schema(type) {
  const flags = type.flags
  if (flags & ts.TypeFlags.Any) throw new Error('公开业务契约不能包含未解析的 any 类型')
  if (flags & ts.TypeFlags.Unknown) return {}
  if (flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null)) return { type: 'null' }
  if (flags & ts.TypeFlags.Never) return false
  if (flags & ts.TypeFlags.StringLiteral) return { const: type.value, type: 'string' }
  if (flags & ts.TypeFlags.NumberLiteral) return { const: type.value, type: 'number' }
  if (flags & ts.TypeFlags.BooleanLiteral) return { const: type.intrinsicName === 'true', type: 'boolean' }
  if (flags & ts.TypeFlags.String) return { type: 'string' }
  if (flags & ts.TypeFlags.Number) return { type: 'number' }
  if (flags & ts.TypeFlags.Boolean) return { type: 'boolean' }
  if (type.isIntersection() && checker.isTypeAssignableTo(type, checker.getStringType())) return { type: 'string' }
  if (type.getSymbol()?.name === 'Uint8Array') return { type: 'string', contentEncoding: 'base64' }
  if (cache.has(type)) return { $ref: `#/definitions/${cache.get(type)}` }
  const name = `T${cache.size}`
  cache.set(type, name)
  definitions[name] = {}
  const reference = { $ref: `#/definitions/${name}` }
  if (checker.isTupleType(type)) {
    const items = checker.getTypeArguments(type).map(schema)
    definitions[name] = tupleSchema(items)
    return reference
  }
  if (type.isUnion()) {
    const alternatives = type.types.filter((part) => !(part.flags & ts.TypeFlags.Undefined)).map(schema)
    definitions[name] = alternatives.length === 1 ? alternatives[0] : { anyOf: alternatives }
    return reference
  }
  if (checker.isArrayType(type) || type.getSymbol()?.name === 'ReadonlyArray') {
    definitions[name] = { type: 'array', items: schema(checker.getIndexTypeOfType(type, ts.IndexKind.Number)) }
    return reference
  }
  const properties = {}, required = []
  for (const property of checker.getPropertiesOfType(type)) {
    const value = checker.getTypeOfSymbolAtLocation(property, property.valueDeclaration ?? property.declarations?.[0] ?? declaration)
    if (value.getCallSignatures().length) throw new Error(`运行时对象进入公开 JSON 契约：${property.name}`)
    properties[property.name] = schema(value)
    if (!(property.flags & ts.SymbolFlags.Optional)) required.push(property.name)
  }
  const index = checker.getIndexTypeOfType(type, ts.IndexKind.String)
  definitions[name] = { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: index ? schema(index) : false }
  return { $ref: `#/definitions/${name}` }
}

function collect(type, prefix = '') {
  for (const property of checker.getPropertiesOfType(type)) {
    const value = checker.getTypeOfSymbolAtLocation(property, property.valueDeclaration ?? declaration)
    const name = prefix + property.name, signature = value.getCallSignatures()[0]
    if (!signature) { collect(value, `${name}.`); continue }
    if (property.name === 'watch') continue
    const parameters = signature.getParameters().slice(0, -1)
    const items = parameters.map((parameter) => schema(checker.getTypeOfSymbolAtLocation(parameter, parameter.valueDeclaration)))
    const result = schema(checker.getAwaitedType(signature.getReturnType()))
    operations[name] = { input: tupleSchema(items), output: result }
  }
}
collect(checker.getTypeAtLocation(declaration))
const entries = (values) => Object.entries(values).map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(',\n')
const text = '/** 由 scripts/extension-schemas.mjs 从 Protocol 类型生成，请修改源类型后重新生成。 */\n' +
  `export const EXTENSION_OPERATION_SCHEMAS = {\n  definitions: {\n${entries(definitions)}\n  },\n  operations: {\n${entries(operations)}\n  }\n} as const\n`
fs.writeFileSync(path.join(root, 'src/extension/operation-schemas.ts'), text)
