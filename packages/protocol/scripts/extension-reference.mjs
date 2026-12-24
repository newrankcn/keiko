import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const entry = path.join(root, 'src/extension/index.ts')
const program = ts.createProgram([entry], { strict: true, target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, noEmit: true, skipLibCheck: true })
const checker = program.getTypeChecker(), source = program.getSourceFile(entry)
const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
const text = (value) => value.replace(/import\("[^"]+"\)\./g, '').replace(/\b(?:D|G)\./g, '')
const code = (value) => '`' + text(value).replace(/\|/g, '&#124;').replace(/`/g, '\\`').replace(/\s+/g, ' ') + '`'
const doc = (symbol) => ts.displayPartsToString(symbol.getDocumentationComment(checker)).replace(/\|/g, '&#124;').replace(/\s+/g, ' ')
const versionExport = checker.getExportsOfModule(checker.getSymbolAtLocation(source)).find((symbol) => symbol.name === 'apiVersion')
const versionSymbol = versionExport.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(versionExport) : versionExport
const version = checker.getTypeOfSymbolAtLocation(versionSymbol, source).value
const lines = ['# 声明生成参考', '', '> 由 `packages/protocol/scripts/extension-reference.mjs` 从唯一公开类型源生成；请修改源声明后重新生成。', '',
  `API 版本：\`${version}\`。包未发布，尚未运行验收。下列类型名也可能属于返回对象的嵌套声明；实际可导入名称以公开根入口为准。业务权限、取消和错误语义见相邻主题页。`, '', '## 方法签名', '', '| 方法 | TypeScript 签名 | 说明 |', '| --- | --- | --- |']
function methods(type, prefix = '') {
  for (const property of checker.getPropertiesOfType(type)) {
    const declaration = property.valueDeclaration ?? property.declarations?.[0]
    const value = checker.getTypeOfSymbolAtLocation(property, declaration ?? source)
    const signatures = value.getCallSignatures(), name = prefix + property.name
    if (signatures.length) lines.push(`| ${code(name)} | ${code(checker.signatureToString(signatures[0], source, flags))} | ${doc(property)} |`)
    else methods(value, name + '.')
  }
}
const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(source))
for (const [name, domain, namespaces] of [
  ['HostExtensionContext', 'Host', ['api', 'commands', 'tools', 'services', 'permissions', 'secrets']],
  ['ClientExtensionContext', 'Client', ['commands', 'ui', 'services', 'permissions']],
]) {
  const symbol = exports.find((item) => item.name === name)
  const context = checker.getDeclaredTypeOfSymbol(symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)
  for (const key of namespaces) {
    const property = checker.getPropertyOfType(context, key)
    methods(checker.getTypeOfSymbolAtLocation(property, property.valueDeclaration ?? source), `${domain} ctx.${key}.`)
  }
}
lines.push('', '## 公开类型与字段', '')
for (const exported of exports.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
  if (!(exported.flags & (ts.SymbolFlags.Type | ts.SymbolFlags.Alias))) continue
  const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
  if (!(symbol.flags & ts.SymbolFlags.Type) || exported.name === 'ExtensionBusinessApi') continue
  const declaration = symbol.declarations?.find((node) => ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassDeclaration(node))
  if (!declaration) continue
  const relative = path.relative(path.resolve(root, '../../docs/extensions/api'), declaration.getSourceFile().fileName).split(path.sep).join('/')
  lines.push(`### ${exported.name}`, '', `[声明来源](${relative})。${doc(symbol)}`, '')
  if (ts.isTypeAliasDeclaration(declaration)) { lines.push('```ts', `type ${exported.name}${declaration.typeParameters ? '<' + declaration.typeParameters.map((item) => item.getText()).join(', ') + '>' : ''} = ${text(declaration.type.getText())}`, '```', ''); continue }
  const type = checker.getDeclaredTypeOfSymbol(symbol)
  lines.push('| 字段 / 方法 | 类型 | 说明 |', '| --- | --- | --- |')
  for (const property of checker.getPropertiesOfType(type)) {
    const node = property.valueDeclaration ?? property.declarations?.[0] ?? declaration
    const value = checker.getTypeOfSymbolAtLocation(property, node)
    lines.push(`| ${code(property.name + (property.flags & ts.SymbolFlags.Optional ? '?' : ''))} | ${code(checker.typeToString(value, source, flags))} | ${doc(property)} |`)
  }
  lines.push('')
}
fs.writeFileSync(path.resolve(root, '../../docs/extensions/api/declarations.md'), lines.join('\n').trimEnd() + '\n')
