import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const protocol = path.resolve(root, '../protocol/dist')
const output = path.join(root, 'dist')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const common = fs.readFileSync(path.join(protocol, 'extension/common.js'), 'utf8')
if (!common.includes(`'${manifest.version}'`)) throw new Error('API 包版本与 Protocol 的 EXTENSION_API_VERSION 不一致')
fs.rmSync(output, { recursive: true, force: true })
fs.mkdirSync(output, { recursive: true })

/** 只复制公开入口可达的声明图；发布后不依赖内部 workspace 包。 */
const copied = new Set()
function copyDeclaration(relative) {
  if (copied.has(relative)) return
  if (!relative.endsWith('.d.ts') || relative.startsWith('../')) throw new Error(`公开声明越界：${relative}`)
  copied.add(relative)
  const source = fs.readFileSync(path.join(protocol, relative), 'utf8').replace(/^\/\/# sourceMappingURL=.*$/gm, '')
  const imports = [...source.matchAll(/(?:from\s*|import\s*\()(['"])([^'"]+)\1/g)]
  for (const match of imports) {
    const specifier = match[2]
    if (!specifier.startsWith('.')) throw new Error(`公开声明引用非自包含模块：${specifier}`)
    copyDeclaration(path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier.replace(/\.js$/, '.d.ts'))))
  }
  const destination = path.join(output, 'types', relative)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.writeFileSync(destination, source)
}
copyDeclaration('extension/index.d.ts')
fs.writeFileSync(path.join(output, 'index.d.ts'), "export type * from './types/extension/index.js'\n")
