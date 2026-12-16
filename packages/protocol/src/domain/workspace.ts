/**
 * 会话工作目录路径与资源访问策略契约。
 */
import type { AgentConfig } from './agent.js'
import type { Session } from './session.js'

export type ToolPolicyAction = 'allow' | 'ask' | 'deny'

/** Keiko 内置网络只读工具名。 */
export const WEB_TOOL_NAMES = [
  'websearch',
  'webfetch',
] as const

/** Keiko 当前装配的内置工具全集（Pi 原生文件/命令工具与网络只读工具）。 */
export const BUILTIN_TOOL_NAMES = [
  'read',
  'bash',
  'powershell',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
  ...WEB_TOOL_NAMES,
] as const

/** Pi 原生只读工具默认放行，写入、命令执行与外部网络访问默认进入审批。 */
export const DEFAULT_BUILTIN_TOOL_POLICY: Readonly<Record<(typeof BUILTIN_TOOL_NAMES)[number], ToolPolicyAction>> = {
  read: 'allow',
  bash: 'ask',
  powershell: 'ask',
  edit: 'ask',
  write: 'ask',
  grep: 'allow',
  find: 'allow',
  ls: 'allow',
  websearch: 'ask',
  webfetch: 'ask',
}

/** 本次接管的目录及会话路径偏好；仅驻留执行内存，恢复时重新解析。 */
export interface WorkingDirectorySnapshot {
  path: string | null
  workDirectory: string | null
}

/** 按当前会话、项目及 Agent 配置投影目录；不访问文件系统，缺失项目不回退到其他目录。 */
export function getSessionWorkingDirectory(
  session: Session,
  agent: Pick<AgentConfig, 'workspace'> | undefined,
  projects: readonly Pick<Project, 'id' | 'directory'>[],
): string | null {
  if (session.workDirectory) return session.workDirectory
  return session.projectId
    ? projects.find((project) => project.id === session.projectId)?.directory ?? null
    : agent?.workspace ?? null
}

/**
 * Gateway 为本次执行在内存中装配的资源访问策略。
 * 所选工作目录及项目附加文件夹提供自动访问范围，其他目录的访问沿用工具审批；不设置宿主目录白名单。
 */
export interface ResourceAccessSnapshot {
  /** 策略结构版本；本次执行按当前规则装配。 */
  version: 2
  /** 本次装配的资源目录，用于目录引用和生命周期检查。 */
  allowedRoots: readonly string[]
  /** Auto access 下的自动授权根；空列表表示没有自动文件根。 */
  autoAllowedRoots: readonly string[]
  /** 仅由宿主生成的内置工作区、独立工作树排除例外。 */
  excludedRootExceptions?: readonly string[]
  /** 即使位于 allowedRoots 内也必须拒绝的宿主敏感目录。 */
  excludedRoots?: readonly string[]
  enabledTools: readonly string[]
  toolPolicy: Readonly<Record<string, ToolPolicyAction>>
  environmentRef?: string
}

/** 项目资料与会话归组入口；项目文件夹沿用现有工具策略与宿主敏感目录排除。 */
export interface Project {
  id: string
  name: string
  description?: string
  /** 主要文件夹，作为默认工作目录和 Git 工作树管理入口。 */
  directory: string
  /** 其他项目文件夹；缺省为空，项目任务可在这些目录中按现有策略访问。 */
  additionalDirectories?: readonly string[]
  /** 缺失表示共享，存在时只允许该 Agent 创建关联会话或选择项目目录。 */
  agentId?: string
  createdAt: string
  updatedAt: string
  /** 持久化乐观锁修订令牌（不透明字符串，回传至 If-Match）；新建入参可省略。 */
  revision?: string
}

/** 创建项目时全部文件夹必须已存在且通过当前资源校验。 */
export interface CreateProjectInput {
  name: string
  description?: string
  directory: string
  additionalDirectories?: readonly string[]
  agentId?: string
}

/** 仅修改明确提交的字段；null 清除简介或改为共享项目。 */
export interface UpdateProjectInput {
  name?: string
  description?: string | null
  directory?: string
  /** 提交完整的附加文件夹列表；空数组清空，省略保留现值。 */
  additionalDirectories?: readonly string[]
  agentId?: string | null
}

/** 仅在准备与最终提交之间复核目录绑定，不持久化为 Run 的项目资料快照。 */
export interface ProjectDirectoryBinding {
  projectId: string
  directory: string
  /** 准备阶段使用的附加文件夹，最终提交时复核集合未变。 */
  additionalDirectories?: readonly string[]
}
