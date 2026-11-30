import type { AgentConfig } from '../domain/agent.js'

/** Pi Runtime 使用的 Agent 配置目录；模型实例由 PiModelResolver 单独解析。 */
export type AgentCatalog = ReadonlyMap<string, AgentConfig>
