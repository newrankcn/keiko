import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertToolArgumentsValid, toolArgumentErrorMessage } from './tool-arguments.js'
import type {
  Approval,
  AuthorizationDecision,
  McpRunSnapshot,
  McpToolHandle,
  PreparedMcpCall,
  RunContext,
  RunAccessPolicy,
  SessionStore,
  Tool,
  ToolCall,
  ToolContext,
  ToolDispatch,
  ToolResult,
  ToolResultContent,
  ToolFileChange,
  ToolCatalogPort,
  ToolSecretProvider,
  SecretBinding,
} from '@keiko/protocol'
import { NOOP_TELEMETRY, type TelemetryPort, type TelemetrySpanHandle, type TelemetryContext, QUESTION_TOOL_NAME, parseQuestionItems } from '@keiko/protocol'
import {
  ATTACHMENT_DOCUMENT_TOOL_NAME,
  AUTOMATION_APPROVAL_REQUIRED,
  BUILTIN_TOOL_NAMES,
  DEFAULT_BUILTIN_TOOL_POLICY,
  MEMORY_TOOL_NAMES,
  SANDBOX_TOOL_NAMES,
  TASK_GROUP_TOOL_NAMES,
  VAULT_WRITE_TOOL_NAMES,
  isSessionFileTarget,
  parseSessionFilePath,
  resolveAgentToolCapabilities,
  requiresVaultApproval,
  parseSecretBindingApprovalSummary,
  parseVaultWriteApprovalSummary,
  redactSecretText,
} from '@keiko/protocol'
import { toModelToolName } from './tool-name-map.js'
import { canReadSessionFiles, isPiBuiltinTool } from './pi-tools.js'
import { getToolFileChange } from './file-change-tracking.js'
import { AUTOMATION_BLOCK_TOOL, createAutomationBlockTool } from './automation-run.js'
import { isShellTool, resolveToolTimeoutMs } from './tool-timeout.js'
import { assertJsonValue, validateExtensionValue, EXTENSION_TOOL_PREFIX, type ExtensionToolPort, type ExtensionToolSnapshot, type JsonObject } from '@keiko/protocol/extension/host'

export { assertToolSchemaSupported } from './tool-arguments.js'

export const MCP_SEARCH_TOOL_NAME = 'mcp_search'

/** 仅 MCP 接收秘密绑定；宿主工具可能把明文写入进程参数、普通文件或截断后的输出。 */
export function supportsSecretBindings(toolName: string): boolean {
  return toolName.startsWith('mcp/')
}

/** 仅表示尚未执行的授权已过时；内部重判，不作为工具失败提交给模型。 */
class AccessPolicyChanged extends Error {}

/** 工具提供给 Pi 系统提示词的补充简介与指引。 */
export interface ToolPromptMeta {
  readonly promptSnippet?: string
  readonly promptGuidelines?: string[]
}

/** 富内容宿主工具执行输出：文本投影用于落库，可选富内容供活动会话与附件归档使用。 */
export interface RichToolExecutionResult {
  result: ToolResult
  content?: readonly ToolResultContent[]
}

/** 支持返回多模态富内容或提供提示词元数据的宿主工具契约。 */
export interface RichTool extends Tool {
  executeRich(input: unknown, context: ToolContext): Promise<RichToolExecutionResult>
  getPromptMeta?(): ToolPromptMeta
}

/** 判断工具是否实现了富内容执行契约。 */
export function isRichTool(tool: Tool): tool is RichTool {
  return typeof (tool as Partial<RichTool>).executeRich === 'function'
}

/** 已通过 Keiko 策略校验后执行具体工具能力的回调。 */
export type ToolExecutor = (
  tool: Tool,
  input: unknown,
  context: ToolContext,
) => Promise<ToolResult>

type InternalToolExecutor = (
  tool: Tool,
  input: unknown,
  context: ToolContext,
) => Promise<RichToolExecutionResult>

/** Pi 工具的注册、权限判定、审批持久化与物理执行边界。 */
export class PiToolRuntime {
  private readonly tools = new Map<string, Tool>()
  private readonly executing = new Map<string, TelemetryContext>()

  constructor(
    private readonly store: SessionStore,
    tools: readonly Tool[] = [],
    private readonly catalog?: ToolCatalogPort,
    private readonly telemetry: TelemetryPort = NOOP_TELEMETRY,
    private readonly secretProvider?: ToolSecretProvider,
    private readonly extensions?: ExtensionToolPort,
  ) {
    for (const tool of tools) this.register(tool)
    this.register(createAutomationBlockTool())
    if (catalog) this.register(createMcpSearchTool(catalog))
  }

  /** 注册带稳定名称和版本的宿主工具；拒绝重复名称及已退役的扩展工具来源。 */
  register(tool: Tool): void {
    if (tool.definition.name.startsWith('extension/') || tool.definition.name.startsWith(EXTENSION_TOOL_PREFIX)) throw new Error('扩展工具必须由受管目录提供')
    if (this.tools.has(tool.definition.name)) {
      throw new Error(`Tool already registered: ${tool.definition.name}`)
    }
    this.tools.set(tool.definition.name, tool)
  }

  /** 返回已注册工具，用于恢复时按真实副作用类型判断能否重放。 */
  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  /** 仅真实的宿主 read 适配器可装配会话文件后端；扩展不能冒用同名能力。 */
  hasSessionFileReader(): boolean {
    const read = this.tools.get('read')
    return read !== undefined && isPiBuiltinTool(read) && read.supportsSessionFiles
  }

  /** 当前可声明并授权 read 受管 URI 时，MCP 才能交付文件而非裁剪正文。 */
  canDeliverMcpResultFile(config: RunContext['config']): boolean {
    return this.hasSessionFileReader() && canReadSessionFiles(config)
  }

  /** 返回所有内部稳定工具名，用于构建 Provider 协议名称映射。 */
  getNames(): string[] {
    return [...this.tools.keys()]
  }

  /** 普通执行直接发现已应用的 Host 目录；不触发激活，也不读取 Agent 策略。 */
  async snapshotExtensions(signal: AbortSignal): Promise<readonly ExtensionToolSnapshot[]> {
    return this.extensions ? this.extensions.prepareTools(signal) : []
  }

  /** 登记接管者身份和可见集合；实例引用按需取得，执行器物理退出时统一释放。 */
  retainExtensions(config: RunContext['config'], runId: string, sessionId: string): (() => void) | undefined {
    return config.extensionTools?.length ? this.extensions?.holdTools(config.extensionTools, { runId, sessionId, agentId: config.agentId }) : undefined
  }

  private fromExtension(snapshot: ExtensionToolSnapshot): Tool {
    const { name, description, parameters, effect, version } = snapshot
    return { definition: { name, description, parameters, effect }, version, defaultPolicy: 'ask',
      execute: async (input, context) => {
        if (!this.extensions || !context.runId) throw toolError('RUN_DEPENDENCY_CHANGED', 'Host 工具快照不可用')
        const startedAt = Date.now()
        const output = await this.extensions.invokeTool(snapshot, input as JsonObject, {
          runId: context.runId, toolCallId: context.toolCallId, deadline: Date.parse(context.deadline), signal: context.signal,
        })
        return { toolCallId: context.toolCallId, status: 'succeeded', output: typeof output === 'string' ? output : JSON.stringify(output),
          isTruncated: false, durationMs: Date.now() - startedAt }
      },
    }
  }

  /** 返回本次 Run 的稳定内部工具名。 */
  async getNamesForRun(context: RunContext): Promise<string[]> {
    const mcpTools = context.config.mcp && this.catalog
      ? await this.catalog.listForRun(context.config.mcp)
      : []
    return [...this.tools.keys(), ...(context.config.extensionTools ?? []).map((tool) => tool.name), ...mcpTools.map((tool) => tool.definition.name)]
  }

  /**
   * 过滤沙盒不支持的仅 Code Mode MCP 工具；若无剩余可直接声明的工具则返回 undefined，
   * 以便隐藏 mcp_search 避免向模型暴露空搜索目录。
   */
  async filterSandboxMcpSnapshot(snapshot: McpRunSnapshot): Promise<McpRunSnapshot | undefined> {
    if (!this.catalog) return undefined
    const handles = await this.catalog.listForRun(snapshot)
    const allowedNames = new Set(
      handles
        .filter((tool) => tool.directDeclarable !== false)
        .map((tool) => tool.definition.name),
    )
    const servers = snapshot.servers
      .map((server) => ({
        ...server,
        tools: server.tools.filter((tool) => allowedNames.has(tool.canonicalName)),
      }))
      .filter((server) => server.tools.length > 0)
    if (servers.length === 0) return undefined
    return { ...snapshot, servers }
  }

  /** 返回当前 Run 策略允许暴露给模型的工具。 */
  async list(context: RunContext): Promise<Array<Tool | McpToolHandle>> {
    const isSandbox = context.config.executionMode === 'sandbox'
    const enabled = new Set(context.config.resourceAccess.enabledTools)
    const policy = context.config.resourceAccess.toolPolicy
    const builtins = [...this.tools.values(), ...(isSandbox ? [] : (context.config.extensionTools ?? []).map((tool) => this.fromExtension(tool)))].filter((tool) => {
      if (isSandbox && (!isToolAllowedInSandbox(tool.definition.name, context) ||
          tool.definition.name === 'read' && !this.canDeliverMcpResultFile(context.config))) return false
      if (!isSandbox && (SANDBOX_TOOL_NAMES as readonly string[]).includes(tool.definition.name)) return false
      if (tool.definition.name === QUESTION_TOOL_NAME && context.config.execution.origin.kind !== 'local') return false
      if (tool.definition.name === AUTOMATION_BLOCK_TOOL && context.config.execution.origin.kind !== 'automation') return false
      if (tool.definition.name === MCP_SEARCH_TOOL_NAME) return Boolean(context.config.mcp)
      if (!enabled.has(tool.definition.name)) return false
      return resolvePolicy(tool, policy[tool.definition.name], resolveAccessPolicy(context).mode) !== 'deny'
    })
    if (!context.config.mcp || !this.catalog) return builtins
    const mcpTools = await this.catalog.listForRun(context.config.mcp)
    return [
      ...builtins,
      ...(isSandbox ? mcpTools.filter((tool) => tool.directDeclarable !== false) : mcpTools),
    ]
  }

  /** 校验快照中的工具均存在并返回真实版本。 */
  getVersions(names: readonly string[], extensions: readonly ExtensionToolSnapshot[] = []): Record<string, string> {
    const versions: Record<string, string> = {}
    for (const name of names) {
      const tool = this.tools.get(name) ?? extensions.find((item) => item.name === name)
      if (!tool) throw toolError('TOOL_NOT_FOUND', `Tool is not registered: ${name}`)
      if (!tool.version) throw toolError('TOOL_VERSION_MISSING', `Tool has no version: ${name}`)
      versions[name] = tool.version
    }
    return versions
  }

  /** 执行已准备并登记的参数；只严格校验，不在审批前后转换既有调用身份。 */
  async invoke(
    call: ToolCall,
    context: RunContext,
    executor?: ToolExecutor,
  ): Promise<ToolDispatch> {
    const current = this.telemetry.currentContext()
    const ancestor = context.parentToolCallId ? this.executing.get(`${context.runId}:${context.parentToolCallId}`) : undefined
    const parent = ancestor?.traceId === current?.traceId ? ancestor : current
    const attributes = { 'keiko.agent.id': context.config.agentId, 'keiko.session.id': context.sessionId,
      'keiko.run.id': context.runId, 'keiko.tool.call_id': call.toolCallId, 'keiko.tool.name': call.name,
      ...(context.parentToolCallId ? { 'keiko.tool.parent_call_id': context.parentToolCallId } : {}) }
    const authorize = this.telemetry.startSpan('keiko.tool.authorize', { scope: '@keiko/pi-runtime', parent: parent ?? null, attributes })
    const runTool: InternalToolExecutor = executor
      ? async (tool, input, toolContext) => ({ result: await executor(tool, input, toolContext) })
      : async (tool, input, toolContext) => isRichTool(tool)
          ? tool.executeRich(input, toolContext)
          : { result: await tool.execute(input, toolContext) }
    const execute: InternalToolExecutor = async (tool, input, toolContext) => {
      authorize.end()
      const span = this.telemetry.startSpan('keiko.tool.execute', { scope: '@keiko/pi-runtime', parent: parent ?? null, attributes,
        links: ancestor && ancestor.traceId !== parent?.traceId ? [ancestor] : undefined })
      const identity = `${context.runId}:${call.toolCallId}`, observation = span.context()
      if (observation) this.executing.set(identity, observation)
      try {
        const outcome = await span.run(() => runTool(tool, input, toolContext))
        span.end(outcome.result.status === 'failed' && outcome.result.errorCode !== 'TOOL_CANCELLED' ? 'ERROR' : 'UNSET', outcome.result.errorCode)
        return outcome
      } catch (error) { span.end('ERROR', 'TOOL_EXECUTION_FAILED'); throw error }
      finally { if (this.executing.get(identity) === observation) this.executing.delete(identity) }
    }
    try {
      while (true) {
        const snapshot = context.accessControl?.snapshot()
        // 每次尝试使用固定快照，运行中的工具不跟随之后的权限切换。
        const attempt = snapshot ? { ...context, accessPolicy: snapshot.policy, accessPolicyRevision: snapshot.revision,
          config: { ...context.config, accessPolicy: snapshot.policy } } : context
        try {
          const dispatch = await authorize.run(() => this.invokeAuthorized(call, attempt, execute, authorize, parent))
          authorize.end(dispatch.type === 'result' && dispatch.result.status === 'failed' && dispatch.result.errorCode !== 'TOOL_CANCELLED' ? 'ERROR' : 'UNSET', dispatch.type === 'result' ? dispatch.result.errorCode : undefined)
          return dispatch
        } catch (error) {
          if (!(error instanceof AccessPolicyChanged)) throw error
        }
      }
    } catch (error) { authorize.end('ERROR', 'TOOL_AUTHORIZATION_FAILED'); throw error }
    finally { authorize.end() }
  }

  /** 策略与意图持久化完成前，不能创建物理执行区间。 */
  private async invokeAuthorized(call: ToolCall, context: RunContext, executor: InternalToolExecutor, authorize: TelemetrySpanHandle, parent?: TelemetryContext): Promise<ToolDispatch> {
    const startedAt = Date.now()
    const isSandbox = context.config.executionMode === 'sandbox'
    if (isSandbox && !isToolAllowedInSandbox(call.name, context)) {
      return result(call.toolCallId, `Tool is not allowed in sandbox mode: ${call.name}`, 'TOOL_DENIED', startedAt)
    }
    if (!isSandbox && (SANDBOX_TOOL_NAMES as readonly string[]).includes(call.name)) {
      return result(call.toolCallId, `Sandbox tool cannot run in host mode: ${call.name}`, 'TOOL_DENIED', startedAt)
    }
    const unattended = context.config.execution.origin.kind === 'automation'
    if (call.name === QUESTION_TOOL_NAME && (context.parentToolCallId || context.config.execution.origin.kind !== 'local')) {
      return result(call.toolCallId, 'Live questions are only available in an interactive local run, outside Code Mode', 'QUESTION_FORBIDDEN', startedAt)
    }
    if (toolDispatchStopped(context)) return result(call.toolCallId, 'Tool was not dispatched', 'TOOL_CANCELLED', startedAt)
    await this.store.assertSessionUsable(context.sessionId)
    if (call.name === AUTOMATION_BLOCK_TOOL) {
      if (!unattended || context.parentToolCallId) {
        return result(call.toolCallId, 'Report a blocker directly, only in an unattended run', 'TOOL_DENIED', startedAt)
      }
      const message = (await this.store.getMessagesByRun(context.runId)).findLast((item) => item.role === 'assistant')
      if (message?.toolCalls?.length !== 1 || message.toolCalls[0]?.toolCallId !== call.toolCallId || message.toolCalls[0]?.name !== call.name) {
        return result(call.toolCallId, 'Report a blocker as the only call in a complete assistant turn', 'TOOL_ARGUMENT_INVALID', startedAt)
      }
    }

    // 模式放宽只能取代未决审批，不能覆盖明确拒绝、取消或已过期的原决策。
    let previousApproval = await this.store.getApprovalByToolCall(context.runId, call.toolCallId)
    if (previousApproval?.status === 'pending' && Date.now() >= Date.parse(previousApproval.expiresAt)) {
      previousApproval = await this.store.expireApprovalAtomic(previousApproval.id, new Date().toISOString())
    }
    if (previousApproval?.status === 'rejected') {
      return result(call.toolCallId, 'Tool denied by operator', 'TOOL_DENIED', startedAt)
    }
    if (previousApproval?.status === 'cancelled') {
      return result(call.toolCallId, 'Approval was cancelled', 'TOOL_CANCELLED', startedAt)
    }
    if (previousApproval?.status === 'expired') {
      return result(call.toolCallId, 'Approval expired', 'APPROVAL_TIMEOUT', startedAt)
    }

    const mcpSnapshot = context.config.mcp
    const mcpTool = mcpSnapshot && this.catalog
      ? (await this.catalog.listForRun(mcpSnapshot)).find((item) => item.definition.name === call.name)
      : undefined
    if (isSandbox && mcpTool && mcpTool.directDeclarable === false) {
      return result(call.toolCallId, 'Code Mode-only MCP tools are not supported in sandbox mode', 'TOOL_DENIED', startedAt)
    }
    const extension = isSandbox ? undefined : context.config.extensionTools?.find((item) => item.name === call.name)
    const tool = this.tools.get(call.name) ?? mcpTool ?? (extension && this.fromExtension(extension))
    const access = context.config.resourceAccess
    const isMcpSearch = call.name === MCP_SEARCH_TOOL_NAME && Boolean(mcpSnapshot)
    if (!tool || (!mcpTool && !isMcpSearch && !access.enabledTools.includes(call.name))) {
      if (mcpSnapshot && this.catalog && hasMcpTool(mcpSnapshot, call.name)) {
        try {
          await this.catalog.validateForCall(mcpSnapshot, call.name)
        } catch (error) {
          return result(
            call.toolCallId,
            error instanceof Error ? error.message : String(error),
            (error as { code?: string }).code ?? 'MCP_TOOL_NOT_FOUND',
            startedAt,
          )
        }
      }
      return result(call.toolCallId, `Tool is not available: ${call.name}`, 'TOOL_NOT_FOUND', startedAt)
    }
    const invocation = await this.store.getToolInvocation(context.runId, call.toolCallId)
    if (invocation?.toolVersion != null && invocation.toolVersion !== tool.version) {
      return result(call.toolCallId, 'Tool version changed; submit a new tool call',
        previousApproval ? 'APPROVAL_CONTEXT_CHANGED' : 'TOOL_VERSION_CHANGED', startedAt)
    }
    if (invocation?.effect != null && invocation.effect !== tool.definition.effect) {
      return result(call.toolCallId, 'Tool effect changed; submit a new tool call',
        previousApproval ? 'APPROVAL_CONTEXT_CHANGED' : 'TOOL_CALL_CONFLICT', startedAt)
    }
    let policy: 'allow' | 'ask' | 'deny'
    try {
      if (mcpTool && mcpSnapshot && this.catalog) {
        await this.catalog.validateForCall(mcpSnapshot, call.name)
        policy = resolveAccessPolicy(context).mode === 'full' ? 'allow' : 'ask'
      } else if (isMcpSearch) {
        policy = 'allow'
      } else {
        policy = resolvePolicy(tool as Tool, access.toolPolicy[call.name], resolveAccessPolicy(context).mode)
      }
    } catch (error) {
      return result(
        call.toolCallId,
        error instanceof Error ? error.message : String(error),
        (error as { code?: string }).code ?? 'TOOL_POLICY_INVALID',
        startedAt,
      )
    }
    if (policy === 'deny') {
      const authorization = this.createAuthorizationDecision(call, context, 'tool_policy', undefined, 'deny', ['tool_policy_deny'])
      await this.admitAccess(context, () => this.recordToolInvocation(context, {
        runId: context.runId,
        toolCallId: call.toolCallId,
        name: call.name,
        arguments: call.arguments,
        status: 'pending',
        authorization,
      }, this.authorizationEvent(context, call, authorization)))
      return result(call.toolCallId, `Tool denied by policy: ${call.name}`, 'TOOL_DENIED', startedAt)
    }

    let input: unknown
    try {
      input = JSON.parse(call.arguments || '{}')
    } catch {
      return result(
        call.toolCallId,
        'TOOL_ARGUMENT_INVALID: "/" (json): malformed tool arguments JSON',
        'TOOL_ARGUMENT_INVALID',
        startedAt,
      )
    }
    let secretBindings: readonly SecretBinding[] = []
    if (isPlainObject(input) && Object.hasOwn(input, 'secretBindings')) {
      if (isSandbox) return result(call.toolCallId, 'Secret bindings are disabled in sandbox mode', 'SECRET_BINDING_FORBIDDEN', startedAt)
      if (extension) return result(call.toolCallId, 'Secret bindings are only supported by MCP tools', 'SECRET_BINDING_FORBIDDEN', startedAt)
      try {
        secretBindings = parseSecretBindings(input.secretBindings)
        input = { ...input }
        delete (input as Record<string, unknown>).secretBindings
      } catch (error) {
        return result(call.toolCallId, error instanceof Error ? error.message : 'Invalid secret bindings', 'TOOL_ARGUMENT_INVALID', startedAt)
      }
    }
    if (secretBindings.length > 0 && !supportsSecretBindings(call.name)) {
      return result(call.toolCallId, 'Secret bindings are only supported by MCP tools', 'SECRET_BINDING_FORBIDDEN', startedAt)
    }
    const requiresSecretApproval = secretBindings.length > 0 ||
      (VAULT_WRITE_TOOL_NAMES as readonly string[]).includes(call.name)
    if (requiresSecretApproval) policy = 'ask'
    if (secretBindings.length === 0) {
      try {
        assertToolArgumentsValid(tool.definition.parameters, input)
        if (extension) {
          assertJsonValue(input)
          if (!validateExtensionValue(extension.parameters, input)) throw toolError('TOOL_ARGUMENT_INVALID', 'Invalid extension tool arguments')
        }
      } catch (error) {
        return result(
          call.toolCallId,
          toolArgumentErrorMessage(error),
          'TOOL_ARGUMENT_INVALID',
          startedAt,
        )
      }
    }
    if (isShellTool(call.name)) {
      const timeout = (input as Record<string, unknown>).timeout
      if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0)) {
        return result(call.toolCallId, 'Shell timeout must be a finite positive number of seconds', 'TOOL_ARGUMENT_INVALID', startedAt)
      }
    }
    if (
      call.name === 'bash' &&
      (resolveAccessPolicy(context).mode) === 'auto' &&
      access.toolPolicy[call.name] === undefined &&
      isSafeBashCommand(input, context)
    ) {
      policy = 'allow'
    }
    const requestedPath = call.name === 'read' && isPlainObject(input) ? input.path : undefined
    const managedRead = isSessionFileTarget(requestedPath)
    if (call.name === 'read' && (managedRead || isSandbox)) {
      if (!managedRead || !this.canDeliverMcpResultFile(context.config)) {
        return result(call.toolCallId, 'This run cannot read the requested file', 'TOOL_DENIED', startedAt)
      }
      if (typeof requestedPath !== 'string' || !parseSessionFilePath(requestedPath)) {
        return result(call.toolCallId, 'Use the exact session-file:/<fileId> from fileRef.path', 'TOOL_ARGUMENT_INVALID', startedAt)
      }
    }
    const inspectedResource: ResourceBoundaryInspection | undefined = managedRead
      ? { reasons: [], action: 'read', targets: [requestedPath as string] }
      : inspectResourceBoundary(call.name, input, context)
    const resourceApproval = resolveAccessPolicy(context).mode === 'full'
      ? inspectedResource?.reasons.includes('skill_bundle_read_only') ? inspectedResource : undefined
      : inspectedResource
    if (resourceApproval?.hardError) {
      const authorization = this.createAuthorizationDecision(call, context, 'hard_constraint', undefined, 'deny', resourceApproval.reasons)
      await this.admitAccess(context, () => this.recordToolInvocation(context, {
        runId: context.runId,
        toolCallId: call.toolCallId,
        name: call.name,
        arguments: call.arguments,
        status: 'pending',
        authorization,
      }, this.authorizationEvent(context, call, authorization)))
      return result(call.toolCallId, resourceApproval.hardError.message, resourceApproval.hardError.code, startedAt)
    }
    const snapshotVersion = context.config.toolVersions[call.name]
    if (!mcpTool && !isMcpSearch && snapshotVersion !== tool.version) {
      return result(
        call.toolCallId,
        `Tool version changed for ${call.name}: expected ${snapshotVersion ?? 'missing'}, got ${tool.version}`,
        'TOOL_VERSION_CHANGED',
        startedAt,
      )
    }
    if (extension) {
      if (context.signal.aborted) return result(call.toolCallId, 'Tool execution cancelled', 'TOOL_CANCELLED', startedAt)
      if (invocation && (invocation.name !== call.name || invocation.arguments !== call.arguments ||
          (invocation.parentToolCallId ?? undefined) !== context.parentToolCallId || !['pending', 'waiting_approval'].includes(invocation.status))) {
        return result(call.toolCallId, 'Extension invocation no longer matches the pending call', 'TOOL_CALL_CONFLICT', startedAt)
      }
      try {
        if (!this.extensions) throw toolError('RUN_DEPENDENCY_CHANGED', 'Extension host unavailable')
        this.extensions.retainTool(extension, context.runId)
      } catch {
        return result(call.toolCallId, 'Extension instance is no longer available', 'RUN_DEPENDENCY_CHANGED', startedAt)
      }
    }
    if (policy === 'ask' || resourceApproval?.requiresApproval) {
      const approval = await this.resolveApproval(call, tool, context, {
        action: resourceApproval?.action ?? tool.definition.effect,
        targets: resourceApproval?.targets,
      })
      if (approval.type === 'approval_required') return approval
      if (approval.result) return { type: 'result', result: approval.result }
    }

    const executionApproval = await this.store.getApprovalByToolCall(context.runId, call.toolCallId)
    const approvedId = executionApproval?.status === 'approved' ? executionApproval.id : undefined
    let secrets: readonly string[] = []
    if (secretBindings.length > 0) {
      const approvalId = approvedId
      if (!this.secretProvider || !approvalId) {
        return result(call.toolCallId, 'Secret injection requires an approved vault request', 'VAULT_SECRET_INPUT_REQUIRED', startedAt)
      }
      try {
        const injected = await this.secretProvider.injectSecrets(input, secretBindings, { approvalId, runId: context.runId, toolCallId: call.toolCallId })
        input = injected.input
        secrets = injected.secrets
        assertToolArgumentsValid(tool.definition.parameters, input)
        const injectedResource = inspectResourceBoundary(call.name, input, context)
        if (injectedResource?.hardError) {
          return result(call.toolCallId, redactSecrets(injectedResource.hardError.message, secrets), injectedResource.hardError.code, startedAt)
        }
        if (injectedResource?.requiresApproval && (
          injectedResource.action !== resourceApproval?.action ||
          JSON.stringify(injectedResource.targets) !== JSON.stringify(resourceApproval?.targets)
        )) {
          return result(call.toolCallId, 'Secret injection changed the approved resource boundary', 'APPROVAL_CONTEXT_CHANGED', startedAt)
        }
      } catch (error) {
        return result(call.toolCallId, redactSecrets(error instanceof Error ? error.message : 'Secret injection failed', secrets),
          (error as { code?: string }).code ?? 'VAULT_UNAVAILABLE', startedAt)
      }
    }

    if (mcpTool && mcpSnapshot && this.catalog) {
      return this.invokeMcp(call, input, context, mcpSnapshot, mcpTool, startedAt, authorize, parent, secrets, approvedId)
    }

    if (extension) {
      // 按需激活不持会话权限锁；等待期间模式变化，由后续 admitAccess 重新授权。
      if (policy === 'ask' && !approvedId) return result(call.toolCallId, 'Approval is no longer valid', 'APPROVAL_CONTEXT_CHANGED', startedAt)
      if (context.accessControl && context.accessControl.snapshot().revision !== context.accessPolicyRevision) throw new AccessPolicyChanged()
      try { await this.extensions!.activateTool(extension, context.runId, context.signal) }
      catch {
        return context.signal.aborted
          ? result(call.toolCallId, 'Tool preparation cancelled', context.signal.reason === 'tool-timeout' ? 'TOOL_TIMEOUT' : 'TOOL_CANCELLED', startedAt)
          : result(call.toolCallId, 'Extension activation could not be verified', 'RUN_DEPENDENCY_CHANGED', startedAt)
      }
    }

    // running 是内置工具和扩展工具的持久化执行边界。
    const authorization = this.createAuthorizationDecision(
      call,
      context,
      resolveAccessPolicy(context).mode === 'full' && !requiresSecretApproval
        ? 'full_mode'
        : policy === 'ask' || Boolean(resourceApproval?.requiresApproval) ? 'human_approval' : 'auto_mode',
      resolveAccessPolicy(context).mode === 'full' && !requiresSecretApproval
        ? undefined : approvedId,
    )
    const admission = await this.admitAccess(context, async (): Promise<ToolDispatch | undefined> => {
      if (toolDispatchStopped(context)) return result(call.toolCallId, 'Tool was not dispatched', 'TOOL_CANCELLED', startedAt)
      if (extension) {
        let current = await this.store.getApprovalByToolCall(context.runId, call.toolCallId)
        if (current?.status === 'pending' && Date.now() >= Date.parse(current.expiresAt)) {
          current = await this.store.expireApprovalAtomic(current.id, new Date().toISOString())
          if (!current || current.status === 'pending') return result(call.toolCallId, 'Approval expired', 'APPROVAL_TIMEOUT', startedAt)
        }
        if (current?.status === 'rejected') return result(call.toolCallId, 'Tool denied by operator', 'TOOL_DENIED', startedAt)
        if (current?.status === 'expired') return result(call.toolCallId, 'Approval expired', 'APPROVAL_TIMEOUT', startedAt)
        if (current?.status === 'cancelled' || context.signal.aborted) return result(call.toolCallId, 'Tool execution cancelled', 'TOOL_CANCELLED', startedAt)
        if (policy === 'ask' && (current?.status !== 'approved' || current.id !== approvedId)) {
          return result(call.toolCallId, 'Approval is no longer valid', 'APPROVAL_CONTEXT_CHANGED', startedAt)
        }
        if (context.toolDeadline && Date.now() >= Date.parse(context.toolDeadline)) return result(call.toolCallId, 'Tool preparation timed out', 'TOOL_TIMEOUT', startedAt)
      }
      await this.recordToolInvocation(context, {
        runId: context.runId,
        toolCallId: call.toolCallId,
        parentToolCallId: context.parentToolCallId,
        name: call.name,
        arguments: call.arguments,
        status: 'running',
        authorization,
      }, this.authorizationEvent(context, call, authorization))
      if (extension) {
        // 终态或取消中的 Run 可能静默跳过写入；不能仅凭写入 Promise 完成就分发。
        const saved = await this.store.getToolInvocation(context.runId, call.toolCallId)
        if (saved?.status !== 'running' || saved.name !== call.name || saved.arguments !== call.arguments ||
            saved.toolVersion !== extension.version || saved.extensionProvider?.extensionId !== extension.extensionId ||
            saved.extensionProvider.toolId !== extension.toolId || saved.extensionProvider.effect !== extension.effect) {
          return result(call.toolCallId, 'Extension dispatch was not admitted', 'TOOL_CANCELLED', startedAt)
        }
      }
      return undefined
    })
    if (admission) return admission
    if (context.signal.aborted) {
      return result(call.toolCallId, 'Tool execution cancelled', 'TOOL_CANCELLED', startedAt)
    }

    try {
      // 意图持久化后的最终分发门禁，防止审批或异步准备期间会话已过期。
      await this.store.assertSessionUsable(context.sessionId)
      if (toolDispatchStopped(context)) return result(call.toolCallId, 'Tool was not dispatched', 'TOOL_CANCELLED', startedAt)
      if (call.name === QUESTION_TOOL_NAME) {
        const question = await this.store.createQuestionAtomic({ runId: context.runId, toolCallId: call.toolCallId, questions: parseQuestionItems(input) })
        return { type: 'input_required', question }
      }
      context.onToolDispatched?.()
      const outcome = await executor(tool as Tool, input, {
        runConfig: context.config,
        agentId: context.config.agentId,
        runId: context.runId,
        sessionId: context.sessionId,
        workingDirectory: context.config.workingDirectory.path,
        allowedRoots: access.allowedRoots,
        excludedRoots: access.excludedRoots,
        accessMode: resolveAccessPolicy(context).mode,
        autoAllowedRoots: access.autoAllowedRoots,
        excludedRootExceptions: access.excludedRootExceptions,
        approvalGranted: policy === 'ask' || Boolean(resourceApproval?.requiresApproval),
        approvalId: approvedId,
        environmentRef: access.environmentRef,
        mcpSnapshot: context.config.mcp,
        skillResources: context.skillResources,
        isPublishedSkillPath: context.skillBundlePathGuard,
        toolCallId: call.toolCallId,
        deadline: context.toolDeadline ?? new Date(Date.now() + resolveToolTimeoutMs(context.config.limits.toolTimeoutMs, call)).toISOString(),
        maxOutputBytes: context.config.limits.maxToolOutputBytes,
        ...(secrets.length > 0 ? { redactSecrets: (value: string) => redactSecrets(value, secrets) } : {}),
        signal: context.signal,
      })
      const truncated = truncate(redactToolResult(outcome.result, secrets), context.config.limits.maxToolOutputBytes, startedAt)
      const sanitizedContent = sanitizeRichContent(outcome.content, truncated, secrets, context.config.limits.maxToolOutputBytes)
      return { type: 'result', result: truncated, ...(sanitizedContent ? { content: sanitizedContent } : {}) }
    } catch (error) {
      const failed = result(
        call.toolCallId,
        redactSecrets(`Tool execution failed: ${error instanceof Error ? error.message : String(error)}`, secrets),
        (error as { code?: string }).code ?? 'TOOL_EXECUTION_FAILED',
        startedAt,
      )
      const fileChange = getToolFileChange(error)
      if (fileChange && failed.type === 'result') {
        failed.result.fileChange = redactFileChange(fileChange, secrets)
      }
      return failed
    }
  }

  /** MCP 网络准备不持权限门禁；running 意图前复核修订，过时准备由 finally 释放后重判。 */
  private async invokeMcp(
    call: ToolCall,
    input: unknown,
    context: RunContext,
    snapshot: McpRunSnapshot,
    tool: McpToolHandle,
    startedAt: number,
    authorize: TelemetrySpanHandle,
    parent: TelemetryContext | undefined,
    secrets: readonly string[],
    approvalId?: string,
  ): Promise<ToolDispatch> {
    let span: TelemetrySpanHandle | undefined
    let prepared: PreparedMcpCall | undefined
    let dispatched = false
    try {
      if (toolDispatchStopped(context)) return result(call.toolCallId, 'MCP tool was not dispatched', 'TOOL_CANCELLED', startedAt)
      const ready = prepared = await tool.prepare(input, this.createToolContext(call, context, approvalId))
      if (context.signal.aborted) {
        return result(call.toolCallId, 'Tool execution cancelled', 'TOOL_CANCELLED', startedAt)
      }
      await this.catalog!.validateForCall(snapshot, call.name)
      const admission = await this.admitAccess(context, async (): Promise<ToolDispatch | undefined> => {
        const existingApproval = await this.store.getApprovalByToolCall(context.runId, call.toolCallId)
        const hasInjectedSecrets = secrets.length > 0
        if ((resolveAccessPolicy(context).mode === 'full' && !hasInjectedSecrets) || existingApproval?.status === 'approved') {
          // 已有批准覆盖本次快照/实时 ask；仍保留第二次实时校验的其余门禁结果。
        } else {
          const approval = await this.resolveApprovalWithinAdmission(call, tool, context)
          if (approval.type === 'approval_required') return approval
          if (approval.result) return { type: 'result', result: approval.result }
        }
        if (toolDispatchStopped(context)) {
          const timedOut = context.signal.reason === 'tool-timeout'
          return result(
            call.toolCallId,
            timedOut ? 'MCP tool preparation timed out before dispatch' : 'Tool execution cancelled',
            timedOut ? 'TOOL_TIMEOUT' : 'TOOL_CANCELLED',
            startedAt,
          )
        }
        const authorization = this.createAuthorizationDecision(
          call,
          context,
          resolveAccessPolicy(context).mode === 'full' && !hasInjectedSecrets ? 'full_mode' : 'human_approval',
          hasInjectedSecrets ? approvalId : undefined,
        )
        await this.recordToolInvocation(context, {
          runId: context.runId,
          toolCallId: call.toolCallId,
          name: call.name,
          arguments: call.arguments,
          status: 'running',
          toolVersion: tool.version,
          authorization,
          mcpServerId: ready.serverId,
          mcpCredentialVersion: ready.credentialVersion,
          mcpConfigFingerprint: ready.configFingerprint,
        }, this.authorizationEvent(context, call, authorization))
        const persisted = await this.store.getToolInvocation(context.runId, call.toolCallId)
        if (
          persisted?.status !== 'running' ||
          persisted.mcpServerId !== ready.serverId ||
          persisted.mcpCredentialVersion !== ready.credentialVersion ||
          persisted.mcpConfigFingerprint !== ready.configFingerprint
        ) {
          return result(call.toolCallId, 'MCP call was cancelled before dispatch', 'TOOL_CANCELLED', startedAt)
        }
        await this.store.assertSessionUsable(context.sessionId)
        return undefined
      })
      if (admission) return admission
      if (toolDispatchStopped(context)) return result(call.toolCallId, 'MCP tool was not dispatched', 'TOOL_CANCELLED', startedAt)
      dispatched = true
      authorize.end()
      span = this.telemetry.startSpan('keiko.tool.execute', { scope: '@keiko/pi-runtime', kind: 'CLIENT', parent: parent ?? null,
        attributes: { 'keiko.agent.id': context.config.agentId, 'keiko.session.id': context.sessionId, 'keiko.run.id': context.runId,
          'keiko.tool.call_id': call.toolCallId, 'keiko.tool.name': call.name } })
      const execution = await span.run(() => {
        context.onToolDispatched?.()
        return ready.dispatch(secrets, context.onMcpFileDelivery)
      })
      span.end(execution.result.status === 'failed' ? 'ERROR' : 'UNSET', execution.result.errorCode)
      prepared = undefined
      if (execution.stagedFiles?.length) {
        // MCP 已联合脱敏并按完整交付包限额；再次替换或截断会破坏宿主生成的引用。
        return { type: 'result', result: { ...execution.result, durationMs: Date.now() - startedAt,
          stagedFileIds: execution.stagedFiles.map((file) => file.fileId) }, content: execution.content }
      }
      if (execution.result.errorCode === 'MCP_RESULT_DELIVERY_FAILED' || execution.result.errorCode === 'ATTACHMENT_STORAGE_FULL') {
        // 固定短诊断不属于结果正文预算，即使预算为零也要说明远端已返回、文件未保存。
        return { type: 'result', result: { ...execution.result, durationMs: Date.now() - startedAt } }
      }
      return {
        type: 'result',
        result: truncate(redactToolResult(execution.result, secrets), context.config.limits.maxToolOutputBytes, startedAt),
        content: execution.content?.map((item) => item.type === 'text' ? { ...item, text: redactSecrets(item.text, secrets) } : item),
      }
    } catch (error) {
      if (error instanceof AccessPolicyChanged) throw error
      const errorCode = (error as { code?: string }).code
      span?.end('ERROR', errorCode ?? 'MCP_SERVER_UNAVAILABLE')
      const code = dispatched && errorCode !== 'MCP_RESULT_UNSUPPORTED'
        ? 'TOOL_OUTCOME_UNKNOWN'
        : errorCode ?? 'MCP_SERVER_UNAVAILABLE'
      return result(
        call.toolCallId,
        dispatched && code === 'TOOL_OUTCOME_UNKNOWN'
          ? 'MCP request outcome is unknown and will not be replayed'
          : redactSecrets(error instanceof Error ? error.message : String(error), secrets),
        code,
        startedAt,
      )
    } finally {
      span?.end()
      await prepared?.dispose()
    }
  }

  /** 审批创建及 running 意图与权限切换共用会话门禁，不能持锁执行工具或准备网络。 */
  private async admitAccess<T>(context: RunContext, operation: () => Promise<T>): Promise<T> {
    if (!context.accessControl) return operation()
    const admitted = await context.accessControl.admit(context.accessPolicyRevision!, operation)
    if (!admitted.accepted) throw new AccessPolicyChanged()
    return admitted.value
  }

  /** 首次确认版本和扩展身份随调用保存，后续配置变化不能改写调用事实。 */
  private recordToolInvocation(
    context: RunContext,
    record: Parameters<SessionStore['recordToolInvocation']>[0],
    event?: Parameters<SessionStore['recordToolInvocation']>[1],
  ): Promise<void> {
    const toolVersion = record.toolVersion ?? context.config.toolVersions[record.name] ?? this.tools.get(record.name)?.version ?? null
    const extension = context.config.extensionTools?.find((tool) => tool.name === record.name)
    const effect = record.effect ?? extension?.effect ?? this.tools.get(record.name)?.definition.effect ??
      (record.name.startsWith('mcp/') ? 'execute' : null)
    const extensionProvider = extension ? { kind: 'extension' as const, extensionId: extension.extensionId, toolId: extension.toolId, effect: extension.effect } : undefined
    return this.store.recordToolInvocation({ ...record, toolVersion, effect, extensionProvider }, event)
  }

  private createToolContext(call: ToolCall, context: RunContext, approvalId?: string): ToolContext {
    const access = context.config.resourceAccess
    return {
      runConfig: context.config,
      agentId: context.config.agentId,
      runId: context.runId,
      sessionId: context.sessionId,
      workingDirectory: context.config.workingDirectory.path,
      allowedRoots: access.allowedRoots,
      excludedRoots: access.excludedRoots,
      accessMode: resolveAccessPolicy(context).mode,
      autoAllowedRoots: access.autoAllowedRoots,
      excludedRootExceptions: access.excludedRootExceptions,
      approvalGranted: approvalId !== undefined,
      approvalId,
      environmentRef: access.environmentRef,
      mcpSnapshot: context.config.mcp,
      ...(this.canDeliverMcpResultFile(context.config) ? { mcpResultFileDelivery: true } : {}),
      skillResources: context.skillResources,
      isPublishedSkillPath: context.skillResources ? context.skillBundlePathGuard : undefined,
      toolCallId: call.toolCallId,
      deadline: context.toolDeadline ?? new Date(Date.now() + resolveToolTimeoutMs(context.config.limits.toolTimeoutMs, call)).toISOString(),
      maxOutputBytes: context.config.limits.maxToolOutputBytes,
      signal: context.signal,
    }
  }

  private createAuthorizationDecision(
    call: ToolCall,
    context: RunContext,
    source: AuthorizationDecision['source'],
    approvalId?: string,
    action: AuthorizationDecision['action'] = 'allow',
    reasons?: readonly string[],
  ): AuthorizationDecision {
    const mode = resolveAccessPolicy(context).mode
    return {
      requestHash: crypto.createHash('sha256').update(`${call.name}\n${canonicalArguments(call.arguments)}`).digest('hex'),
      mode,
      action,
      source,
      reasons: reasons ?? (source === 'full_mode'
        ? ['full_access_mode']
        : source === 'auto_mode' ? ['auto_access_scope'] : ['human_approval']),
      rulesVersion: resolveAccessPolicy(context).rulesVersion,
      ...(approvalId ? { approvalId } : {}),
    }
  }

  private authorizationEvent(
    context: RunContext,
    call: ToolCall,
    authorization: AuthorizationDecision,
  ) {
    return {
      runId: context.runId,
      seq: 0,
      type: 'tool.authorization' as const,
      timestamp: new Date().toISOString(),
      data: {
        toolCallId: call.toolCallId,
        toolName: call.name,
        parentToolCallId: context.parentToolCallId,
        mode: authorization.mode,
        action: authorization.action,
        source: authorization.source,
        reasons: authorization.reasons,
        ...(authorization.approvalId ? { approvalId: authorization.approvalId } : {}),
      },
    }
  }

  private async resolveApproval(
    call: ToolCall,
    tool: Pick<Tool, 'definition' | 'version'>,
    context: RunContext,
    authorization?: { action: 'read' | 'write' | 'list' | 'search' | 'traverse' | 'execute'; targets?: readonly string[] },
  ): Promise<{ type: 'continue'; result?: ToolResult } | { type: 'approval_required'; approvalId: string }> {
    return this.admitAccess(context, () => this.resolveApprovalWithinAdmission(call, tool, context, authorization))
  }

  /** 已持有权限门禁时创建或恢复审批，避免切到 Full 后仍插入旧 Auto 审批。 */
  private async resolveApprovalWithinAdmission(
    call: ToolCall,
    tool: Pick<Tool, 'definition' | 'version'>,
    context: RunContext,
    authorization: {
      action: 'read' | 'write' | 'list' | 'search' | 'traverse' | 'execute'
      targets?: readonly string[]
    } = { action: tool.definition.effect },
  ): Promise<{ type: 'continue'; result?: ToolResult } | { type: 'approval_required'; approvalId: string }> {
    if (context.config.execution.origin.kind === 'automation') {
      const denial = this.createAuthorizationDecision(call, context, 'hard_constraint', undefined, 'deny', ['automation_cannot_wait_for_approval'])
      await this.recordToolInvocation(context, {
        runId: context.runId, toolCallId: call.toolCallId, parentToolCallId: context.parentToolCallId,
        name: call.name, toolVersion: tool.version, arguments: call.arguments, status: 'pending', authorization: denial,
      }, this.authorizationEvent(context, call, denial))
      return { type: 'continue', result: failedResult(call.toolCallId,
        'This action was not executed: it requires live approval. Use an already authorized alternative, omit an optional step, or report a blocker. Do not bypass this restriction.',
        AUTOMATION_APPROVAL_REQUIRED) }
    }
    // 审批通过调用记录引用工具身份；创建审批前必须先登记调用及固定版本。
    await this.recordToolInvocation(context, {
      runId: context.runId, toolCallId: call.toolCallId, parentToolCallId: context.parentToolCallId,
      name: call.name, toolVersion: tool.version, arguments: call.arguments, status: 'pending',
    })
    let existing = await this.store.getApprovalByToolCall(context.runId, call.toolCallId)
    if (existing) {
      if ((existing.status === 'pending' || existing.status === 'approved') &&
          ((existing.argumentsSummary.startsWith('secretBindings:') &&
            !parseSecretBindingApprovalSummary(existing.argumentsSummary)) ||
           ((VAULT_WRITE_TOOL_NAMES as readonly string[]).includes(call.name) &&
            !parseVaultWriteApprovalSummary(call.name, existing.argumentsSummary)))) {
        return { type: 'continue', result: failedResult(call.toolCallId,
          'Vault approval parameters are incomplete; reject this request and submit a new tool call', 'APPROVAL_CONTEXT_CHANGED') }
      }
      // 恢复采用当前工具定义，原审批不能授权已变化的版本或副作用范围。
      if (existing.toolVersion !== tool.version ||
          existing.authorizationRequest.action && existing.authorizationRequest.action !== authorization.action) {
        return { type: 'continue', result: failedResult(call.toolCallId,
          'Tool approval context changed; submit a new tool call for current approval', 'APPROVAL_CONTEXT_CHANGED') }
      }
      // recordToolInvocation 已核对工具名称和完整参数，审批沿用固定调用身份。
      if (
        existing.authorizationRequest.targets &&
        authorization.targets &&
        JSON.stringify(existing.authorizationRequest.targets) !== JSON.stringify(authorization.targets)
      ) {
        return {
          type: 'continue',
          result: failedResult(call.toolCallId, 'Approval target changed; a new approval is required', 'APPROVAL_CONTEXT_CHANGED'),
        }
      }
      if (existing.status === 'superseded' &&
          !requiresVaultApproval(call.name, existing.argumentsSummary) &&
          resolveAccessPolicy(context).mode !== 'full') {
        existing = await this.store.restoreSupersededApprovalAtomic(existing.id, new Date().toISOString())
        if (!existing || existing.status === 'superseded') {
          return {
            type: 'continue',
            result: failedResult(call.toolCallId, 'Approval no longer matches the execution policy', 'APPROVAL_CONTEXT_CHANGED'),
          }
        }
      }
      if (existing.status === 'pending') {
        if (Date.now() < Date.parse(existing.expiresAt)) {
          return { type: 'approval_required', approvalId: existing.id }
        }
        const resolved = await this.store.expireApprovalAtomic(existing.id, new Date().toISOString())
        if (resolved?.status === 'approved') return { type: 'continue' }
        if (resolved?.status === 'rejected') {
          return {
            type: 'continue',
            result: failedResult(call.toolCallId, 'Tool denied by operator', 'TOOL_DENIED'),
          }
        }
        if (resolved?.status === 'cancelled') {
          return {
            type: 'continue',
            result: failedResult(call.toolCallId, 'Approval was cancelled', 'TOOL_CANCELLED'),
          }
        }
        return {
          type: 'continue',
          result: failedResult(call.toolCallId, 'Approval expired', 'APPROVAL_TIMEOUT'),
        }
      }
      if (existing.status === 'rejected') {
        return {
          type: 'continue',
          result: failedResult(call.toolCallId, 'Tool denied by operator', 'TOOL_DENIED'),
        }
      }
      if (existing.status === 'expired') {
        return {
          type: 'continue',
          result: failedResult(call.toolCallId, 'Approval expired', 'APPROVAL_TIMEOUT'),
        }
      }
      if (existing.status === 'cancelled') {
        return {
          type: 'continue',
          result: failedResult(call.toolCallId, 'Approval was cancelled', 'TOOL_CANCELLED'),
        }
      }
      if (existing.status === 'approved') return { type: 'continue' }
      if (requiresVaultApproval(call.name, existing.argumentsSummary)) {
        return {
          type: 'continue',
          result: failedResult(call.toolCallId, 'Vault approval is no longer valid; submit a new tool call', 'APPROVAL_CONTEXT_CHANGED'),
        }
      }
      return { type: 'continue' }
    }

    const now = new Date().toISOString()
    const approvalId = `appr_${crypto.randomUUID()}`
    const summary = summarizeApprovalArguments(call.name, call.arguments)
    const expiresAt = new Date(Date.now() + context.config.limits.approvalTimeoutMs).toISOString()
    const approval: Approval = {
      id: approvalId,
      runId: context.runId,
      toolCallId: call.toolCallId,
      toolName: call.name,
      toolVersion: tool.version,
      argumentsSummary: summary,
      status: 'pending',
      createdAt: now,
      expiresAt,
      decision: null,
      authorizationRequest: {
        mode: resolveAccessPolicy(context).mode,
        action: authorization.action,
        targets: authorization.targets,
      },
    }
    await this.store.createApprovalAtomic(approval, {
      runId: context.runId,
      seq: 0,
      type: 'approval.requested',
      timestamp: now,
      data: {
        approvalId,
        toolCallId: call.toolCallId,
        toolName: call.name,
        toolVersion: tool.version,
        argumentsSummary: summary,
        expiresAt,
        authorizationRequest: approval.authorizationRequest,
      },
    })
    return { type: 'approval_required', approvalId }
  }
}

/** Vault 写审批保留完整业务参数，秘密绑定保留完整脱敏参数与引用，其余调用使用限长摘要。 */
function summarizeApprovalArguments(toolName: string, argumentsJson: string): string {
  let summary = argumentsJson
  const value = JSON.parse(argumentsJson) as unknown
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (Array.isArray(record.secretBindings) && record.secretBindings.length > 0) {
      return `secretBindings: ${JSON.stringify(record.secretBindings)}\n${JSON.stringify(redactSecretBindingTargets(record), null, 2)}`
    }
    if ((VAULT_WRITE_TOOL_NAMES as readonly string[]).includes(toolName)) return JSON.stringify(record, null, 2)
    const preferred = [
      ...(record.rotateSecret === true ? ['rotateSecret: true'] : []),
      ...['command', 'path', 'url', 'query', 'pattern']
        .flatMap((key) => typeof record[key] === 'string' && record[key]
          ? [`${key}: ${record[key]}`]
          : []),
    ]
    summary = preferred.length > 0 ? preferred.join('\n') : JSON.stringify(record, null, 2)
  }
  return summary.length > 500 ? `${summary.slice(0, 500)}...` : summary
}

/** 业务参数完整进入审批摘要；绑定目标仅显示占位，不展示注入前可能存在的模型预填值。 */
function redactSecretBindingTargets(record: Record<string, unknown>): Record<string, unknown> {
  const summary = { ...record }
  const bindings = summary.secretBindings
  delete summary.secretBindings
  if (!Array.isArray(bindings)) return summary
  for (const binding of bindings) {
    if (!isPlainObject(binding) || typeof binding.argumentPath !== 'string') continue
    redactSecretBindingTarget(summary, binding.argumentPath)
  }
  return summary
}

function redactSecretBindingTarget(input: Record<string, unknown>, pointer: string): void {
  if (!pointer.startsWith('/')) return
  const segments = pointer.slice(1).split('/').map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
  const leaf = segments.pop()
  if (leaf === undefined) return
  let target: unknown = input
  for (const segment of segments) {
    if (Array.isArray(target) && /^(0|[1-9]\d*)$/.test(segment)) target = target[Number(segment)]
    else if (isPlainObject(target) && Object.hasOwn(target, segment)) target = target[segment]
    else return
  }
  if (Array.isArray(target) && /^(0|[1-9]\d*)$/.test(leaf) && Number(leaf) < target.length) {
    target[Number(leaf)] = '[SECRET_BINDING]'
  } else if (isPlainObject(target) && Object.hasOwn(target, leaf)) {
    target[leaf] = '[SECRET_BINDING]'
  }
}

/** 规范化 JSON 参数后计算授权身份，避免字段顺序变化错误复用或错误拆分。 */
function canonicalArguments(argumentsJson: string): string {
  return stableStringify(JSON.parse(argumentsJson))
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** 计时器回调尚未调度时也不允许在截止时间后实际分发。 */
function toolDispatchStopped(context: RunContext): boolean {
  return context.signal.aborted || context.automationDeadline !== undefined && Date.now() >= context.automationDeadline
}

/** 本次执行策略优先，缺省时使用刚装配的当前配置。 */
function resolveAccessPolicy(context: RunContext): RunAccessPolicy {
  return context.accessPolicy ?? context.config.accessPolicy
}

function resolvePolicy(tool: Tool, configured: unknown, mode: 'auto' | 'full'): 'allow' | 'ask' | 'deny' {
  // 受管扩展只按会话有效模式审批，不继承旧策略，也不按 effect 自动放行。
  if (tool.definition.name.startsWith(EXTENSION_TOOL_PREFIX)) return mode === 'full' ? 'allow' : 'ask'
  if (configured === 'deny') return 'deny'
  if (mode === 'full') return 'allow'
  const builtinName = tool.definition.name as (typeof BUILTIN_TOOL_NAMES)[number]
  const policy = configured ?? tool.defaultPolicy ?? (
    MEMORY_TOOL_NAMES.includes(tool.definition.name as (typeof MEMORY_TOOL_NAMES)[number])
      ? 'allow'
      : BUILTIN_TOOL_NAMES.includes(builtinName)
      ? DEFAULT_BUILTIN_TOOL_POLICY[builtinName]
      : 'ask'
  )
  if (policy !== 'allow' && policy !== 'ask' && policy !== 'deny') {
    throw toolError('TOOL_POLICY_INVALID', `Invalid tool policy for ${tool.definition.name}`)
  }
  return policy
}

interface ResourceBoundaryInspection {
  requiresApproval?: boolean
  reasons: string[]
  action: 'read' | 'write' | 'list' | 'search' | 'traverse' | 'execute'
  targets?: string[]
  hardError?: { code: string; message: string }
}

/** Auto access 下检查原生文件工具的目标是否超出工作目录；范围外转为一次性审批。 */
function inspectResourceBoundary(
  toolName: string,
  input: unknown,
  context: RunContext,
): ResourceBoundaryInspection | undefined {
  if (!['read', 'write', 'edit', 'grep', 'find', 'ls'].includes(toolName)) return undefined
  const args = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const inputPath = typeof args.path === 'string' ? args.path : '.'
  if (!path.isAbsolute(inputPath) && !context.config.workingDirectory.path) {
    return {
      reasons: ['working_directory_required'],
      action: toolName === 'find' || toolName === 'grep' ? 'search' : toolName === 'ls' ? 'list' : toolName === 'write' || toolName === 'edit' ? 'write' : 'read',
      hardError: { code: 'WORKING_DIRECTORY_REQUIRED', message: 'A working directory is required for relative paths' },
    }
  }
  const cwd = context.config.workingDirectory.path ?? path.parse(inputPath).root
  const resolved = path.resolve(cwd, inputPath)
  const boundary = fs.existsSync(resolved) ? resolved : findExistingAncestor(resolved)
  let target: string
  try {
    target = fs.realpathSync(boundary)
  } catch {
    target = boundary
  }
  if (context.skillBundlePathGuard?.(resolved)) {
    const action = toolName === 'find' ? 'search' : toolName === 'ls' ? 'list' : toolName === 'write' || toolName === 'edit' ? 'write' : 'read'
    if (toolName === 'write' || toolName === 'edit') {
      return {
        reasons: ['skill_bundle_read_only'],
        action,
        targets: [target],
        hardError: { code: 'TOOL_DENIED', message: 'Published Skill bundles are read-only (skill_bundle_read_only)' },
      }
    }
    const isCurrentResource = (context.skillResources ?? []).some((resource) => {
      const relative = path.relative(resource.root, resolved).split(path.sep).join('/')
      return relative === '' ||
        resource.files.some((file) => file.path === relative) ||
        resource.files.some((file) => file.path.startsWith(`${relative}/`))
    })
    if (isCurrentResource && (toolName === 'read' || toolName === 'find' || toolName === 'ls')) {
      return { reasons: [], action, targets: [target] }
    }
    return {
      reasons: ['hard_constraint'],
      action,
      targets: [target],
      hardError: { code: 'PATH_FORBIDDEN', message: 'Path is outside the current Skill bundle manifest' },
    }
  }
  const excluded = context.config.resourceAccess.excludedRoots ?? []
  const exceptions = context.config.resourceAccess.excludedRootExceptions ?? []
  const isWithin = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  }
  if (
    excluded.some((root) => isWithin(root, target)) && !exceptions.some((root) => isWithin(root, target))
  ) {
    return {
      reasons: ['hard_constraint'],
      action: toolName === 'find' || toolName === 'grep' ? 'search' : toolName === 'ls' ? 'list' : toolName === 'write' || toolName === 'edit' ? 'write' : 'read',
      targets: [target],
      hardError: { code: 'PATH_FORBIDDEN', message: `Access denied by host resource boundary: ${target}` },
    }
  }
  const autoRoots = context.config.resourceAccess.autoAllowedRoots
  if (!autoRoots.some((root) => isWithin(root, target))) {
    return {
      requiresApproval: true,
      reasons: ['outside_auto_roots'],
      action: toolName === 'find' || toolName === 'grep' ? 'search' : toolName === 'ls' ? 'list' : toolName === 'write' || toolName === 'edit' ? 'write' : 'read',
      targets: [target],
    }
  }
  return {
    reasons: [],
    action: toolName === 'find' || toolName === 'grep' ? 'search' : toolName === 'ls' ? 'list' : toolName === 'write' || toolName === 'edit' ? 'write' : 'read',
    targets: [target],
  }
}

/** 保守识别 Bash 的无副作用子集；无法完整识别时保持审批。 */
function isSafeBashCommand(input: unknown, context: RunContext): boolean {
  if (!input || typeof input !== 'object') return false
  const command = (input as Record<string, unknown>).command
  if (typeof command !== 'string' || !command.trim() || !context.config.workingDirectory.path) return false
  if (/[$`<>;(){}]|\|\||\b(eval|exec|source|bash|sh|sudo|curl|wget|nc|python|node|perl|ruby)\b/i.test(command)) return false
  const segments = command.split(/\s*(?:&&|\|)\s*/).filter(Boolean)
  if (segments.length === 0) return false
  return segments.every((segment) => {
    const tokens = segment.trim().split(/\s+/)
    const executable = path.basename(tokens[0] ?? '')
    if (!['pwd', 'ls', 'rg', 'cat', 'head', 'tail', 'cd'].includes(executable)) return false
    if (executable === 'cd') {
      const target = tokens[1]
      if (!target || target.startsWith('~') || path.isAbsolute(target)) return false
      const resolved = path.resolve(context.config.workingDirectory.path!, target)
      const relative = path.relative(context.config.workingDirectory.path!, resolved)
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
    }
    return tokens.every((token) =>
      !token.includes('=') &&
      !token.startsWith('/') &&
      token !== '..' &&
      !token.startsWith('../') &&
      !token.includes('/../'),
    )
  })
}

function findExistingAncestor(candidate: string): string {
  let current = path.dirname(candidate)
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) return current
    current = parent
  }
  return current
}

function hasMcpTool(snapshot: McpRunSnapshot, canonicalName: string): boolean {
  return snapshot.servers.some((server) =>
    server.tools.some((tool) => tool.canonicalName === canonicalName),
  )
}

const SANDBOX_MEMORY_READ_TOOLS = new Set(['memory_search', 'memory_get', 'memory_explain'])
const SANDBOX_MEMORY_WRITE_TOOLS = new Set(['memory_write', 'memory_delete'])

/**
 * 沙盒执行模式的硬编码工具白名单：在策略判断和 full 模式之前强制拦截一切宿主/扩展/Vault/Plan 工具。
 * 无论 Agent 是否处于 full 模式，宿主文件、Shell、网络、Vault、Profile、Plan 与扩展工具均不可被分发。
 */
function isToolAllowedInSandbox(toolName: string, context: RunContext): boolean {
  if ((SANDBOX_TOOL_NAMES as readonly string[]).includes(toolName) || toolName === 'attachment_read' || toolName === ATTACHMENT_DOCUMENT_TOOL_NAME) return true
  const capabilities = context.config.toolCapabilities ?? resolveAgentToolCapabilities('sandbox')
  if (toolName === 'read') return canReadSessionFiles(context.config)
  if (capabilities.todo && (TASK_GROUP_TOOL_NAMES as readonly string[]).includes(toolName)) return true
  if (capabilities.memoryRead && SANDBOX_MEMORY_READ_TOOLS.has(toolName)) return true
  if (capabilities.memoryWrite && SANDBOX_MEMORY_WRITE_TOOLS.has(toolName)) return true
  if (capabilities.question && toolName === QUESTION_TOOL_NAME) return true
  if (capabilities.mcp && (toolName === MCP_SEARCH_TOOL_NAME || toolName.startsWith('mcp/'))) return true
  return false
}

function createMcpSearchTool(catalog: ToolCatalogPort): Tool {
  return {
    definition: {
      name: MCP_SEARCH_TOOL_NAME,
      description: 'Search enabled MCP tool catalogs. Matching tools become available on the next model turn; invoke them using the returned modelToolName. Tools marked codemodeOnly cannot be declared directly; inspect them with api() and call tools.<modelToolName>(args) inside codemode.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Capability or operation to find' },
          limit: { type: 'integer', minimum: 1, maximum: 8, default: 8 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      effect: 'read',
    },
    version: '1',
    async execute(input, context) {
      if (!context.mcpSnapshot) return failedResult(context.toolCallId, 'No MCP catalog is available', 'MCP_TOOL_NOT_FOUND')
      const params = input as { query: string; limit?: number }
      const rawMatches = await catalog.search(context.mcpSnapshot, params.query, params.limit)
      const matches = context.runConfig?.executionMode === 'sandbox'
        ? rawMatches.filter((match) => match.directDeclarable !== false)
        : rawMatches
      return {
        toolCallId: context.toolCallId,
        status: 'succeeded',
        output: JSON.stringify(matches.map(({ directDeclarable, ...match }) => ({
          ...match,
          modelToolName: toModelToolName(match.canonicalName),
          ...(directDeclarable === false ? { codemodeOnly: true } : {}),
        }))),
        isTruncated: false,
        durationMs: 0,
      }
    },
  }
}

function parseSecretBindings(value: unknown): readonly SecretBinding[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) throw new Error('secretBindings must contain 1 to 16 bindings')
  return value.map((candidate) => {
    if (!isPlainObject(candidate) || typeof candidate.itemId !== 'string' || candidate.itemId.length === 0 || candidate.itemId.length > 128 ||
      typeof candidate.argumentPath !== 'string' || candidate.argumentPath.length === 0 || candidate.argumentPath.length > 1024 ||
      (candidate.prefix !== undefined && (typeof candidate.prefix !== 'string' || candidate.prefix.length > 256)) ||
      (candidate.suffix !== undefined && (typeof candidate.suffix !== 'string' || candidate.suffix.length > 256))) {
      throw new Error('Invalid secretBindings entry')
    }
    return {
      itemId: candidate.itemId,
      argumentPath: candidate.argumentPath,
      ...(candidate.prefix === undefined ? {} : { prefix: candidate.prefix }),
      ...(candidate.suffix === undefined ? {} : { suffix: candidate.suffix }),
    }
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function redactToolResult(value: ToolResult, secrets: readonly string[]): ToolResult {
  if (secrets.length === 0) return value
  return {
    ...value,
    output: redactSecrets(value.output, secrets),
    ...(value.fileChange ? { fileChange: redactFileChange(value.fileChange, secrets) } : {}),
  }
}

/** diff 行前缀和截断会破坏完整秘密匹配；含秘密调用清除补丁并脱敏路径。 */
function redactFileChange(value: ToolFileChange, secrets: readonly string[]): ToolFileChange {
  return secrets.length > 0
    ? { ...value, path: redactSecrets(value.path, secrets), patch: null, patchTruncated: false }
    : value
}

/** 复用共享的重叠匹配规则，保留 Tool Runtime 既有的脱敏占位标记。 */
function redactSecrets(value: string, secrets: readonly string[]): string {
  return redactSecretText(value, secrets, '[REDACTED_SECRET]')
}

/** 对富内容中的文本项同步应用秘密脱敏与字节预算截断，同时完整保留图片项。 */
function sanitizeRichContent(
  content: readonly ToolResultContent[] | undefined,
  result: ToolResult,
  secrets: readonly string[],
  maxBytes: number,
): readonly ToolResultContent[] | undefined {
  if (!content || content.length === 0) return undefined
  const redacted = content.map((item) =>
    item.type === 'text' ? { ...item, text: redactSecrets(item.text, secrets) } : item,
  )
  const hasImage = redacted.some((item) => item.type === 'image')
  if (!hasImage) {
    return result.isTruncated ? [{ type: 'text', text: result.output }] : redacted
  }
  let remaining = Math.max(0, Math.floor(maxBytes))
  return redacted.map((item) => {
    if (item.type !== 'text') return item
    const size = Buffer.byteLength(item.text, 'utf8')
    if (size <= remaining) {
      remaining -= size
      return item
    }
    const bytes = Buffer.from(item.text, 'utf8')
    let boundary = remaining
    while (boundary > 0 && (bytes[boundary]! & 0xc0) === 0x80) boundary--
    remaining = 0
    return { ...item, text: bytes.subarray(0, boundary).toString('utf8') }
  })
}

function truncate(value: ToolResult, maxBytes: number, startedAt: number): ToolResult {
  if (Buffer.byteLength(value.output, 'utf8') <= maxBytes) {
    return { ...value, durationMs: Date.now() - startedAt }
  }
  const bytes = Buffer.from(value.output, 'utf8')
  let boundary = maxBytes
  while (boundary > 0 && (bytes[boundary] & 0xc0) === 0x80) boundary--
  return {
    ...value,
    output: bytes.subarray(0, boundary).toString('utf8'),
    isTruncated: true,
    durationMs: Date.now() - startedAt,
  }
}

function result(
  toolCallId: string,
  output: string,
  errorCode: string,
  startedAt: number,
): ToolDispatch {
  return {
    type: 'result',
    result: {
      ...failedResult(toolCallId, output, errorCode),
      durationMs: Date.now() - startedAt,
    },
  }
}

function failedResult(toolCallId: string, output: string, errorCode: string): ToolResult {
  return {
    toolCallId,
    status: 'failed',
    output,
    errorCode,
    isTruncated: false,
    durationMs: 0,
  }
}

function toolError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}
