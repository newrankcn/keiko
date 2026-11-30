import fs from 'node:fs'
import path from 'node:path'
import {
  createEditToolDefinition,
  generateDiffString,
  generateUnifiedPatch,
  withFileMutationQueue,
  type EditToolOptions,
} from '@earendil-works/pi-coding-agent'
import { applyUniqueEdits, normalizeEditLines } from './edit-text.js'

/** 复用 Pi 公开的参数预处理、提示元数据、diff 和文件队列；匹配增强由宿主维护，不修改依赖内部代码。 */
export function createLocalEditDefinition(cwd: string, options?: EditToolOptions): ReturnType<typeof createEditToolDefinition> {
  const definition = createEditToolDefinition(cwd)
  const operations = options?.operations ?? {
    access: (file: string) => fs.promises.access(file, fs.constants.R_OK | fs.constants.W_OK),
    readFile: (file: string) => fs.promises.readFile(file),
    writeFile: (file: string, content: string) => fs.promises.writeFile(file, content, 'utf8'),
  }
  return {
    ...definition,
    execute: async (_toolCallId, input, signal, _onUpdate, context) => {
      if (!Array.isArray(input.edits) || input.edits.length === 0) {
        throw new Error('Edit tool input is invalid. edits must contain at least one replacement.')
      }
      const absolute = path.resolve(context?.cwd ?? cwd, input.path)
      return withFileMutationQueue(absolute, async () => {
        // 取消只在 IO 完成后检查；写入期间不能提前释放同文件队列。
        signal?.throwIfAborted()
        await operations.access(absolute)
        signal?.throwIfAborted()
        const raw = (await operations.readFile(absolute)).toString('utf8')
        signal?.throwIfAborted()
        const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
        const content = bom ? raw.slice(1) : raw
        const crlf = content.indexOf('\r\n')
        const useCRLF = crlf !== -1 && crlf < content.indexOf('\n')
        const base = normalizeEditLines(content)
        const updated = applyUniqueEdits(base, input.edits, input.path)
        signal?.throwIfAborted()
        await operations.writeFile(absolute, bom + (useCRLF ? updated.replace(/\n/g, '\r\n') : updated))
        signal?.throwIfAborted()
        const diff = generateDiffString(base, updated)
        return {
          content: [{ type: 'text', text: `Successfully replaced ${input.edits.length} block(s) in ${input.path}.` }],
          details: { diff: diff.diff, patch: generateUnifiedPatch(input.path, base, updated), firstChangedLine: diff.firstChangedLine },
        }
      })
    },
  }
}
