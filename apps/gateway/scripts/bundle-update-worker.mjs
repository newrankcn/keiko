import fs from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// 受管更新和卸载仅复制这份 JS 与随附运行时。构建时拒绝任何需要同目录依赖的输出。
const directory = fileURLToPath(new URL('../', import.meta.url))
const result = await build({
  absWorkingDir: directory,
  entryPoints: ['dist/update-worker.js'],
  outfile: 'dist/update-worker.mjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: { js: "import { createRequire as workerCreateRequire, isBuiltin as workerIsBuiltin } from 'node:module'; const requireWorkerBuiltin = workerCreateRequire(import.meta.url); const require = (name) => { if (!workerIsBuiltin(name)) throw new Error('Unexpected worker dependency: ' + name); return requireWorkerBuiltin(name); };" },
  legalComments: 'inline',
  metafile: true,
  write: false,
})
if (result.outputFiles.length !== 1 || Object.values(result.metafile.outputs).some((output) => output.imports.some((entry) => !entry.external || !isBuiltin(entry.path)))) {
  throw new Error('独立更新协调器只能生成单个文件，并且仅引用 Node 内置模块。')
}
const [worker] = result.outputFiles
await fs.writeFile(worker.path, worker.contents)
