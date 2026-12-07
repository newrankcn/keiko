import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Type } from 'typebox'
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionToolContext,
  ToolDefinition as PiToolDefinition,
} from '@earendil-works/pi-coding-agent'
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  createBashToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type FindOperations,
  type LsOperations,
  type ReadOperations,
} from '@earendil-works/pi-coding-agent'
import { executeTrackedFileTool, getToolFileChange } from './file-change-tracking.js'
import { createLocalEditDefinition } from './edit-tool.js'
import { createLocalFindDefinition, createLocalGrepDefinition, normalizeFindPattern } from './search-tools.js'
import { isShellTool } from './tool-timeout.js'
import type { SkillResourceDescription, Tool, ToolContext, ToolEffect, ToolResult } from '@keiko/protocol'

type PiToolFactory = (cwd: string) => PiToolDefinition<any, any>

const SHELL_OUTPUT_DESCRIPTION = `Stdout/stderr: last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. Full output saved to a temp file when truncated.`

const factories: ReadonlyArray<{
  effect: ToolEffect
  create: PiToolFactory
  description: string
  promptSnippet: string
}> = [
  {
    effect: 'read',
    create: createKeikoReadDefinition,
    description: `Read text or images (jpg, png, gif, webp, bmp). Text limit: ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB; follow the returned offset to continue.`,
    promptSnippet: 'Read files or images',
  },
  {
    effect: 'execute',
    create: (cwd) => createBashToolDefinition(cwd, {
      exposeSessionEnvironment: false,
    }),
    description: `Run Bash in the working directory. Prefer file tools for file operations. ${SHELL_OUTPUT_DESCRIPTION}`,
    promptSnippet: 'Run Bash commands',
  },
  {
    effect: 'execute',
    create: (cwd) => createPowerShellToolDefinition(cwd, {
      exposeSessionEnvironment: false,
    }),
    description: `Run PowerShell in the working directory. Prefer file tools for file operations. ${SHELL_OUTPUT_DESCRIPTION}`,
    promptSnippet: 'Run PowerShell commands',
  },
  {
    effect: 'write',
    create: createKeikoEditDefinition,
    description: 'Replace text blocks in a file. Matches must be unique and non-overlapping.',
    promptSnippet: 'Replace exact text blocks',
  },
  {
    effect: 'write',
    create: createWriteToolDefinition,
    description: 'Create or overwrite a file; creates parent directories. Use edit for partial changes.',
    promptSnippet: 'Create or overwrite files',
  },
  {
    effect: 'read',
    create: createKeikoGrepDefinition,
    description: `Search file contents as literal text by default; set literal=false for regex. Returns path:line matches and respects .gitignore. Default: 100 matches, max ${DEFAULT_MAX_BYTES / 1024}KB; lines capped at 500 characters.`,
    promptSnippet: 'Search file contents',
  },
  {
    effect: 'read',
    create: createLocalFindDefinition,
    description: `Find files by glob; respects .gitignore. Returns relative paths. Default: 1000 results, max ${DEFAULT_MAX_BYTES / 1024}KB.`,
    promptSnippet: 'Find files by glob',
  },
  {
    effect: 'read',
    create: createLsToolDefinition,
    description: `List sorted directory entries, including dotfiles; directories end in /. Default: 500 entries, max ${DEFAULT_MAX_BYTES / 1024}KB.`,
    promptSnippet: 'List directory entries',
  },
]

/** 压缩编辑指引，保留原文匹配、批量编辑与失败恢复约束。 */
function createKeikoEditDefinition(cwd: string): ReturnType<typeof createLocalEditDefinition> {
  const definition = createLocalEditDefinition(cwd)
  return {
    ...definition,
    promptGuidelines: [
      'Batch changes per file against the original content. Keep oldText short, exact and unique; merge nearby edits and avoid overlaps.',
      'If matching fails, read candidates and revise oldText before retrying. No edits are applied; do not retry unchanged or use write to bypass ambiguity.',
    ],
  }
}

/** 保留 Pi 原生读取定义，仅补充读取指引与参数说明。 */
function createKeikoReadDefinition(cwd: string): ReturnType<typeof createReadToolDefinition> {
  const definition = createReadToolDefinition(cwd)
  return {
    ...definition,
    promptGuidelines: [
      ...(definition.promptGuidelines ?? []),
      'Read complete relevant sections and reuse valid content. Reread after changes, truncation, context loss, missing sections or conflicting evidence.',
      'For unknown ranges, omit offset or use 1. Later offsets need current-file read/search results or explicit line references; never guess.',
    ],
    parameters: {
      ...definition.parameters,
      properties: {
        ...definition.parameters.properties,
        offset: Type.With(definition.parameters.properties.offset, {
          description: 'Start line (1-based; default: 1). Omit for unknown ranges.',
        }),
        limit: Type.With(definition.parameters.properties.limit, {
          description: 'Max lines (optional; defaults to the output limit).',
        }),
      },
    },
  }
}

/** 沿用 Pi 搜索参数结构，显式声明宿主的字面量默认值，避免代码片段被当作正则。 */
function createKeikoGrepDefinition(cwd: string, redactSecrets?: (value: string) => string): ReturnType<typeof createLocalGrepDefinition> {
  const definition = createLocalGrepDefinition(cwd, redactSecrets)
  return {
    ...definition,
    parameters: {
      ...definition.parameters,
      properties: {
        ...definition.parameters.properties,
        pattern: Type.With(definition.parameters.properties.pattern, {
          description: 'Literal text to search by default; no regex escaping needed. With literal=false, use rg regex syntax and double backslashes in JSON.',
        }),
        literal: Type.With(definition.parameters.properties.literal, {
          description: 'Treat pattern as literal text (default: true). Set false explicitly to use regex.',
          default: true,
        }),
      },
    },
  }
}

/**
 * 创建由 Keiko 策略层管控的 Pi 原生文件与命令工具。
 * 命令工具沿用 Pi 的宿主环境继承与跨平台 PATH 处理，但不注入 Pi 会话元数据。
 * 工厂统一提供描述与简介，保证注册目录和模型声明使用相同文案。
 */
export function createPiTools(): Tool[] {
  return factories.map(({ effect, create, description, promptSnippet }) => new PiBuiltinTool(effect, (cwd) => ({
    ...create(cwd),
    description,
    promptSnippet,
  })))
}

/** Pi 工具契约适配器；在 Keiko 授权与持久化边界内装配原生操作及宿主维护的搜索、编辑实现。 */
export class PiBuiltinTool implements Tool {
  readonly definition
  readonly version: string

  constructor(
    effect: ToolEffect,
    private readonly createDefinition: PiToolFactory,
  ) {
    const definition = createDefinition(process.cwd())
    // 内置工具统一使用稳定标识，避免升级 Pi 或调整实现时手工维护版本后缀。
    this.version = 'builtin'
    this.definition = {
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters as unknown as Record<string, unknown>,
      effect,
    }
  }

  /** 返回带 Pi 提示元数据和参数预处理逻辑的工具定义。 */
  getPiDefinition(cwd: string): PiToolDefinition<any, any> {
    return this.createDefinition(cwd)
  }

  /** 授权后执行装配好的工具；会话工具上下文仅在工作目录一致时传入，恢复路径可省略。 */
  async executePi(
    input: unknown,
    context: ToolContext,
    onUpdate?: AgentToolUpdateCallback<any>,
    extensionContext?: ExtensionToolContext,
  ): Promise<AgentToolResult<any>> {
    try {
      authorizeInput(this.definition.name, input, context)
      const cwd = context.workingDirectory ?? process.cwd()
      const target = resolveInputPath(this.definition.name, input, context)
      // Full 模式也先确认目录存在，避免 find 将缺失目录包装成没有错误码的进程失败。
      if ((this.definition.name === 'ls' || this.definition.name === 'find') && target && !findSkillResource(context, target)) {
        await fs.promises.stat(target)
      }
      const nativeContext = extensionContext?.cwd === cwd ? extensionContext : undefined
      let nativeInput = input
      if (isShellTool(this.definition.name)) {
        // Keiko 已合并模型参数与宿主上限，统一通过 signal 超时；避免 Pi 独立计时抢先丢失错误语义。
        const shellInput = { ...(input as Record<string, unknown>) }
        delete shellInput.timeout
        nativeInput = shellInput
      }
      const execute = (definition: PiToolDefinition<any, any>) => definition.execute(
        context.toolCallId,
        nativeInput,
        context.signal,
        onUpdate,
        nativeContext as ExtensionToolContext,
      )
      if (this.definition.name === 'edit' || this.definition.name === 'write') {
        return await executeTrackedFileTool(this.definition.name, cwd, execute)
      }
      return await execute(this.createSkillAwareDefinition(cwd, context, input))
    } catch (error) {
      // 查询目标不存在是正常结果；权限拒绝、资源变更、路径类型不符及其他 IO 错误仍按失败处理。
      const cause = error as NodeJS.ErrnoException | null
      const code = cause?.code
      const target = resolveInputPath(this.definition.name, input, context)
      const isRead = this.definition.name === 'read'
      const isGrep = this.definition.name === 'grep'
      const isDirectoryLookup = this.definition.name === 'ls' || this.definition.name === 'find'
      // grep 仅将目标 stat 的 ENOENT 视为路径缺失，不能吞掉 rg 可执行文件或进程工作目录缺失。
      // Pi 的目录存在性检查可能只抛文本错误，严格匹配当前目标以避免吞掉其他异常。
      const isMissing = (code === 'ENOENT' && (!isGrep || (cause?.syscall === 'stat' && cause.path === target)))
        || ((isRead || isGrep) && code === 'FILE_NOT_FOUND')
        || (isDirectoryLookup && (code === 'DIRECTORY_NOT_FOUND'
          || (code === undefined && error instanceof Error && error.message === `Path not found: ${target}`)))
      if ((!isRead && !isGrep && !isDirectoryLookup) || !isMissing) throw error
      return { content: [{ type: 'text', text: `${isRead ? 'File' : isGrep ? 'Search path' : 'Directory'} not found: ${target}` }], details: {} }
    }
  }

  private createSkillAwareDefinition(cwd: string, context: ToolContext, input: unknown): PiToolDefinition<any, any> {
    if (this.definition.name === 'grep' && context.redactSecrets) {
      return createKeikoGrepDefinition(cwd, context.redactSecrets)
    }
    const target = resolveInputPath(this.definition.name, input, context)
    const resource = target ? findSkillResource(context, target)?.resource : undefined
    if (!resource) return this.createDefinition(cwd)
    if (this.definition.name === 'read') {
      return createReadToolDefinition(cwd, { operations: createSkillReadOperations(resource) })
    }
    if (this.definition.name === 'ls') {
      return createLsToolDefinition(cwd, { operations: createSkillLsOperations(resource) })
    }
    if (this.definition.name === 'find') {
      return createFindToolDefinition(cwd, { operations: createSkillFindOperations(resource) })
    }
    return this.createDefinition(cwd)
  }

  /** 恢复路径使用文本投影；活动 Pi 会话直接消费 executePi 的富内容。 */
  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const definition = this.createSkillAwareDefinition(context.workingDirectory ?? process.cwd(), context, input)
    const prepared = definition.prepareArguments?.(input) ?? input
    const result = await this.executePi(prepared, context)
    return toToolResult(context.toolCallId, result)
  }
}

/** 判断工具是否由 Pi ToolDefinition 契约适配器提供实现。 */
export function isPiBuiltinTool(tool: Tool): tool is PiBuiltinTool {
  return tool instanceof PiBuiltinTool
}

/** 将 Pi 富内容结果投影为 Keiko SQLite 使用的文本结果。 */
export function toToolResult(toolCallId: string, result: AgentToolResult<any>): ToolResult {
  const output = result.content.map((item) =>
    item.type === 'text' ? item.text : `[image:${item.mimeType}]`,
  ).join('\n')
  return {
    toolCallId,
    status: 'succeeded',
    output,
    isTruncated: false,
    durationMs: 0,
    ...(getToolFileChange(result) !== undefined ? { fileChange: getToolFileChange(result) } : {}),
  }
}

function authorizeInput(toolName: string, input: unknown, context: ToolContext): void {
  const args = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const requestedPath = typeof args.path === 'string'
    ? args.path
    : toolName === 'grep' || toolName === 'find' || toolName === 'ls' ? '.' : undefined
  const resolvedRequestedPath = requestedPath
    ? path.resolve(context.workingDirectory ?? path.parse(requestedPath).root, requestedPath)
    : undefined
  if (resolvedRequestedPath && context.isPublishedSkillPath?.(resolvedRequestedPath)) {
    if (toolName === 'write' || toolName === 'edit') {
      throw toolError('TOOL_DENIED', 'Published Skill bundles are read-only (skill_bundle_read_only)')
    }
    const skillPath = findSkillResource(context, resolvedRequestedPath)
    if (skillPath && (toolName === 'read' || toolName === 'ls' || toolName === 'find')) return
    if (toolName === 'grep' && context.accessMode !== 'full') {
      throw toolError('PATH_FORBIDDEN', 'Skill bundles are not available to grep in Auto access')
    }
    if (toolName === 'grep') return
    throw toolError('PATH_FORBIDDEN', 'Path is outside the current Skill bundle manifest')
  }
  if (context.accessMode === 'full') {
    if (toolName === 'bash' || toolName === 'powershell') {
      if (!context.workingDirectory) throw toolError('WORKING_DIRECTORY_REQUIRED', 'A working directory is required')
    }
    if (requestedPath && !path.isAbsolute(requestedPath) && !context.workingDirectory) {
      throw toolError('WORKING_DIRECTORY_REQUIRED', 'A working directory is required for relative paths')
    }
    return
  }
  if (toolName === 'bash' || toolName === 'powershell') {
    if (!context.workingDirectory) throw toolError('WORKING_DIRECTORY_REQUIRED', 'A working directory is required')
    assertAuthorizedPath(context.workingDirectory, context, true)
    return
  }
  if (!requestedPath) return
  assertAuthorizedPath(requestedPath, context, toolName === 'find' || toolName === 'ls', toolName === 'write')
}

function findSkillResource(context: ToolContext, target: string): { resource: SkillResourceDescription; path: string } | undefined {
  for (const resource of context.skillResources ?? []) {
    const root = path.resolve(resource.root)
    const relative = path.relative(root, target).split(path.sep).join('/')
    if (relative === '' || resource.files.some((file) => file.path === relative) || resource.files.some((file) => file.path.startsWith(`${relative}/`))) {
      return { resource, path: relative }
    }
  }
  return undefined
}

function resolveInputPath(toolName: string, input: unknown, context: ToolContext): string | undefined {
  const args = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const requested = (typeof args.path === 'string' ? args.path : undefined)
    || (toolName === 'grep' || toolName === 'find' || toolName === 'ls' ? '.' : undefined)
  if (!requested) return undefined
  return path.resolve(context.workingDirectory ?? path.parse(requested).root, requested)
}

function createSkillReadOperations(resource: SkillResourceDescription): ReadOperations {
  const cache = new Map<string, Buffer>()
  const load = async (absolutePath: string): Promise<Buffer> => {
    const relative = skillRelativePath(resource, absolutePath)
    const file = resource.files.find((candidate) => candidate.path === relative)
    if (!file) throw toolError('FILE_NOT_FOUND', `Skill resource is not in the Run manifest: ${relative}`)
    const bytes = await verifySkillFile(resource, file.path, file.size, file.sha256)
    cache.set(path.resolve(absolutePath), bytes)
    return bytes
  }
  return {
    access: async (absolutePath) => { await verifySkillBundle(resource); await load(absolutePath) },
    readFile: async (absolutePath) => cache.get(path.resolve(absolutePath)) ?? load(absolutePath),
    detectImageMimeType: async (absolutePath) => detectImageMimeType(cache.get(path.resolve(absolutePath)) ?? await load(absolutePath)),
  }
}

function createSkillLsOperations(resource: SkillResourceDescription): LsOperations {
  const directories = skillDirectories(resource)
  return {
    exists: async (absolutePath) => {
      await verifySkillBundle(resource)
      const relative = skillRelativePath(resource, absolutePath)
      return directories.has(relative) || resource.files.some((file) => file.path === relative)
    },
    stat: async (absolutePath) => {
      await verifySkillBundle(resource)
      const relative = skillRelativePath(resource, absolutePath)
      if (!directories.has(relative) && !resource.files.some((file) => file.path === relative)) {
        throw toolError('FILE_NOT_FOUND', `Skill resource is not in the Run manifest: ${relative}`)
      }
      return { isDirectory: () => directories.has(relative) }
    },
    readdir: async (absolutePath) => {
      await verifySkillBundle(resource)
      const relative = skillRelativePath(resource, absolutePath)
      if (!directories.has(relative)) throw toolError('DIRECTORY_NOT_FOUND', `Skill directory is not in the Run manifest: ${relative}`)
      const prefix = relative ? `${relative}/` : ''
      return [...new Set(resource.files.flatMap((file) => {
        if (!file.path.startsWith(prefix)) return []
        const remainder = file.path.slice(prefix.length)
        return remainder ? [remainder.split('/')[0]] : []
      }))]
    },
  }
}

/** 对齐 Pi 1.6.0+ find 语义：剥离前导 `./`，不含 `/` 匹配任意深度文件名，含 `/` 锚定相对搜索目录。 */
export function matchesSkillFindPattern(
  relative: string,
  pattern: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const effectivePattern = normalizeFindPattern(pattern, platform)
  if (!effectivePattern) return false
  if (!effectivePattern.includes('/')) {
    return path.matchesGlob(relative, effectivePattern) || path.matchesGlob(relative, `**/${effectivePattern}`)
  }
  return path.matchesGlob(relative, effectivePattern)
}

function createSkillFindOperations(resource: SkillResourceDescription): FindOperations {
  const directories = skillDirectories(resource)
  return {
    exists: async (absolutePath) => {
      await verifySkillBundle(resource)
      const relative = skillRelativePath(resource, absolutePath)
      return directories.has(relative)
    },
    glob: async (pattern, cwd, options) => {
      await verifySkillBundle(resource)
      const relativeRoot = skillRelativePath(resource, cwd)
      if (!directories.has(relativeRoot)) throw toolError('DIRECTORY_NOT_FOUND', `Skill directory is not in the Run manifest: ${relativeRoot}`)
      const prefix = relativeRoot ? `${relativeRoot}/` : ''
      return resource.files.flatMap((file) => {
        if (!file.path.startsWith(prefix)) return []
        const relative = file.path.slice(prefix.length)
        if (!matchesSkillFindPattern(relative, pattern)) return []
        if (options.ignore.some((ignored) => path.matchesGlob(relative, ignored))) return []
        return [path.join(cwd, ...relative.split('/'))]
      }).slice(0, options.limit)
    },
  }
}

function skillDirectories(resource: SkillResourceDescription): Set<string> {
  const directories = new Set<string>([''])
  for (const file of resource.files) {
    let current = path.posix.dirname(file.path)
    while (current !== '.') {
      directories.add(current)
      current = path.posix.dirname(current)
    }
  }
  return directories
}

function skillRelativePath(resource: SkillResourceDescription, absolutePath: string): string {
  const relative = path.relative(path.resolve(resource.root), path.resolve(absolutePath)).split(path.sep).join('/')
  if (relative.startsWith('../') || relative === '..' || path.isAbsolute(relative)) {
    throw toolError('PATH_FORBIDDEN', 'Path escapes the current Skill bundle')
  }
  return relative
}

async function verifySkillBundle(resource: SkillResourceDescription): Promise<void> {
  const manifest = await readNoFollow(path.join(resource.root, 'manifest.json'))
  if (sha256(manifest) !== resource.manifestSha256) {
    throw toolError('RUN_DEPENDENCY_CHANGED', 'Skill bundle manifest changed')
  }
  for (const file of resource.files) {
    await verifySkillFile(resource, file.path, file.size, file.sha256)
  }
}

async function verifySkillFile(resource: SkillResourceDescription, relativePath: string, size: number, digest: string): Promise<Buffer> {
  const absolute = path.join(resource.root, ...relativePath.split('/'))
  try {
    const [realRoot, realFile] = await Promise.all([
      fs.promises.realpath(resource.root),
      fs.promises.realpath(absolute),
    ])
    const relative = path.relative(realRoot, realFile)
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw toolError('RUN_DEPENDENCY_CHANGED', `Skill bundle resource escapes its root: ${relativePath}`)
    }
  } catch (error) {
    if ((error as { code?: string }).code === 'RUN_DEPENDENCY_CHANGED') throw error
    throw toolError('RUN_DEPENDENCY_CHANGED', `Skill bundle resource is unavailable: ${relativePath}`)
  }
  const bytes = await readNoFollow(absolute)
  if (bytes.byteLength !== size || sha256(bytes) !== digest) {
    throw toolError('RUN_DEPENDENCY_CHANGED', `Skill bundle content changed: ${relativePath}`)
  }
  return bytes
}

async function readNoFollow(filePath: string): Promise<Buffer> {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const stat = await handle.stat()
    if (!stat.isFile()) throw toolError('RUN_DEPENDENCY_CHANGED', 'Skill bundle contains a non-file entry')
    return await handle.readFile()
  } catch (error) {
    if ((error as { code?: string }).code === 'RUN_DEPENDENCY_CHANGED') throw error
    throw toolError('RUN_DEPENDENCY_CHANGED', `Skill bundle resource is unavailable: ${path.basename(filePath)}`)
  } finally {
    await handle?.close()
  }
}

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function detectImageMimeType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp'
  return undefined
}

function assertAuthorizedPath(
  inputPath: string,
  context: Pick<ToolContext, 'workingDirectory' | 'excludedRoots' | 'excludedRootExceptions'>,
  requireDirectory = false,
  allowMissing = false,
): void {
  if (inputPath.includes('\0')) throw toolError('INVALID_PATH', 'Access denied: null byte detected')
  if (!path.isAbsolute(inputPath) && !context.workingDirectory) {
    throw toolError('WORKING_DIRECTORY_REQUIRED', 'A working directory is required for relative paths')
  }
  const resolved = path.resolve(context.workingDirectory ?? path.parse(inputPath).root, inputPath)
  const exists = fs.existsSync(resolved)
  const boundary = exists ? resolved : findExistingAncestor(resolved)
  const realBoundary = fs.realpathSync(boundary)
  if (
    context.excludedRoots?.some((root) => isWithin(root, realBoundary)) &&
    !context.excludedRootExceptions?.some((root) => isWithin(root, realBoundary))
  ) {
    throw toolError('PATH_ESCAPE', 'Access denied: path is inside an excluded root')
  }
  if (!exists && !allowMissing) {
    throw toolError(requireDirectory ? 'DIRECTORY_NOT_FOUND' : 'FILE_NOT_FOUND', `Path not found: ${inputPath}`)
  }
  if (exists && requireDirectory && !fs.statSync(resolved).isDirectory()) {
    throw toolError('NOT_A_DIRECTORY', `Not a directory: ${inputPath}`)
  }
}

function findExistingAncestor(candidate: string): string {
  let current = path.dirname(candidate)
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) throw toolError('PARENT_DIRECTORY_NOT_FOUND', `Parent directory not found: ${candidate}`)
    current = parent
  }
  return current
}

/** 根目录已在 Run 中固化为真实路径，禁止再次追随替换后的符号链接扩大授权。 */
function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function toolError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}
