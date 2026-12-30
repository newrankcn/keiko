import path from 'node:path'
import {
  isAgentExecutionMode,
  normalizeAgentId,
  validateAgentToolCapabilities,
  type AgentConfig,
  type AgentExecutionMode,
  type SandboxCapabilityPort,
} from '@keiko/protocol'
import type { AgentDeletionPreview, DeleteAgentInput, DeleteAgentResponse, AgentConfigurationView, AgentInstructionsDocument, UpdateAgentInstructionsInput, CreateAgentInput, UpdateAgentConfigurationInput } from '@keiko/protocol/gateway'
import type { AgentProfileStore } from './agent-profile-store.js'
import type { ModelProviderService } from './model-provider-service.js'
import { computeAgentRevision, type SettingsManager } from './settings-manager.js'
import { expandTilde } from './storage-path.js'
import { resourceVersionConflict } from '../transport/http/concurrency.js'

/** 按当前沙盒运行能力投影 Agent 的只读摘要（不改变配置修订号）。 */
export function buildAgentSummaryView(
  agent: AgentConfig,
  sandboxCapabilities?: SandboxCapabilityPort,
): AgentConfigurationView {
  const executionMode: AgentExecutionMode = agent.executionMode ?? 'host'
  const sandboxSummary = executionMode === 'sandbox' ? sandboxCapabilities?.getSummary() : undefined
  const executionModeAvailable = executionMode === 'host' ? true : Boolean(sandboxSummary?.available)
  return {
    id: agent.id,
    name: agent.name,
    modelId: agent.modelId,
    ...(executionMode === 'host' ? { workspace: agent.workspace } : {}),
    accessMode: agent.accessMode ?? 'auto',
    executionMode,
    ...(agent.toolCapabilities && Object.keys(agent.toolCapabilities).length > 0
      ? { toolCapabilities: { ...agent.toolCapabilities } }
      : {}),
    executionModeAvailable,
    ...(!executionModeAvailable && sandboxSummary?.reasonCode
      ? { executionModeUnavailableReason: sandboxSummary.reasonCode }
      : {}),
    revision: computeAgentRevision(agent),
  }
}

/** 管理 Agent 名单与结构化配置；先校验和准备资源，再原子保存，最后发布共享运行时。 */
export class AgentConfigurationService {
  constructor(private readonly settings: SettingsManager, private readonly agents: Map<string, AgentConfig>,
    private readonly models: ModelProviderService | undefined,
    private readonly managedFields: ReadonlySet<keyof UpdateAgentConfigurationInput>,
    private readonly lifecycle: {
      defaults: AgentConfig
      defaultAgentId: string
      hostManaged: boolean
      prepare: (agent: AgentConfig) => void
      assertAvailable: (agentId: string) => void
      assertDirectoryAvailable: (directory: string) => void
      remove: (agentId: string, input: DeleteAgentInput) => Promise<DeleteAgentResponse>
      preview: (agentId: string) => Promise<AgentDeletionPreview>
      sandboxCapabilities?: SandboxCapabilityPort
      assertExecutionModeSwitchAllowed?: (agentId: string, nextMode: AgentExecutionMode) => void
      onExecutionModeSwitched?: (agentId: string, nextMode: AgentExecutionMode) => void
    }, private readonly profiles: AgentProfileStore) {}

  /**
   * 创建前补齐目录、档案与数据库；保存成功才可选路，失败保留已准备的磁盘资源供重试。
   * 允许省略 modelId 以未分配状态创建；单 Agent 首次展开为 agents[] 时，将原有顶层 defaultModelId 下沉到默认 Agent 并清理顶层字段，避免新智能体静默继承。
   */
  create(input: CreateAgentInput): AgentConfigurationView {
    this.assertCatalogEditable()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw Object.assign(new Error('Agent must be an object'), { code: 'INVALID_ARGUMENTS' })
    }
    const { id: suppliedId, ...patch } = input
    const id = normalizeAgentId(suppliedId)
    this.lifecycle.assertAvailable(id)
    if (Object.keys(patch).length) validateInput(patch)
    const settings = this.settings.loadSettings()
    if (this.agents.has(id) || settings.agents?.some((agent) => normalizeAgentId(agent.id) === id)) {
      throw Object.assign(new Error('Agent ID is already configured'), { code: 'AGENT_ID_CONFLICT' })
    }
    const defaults = this.lifecycle.defaults
    const inheritedDefaultModelId = settings.defaultModelId?.trim() || undefined
    const modelId = patch.modelId ?? (settings.agents ? (inheritedDefaultModelId ?? '') : '')
    if (modelId && !this.models?.hasConfiguredModel(modelId)) {
      throw Object.assign(new Error('Configured model not found or disabled'), { code: 'MODEL_NOT_FOUND' })
    }
    const executionMode: AgentExecutionMode = patch.executionMode ?? 'host'
    if (executionMode === 'sandbox') {
      if (!this.lifecycle.sandboxCapabilities) {
        throw Object.assign(new Error('沙盒执行环境当前不可用'), { code: 'SANDBOX_UNAVAILABLE' })
      }
      this.lifecycle.sandboxCapabilities.assertAvailable()
      if (patch.workspace !== undefined) {
        throw Object.assign(new Error('沙盒模式智能体不支持配置宿主工作目录'), { code: 'INVALID_ARGUMENTS' })
      }
    }
    const definition = {
      id,
      ...patch,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.toolCapabilities !== undefined ? { toolCapabilities: validateAgentToolCapabilities(patch.toolCapabilities) } : {}),
    }
    const agent: AgentConfig = {
      ...defaults,
      ...definition,
      executionMode,
      modelId,
      workspace: executionMode === 'sandbox'
        ? undefined
        : (patch.workspace === undefined ? defaults.workspace : expandTilde(patch.workspace)),
      limits: { ...defaults.limits, ...settings.limits },
    }
    if (executionMode === 'host' && agent.workspace) this.lifecycle.assertDirectoryAvailable(agent.workspace)
    this.lifecycle.prepare(agent)
    const existingAgents = settings.agents ?? [{
      id: this.lifecycle.defaultAgentId,
      ...(inheritedDefaultModelId ? { modelId: inheritedDefaultModelId } : {}),
    }]
    this.settings.saveSettings({
      defaultAgentId: this.lifecycle.defaultAgentId,
      agents: [...existingAgents, definition],
      ...(!settings.agents ? { defaultModelId: undefined } : {}),
    })
    this.agents.set(id, agent)
    return this.get(id)
  }

  /** 永久删除由统一业务处理器执行；HTTP 与 IPC 必须携带预览确认和原请求身份。 */
  delete(agentId: string, input: DeleteAgentInput): Promise<DeleteAgentResponse> {
    this.assertCatalogEditable()
    return this.lifecycle.remove(agentId, input)
  }

  /** 预览不取得持续占用，执行时仍须复核。 */
  deletionPreview(agentId: string): Promise<AgentDeletionPreview> { return this.lifecycle.preview(agentId) }

  private assertCatalogEditable(): void {
    if (this.lifecycle.hostManaged) {
      throw Object.assign(new Error('Agent catalog is managed by the application host'), {
        code: 'AGENT_CONFIGURATION_MANAGED_EXTERNALLY',
      })
    }
  }

  /** 返回有效配置的副本及分域修订号；不交付可变 Agent 引用或档案正文，未知 ID 明确失败。 */
  get(agentId: string): AgentConfigurationView {
    return buildAgentSummaryView(this.requireAgent(agentId), this.lifecycle.sandboxCapabilities)
  }

  /** 仅已登记且可用的 Agent 可读取专属 AGENTS.md，未知 ID 不创建档案目录。 */
  getInstructions(agentId: string): AgentInstructionsDocument {
    return this.profiles.getInstructions(this.requireAgent(agentId).id)
  }

  /** 默认工作约定独立保存为 Markdown，不修改结构化配置或工作区文件。 */
  updateInstructions(agentId: string, input: UpdateAgentInstructionsInput): AgentInstructionsDocument {
    return this.profiles.updateInstructions(this.requireAgent(agentId).id, input)
  }

  /** 部分更新不触及名单或会话绑定；携带 expectedRevision 时先核验分域乐观锁，失败不修改运行时。 */
  update(agentId: string, input: UpdateAgentConfigurationInput, expectedRevision?: string): AgentConfigurationView {
    const agent = this.requireAgent(agentId)
    if (expectedRevision !== undefined) {
      const currentRevision = computeAgentRevision(agent)
      if (currentRevision !== expectedRevision) {
        throw resourceVersionConflict('智能体配置已被其他操作修改，请刷新后重试', currentRevision)
      }
    }
    validateInput(input)
    const fields = Object.keys(input) as (keyof UpdateAgentConfigurationInput)[]
    const settings = this.settings.loadSettings()
    const missingDefinition = settings.agents && !settings.agents.some((item) => normalizeAgentId(item.id) === agent.id)
    for (const field of fields) {
      if (this.managedFields.has(field) || missingDefinition) {
        const code = field === 'modelId' ? 'MODEL_BINDING_MANAGED_EXTERNALLY'
          : field === 'accessMode' ? 'AGENT_ACCESS_MODE_MANAGED_EXTERNALLY' : 'AGENT_CONFIGURATION_MANAGED_EXTERNALLY'
        throw Object.assign(new Error(`Agent ${field} is managed by the application host`), { code })
      }
    }
    if (input.modelId !== undefined && !this.models?.hasConfiguredModel(input.modelId)) {
      throw Object.assign(new Error('Configured model not found or disabled'), { code: 'MODEL_NOT_FOUND' })
    }
    const currentMode: AgentExecutionMode = agent.executionMode ?? 'host'
    const nextMode: AgentExecutionMode = input.executionMode ?? currentMode
    const modeChanged = nextMode !== currentMode
    if (modeChanged) {
      if (nextMode === 'sandbox') {
        if (!this.lifecycle.sandboxCapabilities) {
          throw Object.assign(new Error('沙盒执行环境当前不可用'), { code: 'SANDBOX_UNAVAILABLE' })
        }
        this.lifecycle.sandboxCapabilities.assertAvailable()
      }
      this.lifecycle.assertExecutionModeSwitchAllowed?.(agent.id, nextMode)
    }
    if (nextMode === 'sandbox' && input.workspace !== undefined) {
      throw Object.assign(new Error('沙盒模式智能体不支持配置宿主工作目录'), { code: 'INVALID_ARGUMENTS' })
    }
    const patch: UpdateAgentConfigurationInput = {
      ...input,
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.toolCapabilities !== undefined ? { toolCapabilities: validateAgentToolCapabilities(input.toolCapabilities) } : {}),
    }
    if (nextMode === 'host' && patch.workspace !== undefined) {
      this.lifecycle.assertDirectoryAvailable(expandTilde(patch.workspace))
    }
    const inheritedDefaultModelId = settings.defaultModelId?.trim() || undefined
    this.settings.saveSettings(settings.agents ? {
      agents: settings.agents.map((item) => normalizeAgentId(item.id) === agent.id ? { ...item, ...patch } : item),
    } : {
      defaultAgentId: this.lifecycle.defaultAgentId,
      agents: [{
        id: agent.id,
        ...(inheritedDefaultModelId && patch.modelId === undefined ? { modelId: inheritedDefaultModelId } : {}),
        ...patch,
      }],
      defaultModelId: undefined,
    })
    Object.assign(agent, patch, patch.workspace !== undefined ? { workspace: expandTilde(patch.workspace) } : {})
    if (modeChanged) {
      agent.executionMode = nextMode
      if (nextMode === 'host' && agent.workspace === undefined) {
        this.lifecycle.prepare(agent)
      }
      this.lifecycle.onExecutionModeSwitched?.(agent.id, nextMode)
    }
    return this.get(agent.id)
  }

  private requireAgent(agentId: string) {
    this.lifecycle.assertAvailable(normalizeAgentId(agentId))
    const agent = this.agents.get(normalizeAgentId(agentId))
    if (!agent) throw Object.assign(new Error('Agent not found'), { code: 'AGENT_NOT_FOUND' })
    return agent
  }
}

/** HTTP 与 IPC 共用同一字段约束；不将未知字段或显式 undefined/null 写入启动配置。 */
function validateInput(input: UpdateAgentConfigurationInput): void {
  const invalid = (message: string): never => { throw Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' }) }
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length === 0) {
    invalid('Agent configuration must be a non-empty object')
  }
  for (const [field, value] of Object.entries(input)) {
    switch (field) {
      case 'name':
      case 'modelId':
        if (typeof value !== 'string' || !value.trim()) invalid(`${field} must be a non-empty string`)
        break
      case 'workspace':
        if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(expandTilde(value))) {
          invalid('workspace must be an absolute path or start with ~/')
        }
        break
      case 'accessMode':
        if (value !== 'auto' && value !== 'full') invalid('accessMode must be either "auto" or "full"')
        break
      case 'executionMode':
        if (!isAgentExecutionMode(value)) invalid('executionMode must be either "host" or "sandbox"')
        break
      case 'toolCapabilities':
        validateAgentToolCapabilities(value)
        break
      default:
        invalid(`Unknown agent configuration field: ${field}`)
    }
  }
}
