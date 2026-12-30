import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const excel = path.dirname(require.resolve('@kuramajs/excel/package.json'))
const pdfium = path.dirname(require.resolve('@hyzyla/pdfium/package.json'))
const yauzl = path.dirname(require.resolve('yauzl/package.json'))
const pend = path.dirname(createRequire(path.join(yauzl, 'package.json')).resolve('pend/package.json'))
const xmlchars = path.dirname(createRequire(require.resolve('saxes/package.json')).resolve('xmlchars/package.json'))
const builtins = ['buffer', 'events', 'fs', 'module', 'process', 'stream', 'util', 'zlib']

// 固定为无宿主 IO 的 Excel WASM 入口。全部代码和模块字节收入单文件，不授予子进程读取 node_modules 的权限。
const result = await build({
  absWorkingDir: root,
  entryPoints: ['dist/infrastructure/attachment-document-worker.js'],
  outfile: 'dist/attachment-document-worker.mjs',
  platform: 'node', target: 'node24', format: 'esm', bundle: true, minify: true, legalComments: 'inline',
  loader: { '.wasm': 'binary' }, metafile: true, write: false,
  plugins: [{ name: 'fixed-excel-wasm', setup(bundle) {
    bundle.onResolve({ filter: /^@kuramajs\/excel$/ }, () => ({ path: path.join(excel, 'pkg/web/web_index.js') }))
  } }],
  banner: { js: `import { createRequire as workerCreateRequire } from 'node:module'; const workerRequire = workerCreateRequire(import.meta.url); const require = (name) => { if (!${JSON.stringify(builtins)}.includes(name.replace(/^node:/, ''))) throw new Error('Unexpected parser dependency'); return workerRequire(name); };` },
})
const [worker] = result.outputFiles
if (!worker || result.outputFiles.length !== 1 || Object.values(result.metafile.outputs).some(({ imports }) =>
  imports.some(({ path: name, external }) => !external || !builtins.includes(name.replace(/^node:/, ''))))) {
  throw new Error('附件解析器必须是单文件产物，只引用数据解析所需的 Node 内置模块。')
}
const licenses = await Promise.all([
  ['@hyzyla/pdfium', path.join(pdfium, 'LICENSE.md')],
  ['PDFium WASM', path.join(pdfium, 'THIRD_PARTY_NOTICES.md')],
  ['@kuramajs/excel', path.join(excel, 'LICENSE')],
  ['yauzl', path.join(yauzl, 'LICENSE')],
  ['pend', path.join(pend, 'LICENSE')],
  ['xmlchars', path.join(xmlchars, 'LICENSE')],
].map(async ([name, file]) => `# ${name}\n\n${(await fs.readFile(file, 'utf8')).trim()}`))
licenses.push((await fs.readFile(new URL('./attachment-document-upstream-NOTICES.md', import.meta.url), 'utf8')).trim())
await fs.writeFile(path.join(root, 'dist/attachment-document-NOTICES.md'), licenses.join('\n\n---\n\n') + '\n')
await fs.writeFile(worker.path, worker.contents)
