import fs from 'node:fs'
import {
  createWriteToolDefinition,
  generateUnifiedPatch,
  type AgentToolResult,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { ToolFileChange } from '@keiko/protocol'
import { createLocalEditDefinition } from './edit-tool.js'

const MAX_SNAPSHOT_BYTES = 1_048_576
const MAX_PATCH_BYTES = 65_536

// 展示元数据只随 Keiko 文本投影持久化，不混入 Pi 的模型工具内容。
const changes = new WeakMap<object, ToolFileChange | null>()

/** 授权后通过文件操作钩子捕获差异；编辑与写入共用 Pi 公开的同文件串行队列。 */
export async function executeTrackedFileTool(
  name: 'edit' | 'write',
  cwd: string,
  execute: (definition: ToolDefinition<any, any>) => Promise<AgentToolResult<any>>,
): Promise<AgentToolResult<any>> {
  let before: string | null | undefined
  let fileChange: ToolFileChange | undefined
  const writeFile = async (absolutePath: string, content: string) => {
    if (name === 'write') before = await readSnapshot(absolutePath)
    await fs.promises.writeFile(absolutePath, content, 'utf8')
    // 此处仍持有 Pi 的文件队列锁，不再读取可能被下一次调用覆盖的磁盘内容。
    fileChange = describeChange(absolutePath, before, content)
  }
  const definition = name === 'edit'
    ? createLocalEditDefinition(cwd, { operations: {
        access: (absolutePath) => fs.promises.access(absolutePath, fs.constants.R_OK | fs.constants.W_OK),
        readFile: async (absolutePath) => {
          const buffer = await fs.promises.readFile(absolutePath)
          before = buffer.byteLength <= MAX_SNAPSHOT_BYTES ? buffer.toString('utf8') : undefined
          return buffer
        },
        writeFile,
      } })
    : createWriteToolDefinition(cwd, { operations: {
        mkdir: async (directory) => { await fs.promises.mkdir(directory, { recursive: true }) },
        writeFile,
      } })
  try {
    const result = await execute(definition)
    changes.set(result, fileChange ?? null)
    return result
  } catch (error) {
    // 写入成功后仍可能收到取消；保留已确认的修改事实，不把失败状态改成成功。
    if (fileChange && error instanceof Error) changes.set(error, fileChange)
    throw error
  }
}

/** 只读取本适配器捕获的元数据，不信任工具任意返回的 details。 */
export function getToolFileChange(result: unknown): ToolFileChange | null | undefined {
  return result && typeof result === 'object' ? changes.get(result) : undefined
}

/** 只为有界文本生成补丁；采集失败不能阻止原本允许的文件写入。 */
async function readSnapshot(absolutePath: string): Promise<string | null | undefined> {
  try {
    const file = await fs.promises.open(absolutePath, 'r')
    try {
      const buffer = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      return bytesRead <= MAX_SNAPSHOT_BYTES ? buffer.subarray(0, bytesRead).toString('utf8') : undefined
    } finally { await file.close() }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
}

/** 统计完整补丁后再截断展示内容；无法确认差异时使用 null。 */
function describeChange(absolutePath: string, before: string | null | undefined, after: string): ToolFileChange | undefined {
  if (before === after) return undefined
  const change: ToolFileChange = {
    path: absolutePath, kind: before === null ? 'added' : 'modified',
    additions: null, deletions: null, patch: null, patchTruncated: false,
  }
  if (before === undefined || Buffer.byteLength(after, 'utf8') > MAX_SNAPSHOT_BYTES || before?.includes('\0') || after.includes('\0')) return change
  try {
    const patch = generateUnifiedPatch(absolutePath, before ?? '', after)
    let additions = 0
    let deletions = 0
    let inHunk = false
    for (const line of patch.split('\n')) {
      if (line.startsWith('@@ ')) inHunk = true
      else if (inHunk && line.startsWith('+')) additions++
      else if (inHunk && line.startsWith('-')) deletions++
    }
    const bytes = Buffer.from(patch, 'utf8')
    return { ...change, additions, deletions,
      patch: bytes.subarray(0, MAX_PATCH_BYTES).toString('utf8').replace(/\uFFFD$/u, ''),
      patchTruncated: bytes.byteLength > MAX_PATCH_BYTES }
  } catch { return change }
}
