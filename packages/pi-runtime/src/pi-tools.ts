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
  detectSupportedImageMimeTypeFromFile,
  type FindOperations,
  type LsOperations,
  type ReadOperations,
  type ReadToolOptions,
} from '@earendil-works/pi-coding-agent'
import { executeTrackedFileTool, getToolFileChange } from './file-change-tracking.js'
import { createLocalEditDefinition } from './edit-tool.js'
import { createLocalFindDefinition, createLocalGrepDefinition, isSmartCaseInsensitive, matchPosixGlob, normalizeFindPattern } from './search-tools.js'
import { isShellTool } from './tool-timeout.js'
import { isSessionFileTarget, parseSessionFilePath } from '@keiko/protocol'
import type { RunExecutionConfig, SessionFileReaderPort, SessionFileReadRange, SkillResourceDescription, Tool, ToolContext, ToolEffect, ToolResult } from '@keiko/protocol'

/** 受管文件只在本地且当前 Run 开启 MCP 与 read 时可用，不要求宿主工作目录。 */
export function canReadSessionFiles(config: RunExecutionConfig | undefined): config is RunExecutionConfig {
  return config?.execution.origin.kind === 'local' && config.toolCapabilities?.mcp !== false &&
    config.resourceAccess.enabledTools.includes('read') && config.resourceAccess.toolPolicy.read !== 'deny'
}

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
    description: `Read text or images (jpg, png, gif, webp, bmp). Text limit: ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB; use the continuation offset returned for the same file.`,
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
    description: `Search file contents with rg regex and smart-case by default; set literal=true for fixed text or pass patterns[] for multi-term OR search. Supports outputMode (content, files_with_matches, count), glob, type, includeIgnored, maxPerFile, and offset. Respects .gitignore by default. Default: 100 results, 15 matches/file in directory content mode, max ${DEFAULT_MAX_BYTES / 1024}KB; lines capped at 500 characters.`,
    promptSnippet: 'Search file contents (regex & smart-case by default)',
  },
  {
    effect: 'read',
    create: createKeikoFindDefinition,
    description: `Find files by glob with smart-case (all-lowercase ignores case); respects .gitignore by default (set includeIgnored=true to include ignored files). Returns relative paths sorted by recent modification. Default: 1000 results, max ${DEFAULT_MAX_BYTES / 1024}KB.`,
    promptSnippet: 'Find files by glob (smart-case)',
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

/** 保留 Pi 原生读取和返回类型，为越界偏移补充可纠正的参数错误。 */
function createKeikoReadDefinition(cwd: string, options?: ReadToolOptions): ReturnType<typeof createReadToolDefinition> {
  const definition = createReadToolDefinition(cwd, options)
  return {
    ...definition,
    promptGuidelines: [
      ...(definition.promptGuidelines ?? []),
      'Read complete relevant sections and reuse valid content. Reread after changes, truncation, context loss, missing sections or conflicting evidence.',
      'For read, omit offset if the target line is unknown. Use line numbers verified for the same file, not offsets from another file.',
      'For read pagination, use the exact continuation offset returned for that file. If none is shown, do not guess another page from the limit.',
    ],
    parameters: {
      ...definition.parameters,
      properties: {
        ...definition.parameters.properties,
        offset: Type.With(definition.parameters.properties.offset, {
          description: 'Start line (1-based; default: 1). Use a line number verified for this file or omit when unknown.',
        }),
        limit: Type.With(definition.parameters.properties.limit, {
          description: 'Max lines (optional; defaults to the output limit).',
        }),
      },
    },
    async execute(...args) {
      try {
        return await definition.execute(...args)
      } catch (error) {
        // Pi 的越界异常没有错误码，只匹配本次 offset 对应的原生诊断，不转换其他错误。
        const offset = args[1]?.offset
        if (offset !== undefined && error instanceof Error && (error as NodeJS.ErrnoException).code === undefined &&
            /^Offset (\S+) is beyond end of file \([1-9]\d* lines total\)$/.exec(error.message)?.[1] === String(offset)) {
          throw toolError('TOOL_ARGUMENT_INVALID', `${error.message}. Verify the file path and target line with grep, or omit offset to read from line 1.`)
        }
        throw error
      }
    },
  }
}

/** 扩展 Pi grep 参数契约：默认正则与 smart-case，支持多词 patterns、输出模式、单文件限额、忽略覆盖与分页。 */
function createKeikoGrepDefinition(cwd: string, redactSecrets?: (value: string) => string): ReturnType<typeof createLocalGrepDefinition> {
  const definition = createLocalGrepDefinition(cwd, redactSecrets)
  const parameters = Type.Object({
    pattern: Type.Optional(Type.String({
      description: 'Search pattern (rg regex by default; set literal=true for fixed text). Omit when using patterns.',
    })),
    patterns: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: 20,
      description: 'Multiple patterns combined with OR (rg -e). Prefer patterns with literal=true for searching multiple literal code/JSON snippets.',
    })),
    path: Type.Optional(Type.String({
      description: 'Directory or file to search (default: current directory).',
    })),
    glob: Type.Optional(Type.String({
      description: "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts' or '!dist/**'. Without '/', e.g. '*.ts', matches file names at any depth.",
    })),
    type: Type.Optional(Type.String({
      description: "Filter files by ripgrep file type, e.g. 'ts', 'js', 'py', 'rust', 'md'.",
    })),
    outputMode: Type.Optional(Type.String({
      enum: ['content', 'files_with_matches', 'count'],
      description: "Output format: 'content' (default, path:line matches), 'files_with_matches' (matching file paths only), or 'count' (match count per file).",
    })),
    literal: Type.Optional(Type.Boolean({
      description: 'Treat pattern(s) as literal text instead of rg regex (default: false).',
      default: false,
    })),
    ignoreCase: Type.Optional(Type.Boolean({
      description: 'Override case sensitivity. Omit for smart-case (all-lowercase ignores case; uppercase is case-sensitive); set true/false to force.',
    })),
    includeIgnored: Type.Optional(Type.Boolean({
      description: 'Include files ignored by .gitignore (default: false). Still excludes .git and respects host path boundaries.',
      default: false,
    })),
    context: Type.Optional(Type.Number({
      minimum: 0,
      description: 'Number of lines to show before and after each match in content mode (default: 0).',
    })),
    limit: Type.Optional(Type.Number({
      minimum: 1,
      description: 'Maximum results to return: matches in content mode, or files in files_with_matches/count mode (default: 100).',
    })),
    maxPerFile: Type.Optional(Type.Number({
      minimum: 0,
      description: 'Maximum matches per file in directory content mode (default: 15; set 0 for unlimited).',
    })),
    offset: Type.Optional(Type.Number({
      minimum: 0,
      description: 'Number of results to skip for pagination (default: 0).',
    })),
  })
  const baseRenderCall = definition.renderCall
  return {
    ...definition,
    promptGuidelines: [
      'grep uses rg regex and smart-case by default. For fixed code or JSON snippets, set literal=true; for multiple literal snippets, pass patterns[] with literal=true instead of hand-joining regex alternations.',
      'For broad searches across a repo, use outputMode="files_with_matches", path, glob, or type first to avoid truncation. Pass includeIgnored=true only when intentionally inspecting gitignored files.',
    ],
    parameters: parameters as unknown as typeof definition.parameters,
    ...(baseRenderCall ? {
      renderCall: (args, theme, context) => {
        const record = args as Record<string, unknown> | undefined
        if (record && record.pattern === undefined && Array.isArray(record.patterns)) {
          const joined = record.patterns.filter((item): item is string => typeof item === 'string').join(' | ')
          return baseRenderCall({ ...args, pattern: joined }, theme, context)
        }
        return baseRenderCall(args, theme, context)
      },
    } : {}),
  }
}

/** 扩展 Pi find 参数契约：在保留原生字段的基础上增加可选 includeIgnored。 */
function createKeikoFindDefinition(cwd: string): ReturnType<typeof createLocalFindDefinition> {
  const definition = createLocalFindDefinition(cwd)
  return {
    ...definition,
    parameters: Type.Object({
      ...definition.parameters.properties,
      includeIgnored: Type.Optional(Type.Boolean({
        description: 'Include files ignored by .gitignore (default: false). Still excludes .git and respects host path boundaries.',
        default: false,
      })),
    }) as unknown as typeof definition.parameters,
  }
}

/**
 * 创建由 Keiko 策略层管控的 Pi 原生文件与命令工具。
 * 命令工具沿用 Pi 的宿主环境继承与跨平台 PATH 处理，但不注入 Pi 会话元数据。
 * 工厂统一提供描述与简介，保证注册目录和模型声明使用相同文案。
 */
export function createPiTools(sessionFiles?: SessionFileReaderPort): Tool[] {
  return factories.map(({ effect, create, description, promptSnippet }) => new PiBuiltinTool(effect, (cwd) => ({
    ...create(cwd),
    description,
    promptSnippet,
  }), create === createKeikoReadDefinition ? sessionFiles : undefined))
}

/** Pi 工具契约适配器；在 Keiko 授权与持久化边界内装配原生操作及宿主维护的搜索、编辑实现。 */
export class PiBuiltinTool implements Tool {
  readonly definition
  readonly version: string

  constructor(
    effect: ToolEffect,
    private readonly createDefinition: PiToolFactory,
    private readonly sessionFiles?: SessionFileReaderPort,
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

  /** 是否装配真实的受管 read 后端；用于沙盒声明与 MCP 转存准入。 */
  get supportsSessionFiles(): boolean { return this.sessionFiles !== undefined }

  /** 沙盒只声明会话文件目标；宿主的普通文件读取描述及参数语义不变。 */
  getPiDefinition(cwd: string, config?: RunExecutionConfig): PiToolDefinition<any, any> {
    const definition = this.createDefinition(cwd)
    if (!this.sessionFiles || !canReadSessionFiles(config)) return definition
    const sandbox = config.executionMode === 'sandbox'
    const help = 'Read a committed session file by passing fileRef.path (session-file:/<fileId>) unchanged. The JSON page has text and next; continue with the exact next.offset and next.column until next is null.'
    return {
      ...definition,
      description: sandbox ? help : `${definition.description} ${help}`,
      ...(sandbox ? { promptSnippet: 'Read committed session files', promptGuidelines: [] } : {}),
      parameters: {
        ...definition.parameters,
        properties: {
          ...definition.parameters.properties,
          ...(sandbox ? { path: Type.String({ description: 'Session-file URI from fileRef.path; not a host or container path.' }) } : {}),
          column: Type.Optional(Type.Integer({ minimum: 0, description: 'Only for session-file: zero-based line column from the preceding page.' })),
        },
      },
    }
  }

  /** 授权后执行装配好的工具；会话工具上下文仅在工作目录一致时传入，恢复路径可省略。 */
  async executePi(
    input: unknown,
    context: ToolContext,
    onUpdate?: AgentToolUpdateCallback<any>,
    extensionContext?: ExtensionToolContext,
  ): Promise<AgentToolResult<any>> {
    const name = this.definition.name
    if (name === 'read') {
      const args = input as { path?: string } & SessionFileReadRange | null
      const requested = args?.path
      const config = context.runConfig
      if (typeof requested === 'string' && isSessionFileTarget(requested)) {
        if (!this.sessionFiles || !canReadSessionFiles(config) || !context.agentId || !context.runId || !context.sessionId) {
          throw toolError('TOOL_DENIED', 'Session file reading is not available in this run')
        }
        const id = parseSessionFilePath(requested)
        if (!id) throw toolError('TOOL_ARGUMENT_INVALID', 'Use the exact session-file:/<fileId> from fileRef.path')
        const { offset, column, limit } = args!
        const excerpt = await this.sessionFiles.readSessionFile({ agentId: context.agentId, runId: context.runId,
          sessionId: context.sessionId, executionMode: config.executionMode ?? 'host' }, id, { offset, column, limit }, context.maxOutputBytes, context.signal)
        const text = JSON.stringify(excerpt)
        return { content: [{ type: 'text', text }], details: undefined, structuredContent: text }
      }
      if (config?.executionMode === 'sandbox') throw toolError('TOOL_DENIED', 'Sandbox read only accepts a session-file URI')
    }
    const cwd = context.workingDirectory ?? process.cwd()
    const isDirectoryLookup = name === 'ls' || name === 'find'
    let target: string | undefined
    try {
      target = resolveInputPath(name, input, context)
      authorizeInput(name, target, context)
      // 目录查询用已授权目标作为 cwd，`.` 不会触发 Pi 的路径拼写回退。
      if (isDirectoryLookup && target && !findSkillResource(context, target)) {
        if (!(await fs.promises.stat(target)).isDirectory()) {
          throw toolError('NOT_A_DIRECTORY', `Not a directory: ${target}`)
        }
      }
      const nativeCwd = isDirectoryLookup && target ? target : cwd
      const nativeContext = extensionContext?.cwd === nativeCwd ? extensionContext : undefined
      let nativeInput = input
      if (target && (isDirectoryLookup || name === 'read' || name === 'write')) {
        // Pi 的原生工具只接收授权目标的执行副本，已登记参数和审批身份保持原值。
        nativeInput = { ...(input as Record<string, unknown>), path: isDirectoryLookup ? '.' : target }
      } else if (isShellTool(name)) {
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
      if (name === 'edit' || name === 'write') {
        return await executeTrackedFileTool(name, cwd, execute)
      }
      return await execute(this.createExecutionDefinition(nativeCwd, context, target))
    } catch (error) {
      // 查询目标不存在是正常结果；权限拒绝、资源变更、路径类型不符及其他 IO 错误仍按失败处理。
      const cause = error as NodeJS.ErrnoException | null
      const code = cause?.code
      const isRead = name === 'read'
      const isGrep = name === 'grep'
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

  private createExecutionDefinition(cwd: string, context: ToolContext, target: string | undefined): PiToolDefinition<any, any> {
    if (this.definition.name === 'grep' && context.redactSecrets) {
      return createKeikoGrepDefinition(cwd, context.redactSecrets)
    }
    const resource = target ? findSkillResource(context, target)?.resource : undefined
    if (target && this.definition.name === 'read') {
      return createKeikoReadDefinition(cwd, {
        operations: resource ? createSkillReadOperations(resource, target) : createExactReadOperations(target),
      })
    }
    if (resource && this.definition.name === 'ls') {
      return createLsToolDefinition(cwd, { operations: createSkillLsOperations(resource) })
    }
    if (resource && this.definition.name === 'find') {
      return createFindToolDefinition(cwd, { operations: createSkillFindOperations(resource) })
    }
    return this.createDefinition(cwd)
  }

  /** 恢复路径使用文本投影；活动 Pi 会话直接消费 executePi 的富内容。 */
  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const definition = this.createDefinition(context.workingDirectory ?? process.cwd())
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

function authorizeInput(toolName: string, target: string | undefined, context: ToolContext): void {
  if (target && context.isPublishedSkillPath?.(target)) {
    if (toolName === 'write' || toolName === 'edit') {
      throw toolError('TOOL_DENIED', 'Published Skill bundles are read-only (skill_bundle_read_only)')
    }
    const skillPath = findSkillResource(context, target)
    if (skillPath && (toolName === 'read' || toolName === 'ls' || toolName === 'find')) return
    if (toolName === 'grep' && context.accessMode !== 'full') {
      throw toolError('PATH_FORBIDDEN', 'Skill bundles are not available to grep in Auto access')
    }
    if (toolName === 'grep') return
    throw toolError('PATH_FORBIDDEN', 'Path is outside the current Skill bundle manifest')
  }
  if (isShellTool(toolName)) {
    if (!context.workingDirectory) throw toolError('WORKING_DIRECTORY_REQUIRED', 'A working directory is required')
    if (context.accessMode === 'auto') assertAuthorizedPath(context.workingDirectory, context, true)
  } else if (target && context.accessMode === 'auto') {
    assertAuthorizedPath(target, context, toolName === 'find' || toolName === 'ls', toolName === 'write')
  }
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

/** 解析与审批一致的宿主字面路径。工具前缀和空格是文件名的一部分。 */
function resolveInputPath(toolName: string, input: unknown, context: ToolContext): string | undefined {
  if (isShellTool(toolName)) return undefined
  const args = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const requested = typeof args.path === 'string' ? args.path :
    toolName === 'grep' || toolName === 'find' || toolName === 'ls' ? '.' : undefined
  if (requested === undefined) return undefined
  if (requested.includes('\0')) throw toolError('INVALID_PATH', 'Access denied: null byte detected')
  if (!path.isAbsolute(requested) && !context.workingDirectory) {
    throw toolError('WORKING_DIRECTORY_REQUIRED', 'A working directory is required for relative paths')
  }
  return path.resolve(context.workingDirectory ?? path.parse(requested).root, requested)
}

/** 原生 read 处理截断和图片格式；文件操作只使用已授权的目标。 */
function createExactReadOperations(target: string): ReadOperations {
  return {
    access: async (candidate) => {
      assertExactReadPath(candidate, target)
      await fs.promises.access(target, fs.constants.R_OK)
    },
    readFile: () => fs.promises.readFile(target),
    detectImageMimeType: () => detectSupportedImageMimeTypeFromFile(target),
    async *createReadStream() {
      const file = await fs.promises.open(target, 'r')
      try {
        const stat = await file.stat()
        // 规则与 Pi 本地读取一致，普通文件只读取打开后的长度，迭代结束时关闭文件。
        const end = stat.isFile() && stat.size > 0 ? stat.size - 1 : undefined
        yield* file.createReadStream({ end, autoClose: false })
      } finally {
        await file.close()
      }
    },
  }
}

function assertExactReadPath(candidate: string, target: string): void {
  // Pi 只会在 ENOENT 后继续试探；对其他拼写直接返回缺失，不访问磁盘或 Skill 清单。
  if (candidate !== target) throw toolError('ENOENT', `Path not found: ${target}`)
}

function createSkillReadOperations(resource: SkillResourceDescription, target: string): ReadOperations {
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
    access: async (absolutePath) => {
      assertExactReadPath(absolutePath, target)
      await verifySkillBundle(resource)
      await load(absolutePath)
    },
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

/** 对齐 Pi 1.6.0+ find 语义与 smart-case：剥离前导 `./`，全小写忽略大小写，不含 `/` 匹配任意深度文件名，含 `/` 锚定相对搜索目录。 */
export function matchesSkillFindPattern(
  relative: string,
  pattern: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const effectivePattern = normalizeFindPattern(pattern, platform)
  if (!effectivePattern) return false
  const ignoreCase = isSmartCaseInsensitive(effectivePattern)
  if (!effectivePattern.includes('/')) {
    return matchPosixGlob(relative, effectivePattern, ignoreCase) || matchPosixGlob(relative, `**/${effectivePattern}`, ignoreCase)
  }
  return matchPosixGlob(relative, effectivePattern, ignoreCase)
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
  target: string,
  context: Pick<ToolContext, 'excludedRoots' | 'excludedRootExceptions'>,
  requireDirectory = false,
  allowMissing = false,
): void {
  // lstat 只把 ENOENT 视作缺失；保留权限错误，并让悬空链接经过真实路径检查。
  const exists = fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined
  const boundary = exists ? target : findExistingAncestor(target)
  const realBoundary = fs.realpathSync(boundary)
  if (
    context.excludedRoots?.some((root) => isWithin(root, realBoundary)) &&
    !context.excludedRootExceptions?.some((root) => isWithin(root, realBoundary))
  ) {
    throw toolError('PATH_ESCAPE', 'Access denied: path is inside an excluded root')
  }
  if (!exists && !allowMissing) {
    throw toolError(requireDirectory ? 'DIRECTORY_NOT_FOUND' : 'FILE_NOT_FOUND', `Path not found: ${target}`)
  }
  if (exists && requireDirectory && !fs.statSync(target).isDirectory()) {
    throw toolError('NOT_A_DIRECTORY', `Not a directory: ${target}`)
  }
}

function findExistingAncestor(candidate: string): string {
  let current = path.dirname(candidate)
  while (fs.lstatSync(current, { throwIfNoEntry: false }) === undefined) {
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
